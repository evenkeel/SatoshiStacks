'use strict';
/**
 * Scruple ecash at the cashier: a second way in and out of the same account
 * that services/scruple-payments.js keeps. Nothing here touches a table or a
 * bet. Amounts are GRAINS. Everything is off unless SCRUPLE_ECASH_ENABLED.
 *
 * Deposits. A player hands in a bearer note ("scashA..."). The note is checked
 * offline, a row is written for it, and only then is the mint asked to swap it
 * into house notes. The account is credited, in one transaction, only after the
 * mint has accepted that swap; from then on the note is worthless to anyone
 * else, so the credit is final. A note is known by a hash of its nullifiers
 * (`note_key`), and UNIQUE(note_key) plus the ledger's UNIQUE(payment_hash,
 * direction) make a second credit for the same note impossible. The player is
 * credited the note's FULL amount; the mint's swap fee is the house's cost.
 *
 * Withdrawals. The account is debited and the request recorded in one
 * transaction (the same reservation an on-chain withdrawal makes). The helper
 * then makes a note of exactly that amount under a reference derived from the
 * request, so asking again can never make a second note. The note is stored
 * encrypted and shown to the player, and stays listed until the mint shows it
 * spent (the player's wallet imported it); then our copy is deleted. An unknown
 * outcome is never refunded: the request waits and the same reference is tried
 * again. A refund happens only when the helper refuses before sending anything.
 *
 * Books. A deposit is an ordinary ledger deposit and a withdrawal an ordinary
 * ledger withdrawal, so the existing books and solvency checks count them
 * without knowing about ecash. What they do need from here is the other side:
 * `walletGrains()`, the house's ecash balance plus the uncollected notes it
 * still holds a copy of.
 *
 * A note is money. No note, and nothing a note could be rebuilt from, is ever
 * logged or put in an alert; a short piece of its key is used instead.
 */
const crypto = require('crypto');

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
// The mint or the helper said no for a reason that cannot change. Nothing was credited.
const DEFINITIVE_DEPOSIT_FAILURES = new Set(['ALREADY_SPENT', 'BAD_TOKEN', 'WRONG_FEDERATION', 'LOCKED_NOTE', 'BAD_REQUEST', 'MINT_REJECTED']);
// Refused before anything was sent, for a reason that cannot change.
const DEFINITIVE_SEND_FAILURES = new Set(['BAD_REQUEST']);
// How a try at making a withdrawal note can end with nothing sent and nothing
// left to settle: the helper settles every earlier try first, and only then
// finds the house wallet short or the mint closed. A withdrawal whose LAST try
// ended this way is only reserved, so its player may cancel it.
const NOTHING_SENT = new Set(['INSUFFICIENT_FUNDS', 'MINT_MIGRATING']);
const MAX_NOTE_LENGTH = 8192;
const CHECKSTATE_BATCH = 500;

const short = value => String(value).slice(0, 12);

function createScrupleEcashPayments(deps) {
  const {
    ecash, db, config, base,
    onDeposit = () => {},
    onRefund = () => {},
    onWithdrawalUpdate = () => {},
    alert = (m) => console.error('[Ecash][ALERT]', m),
    now = () => Date.now(),
  } = deps;

  const E = () => config.SCRUPLE_ECASH;
  if (db.MONEY_PREFIX !== 'xsl_') throw new Error('Scruple ecash requires the grains ledger (SCRUPLE_ENABLED=true before the database loads)');
  if (!/^[0-9a-fA-F]{64}$/.test(E().noteKey || '')) throw new Error('SCRUPLE_ECASH_NOTE_KEY must be 64 hex characters');
  const sql = db.db;
  const nowSec = () => Math.floor(now() / 1000);

  // ---- alerts -----------------------------------------------------------------
  const lastAlertAt = new Map();
  function alertOnce(key, message, everyMs = 15 * 60 * 1000) {
    const last = lastAlertAt.get(key) || 0;
    if (now() - last < everyMs) return;
    lastAlertAt.set(key, now());
    alert(message);
  }
  function observe(ledgerId, event, elapsedMs = null) {
    try { db.recordPaymentEvent(ledgerId, event, elapsedMs); } catch (_) { /* telemetry never affects a payment */ }
  }

  // ---- notes at rest ------------------------------------------------------------
  // A withdrawal note is kept until it is collected, so a closed tab never loses
  // money. It is kept encrypted: a copy of the database alone cannot spend it.
  const noteKey = Buffer.from(E().noteKey, 'hex');
  function seal(note) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', noteKey, iv);
    const body = Buffer.concat([cipher.update(note, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join(':');
  }
  function unseal(sealed) {
    const [version, iv, tag, body] = String(sealed).split(':');
    if (version !== 'v1') throw new Error('unknown note encryption');
    const decipher = crypto.createDecipheriv('aes-256-gcm', noteKey, Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
  }

  // ---- one helper call at a time ----------------------------------------------
  // `onPlace(ahead)` (optional) is told how many jobs are in front of this one:
  // when it joins the line behind others, and again each time the line moves,
  // down to 0 when its own turn starts. It only reports; it never changes the order.
  let queue = Promise.resolve();
  const line = []; // every job waiting or running, oldest first
  function tellLine(from = 1) {
    for (let i = from; i < line.length; i += 1) {
      if (!line[i].onPlace) continue;
      try { line[i].onPlace(i); } catch (_) { /* telling a player their place must never affect a payment */ }
    }
  }
  function exclusive(task, onPlace = null) {
    const entry = { onPlace: typeof onPlace === 'function' ? onPlace : null };
    line.push(entry);
    if (line.length > 1) tellLine(line.length - 1);
    const leave = () => {
      line.splice(line.indexOf(entry), 1);
      if (line[0] && line[0].onPlace) { try { line[0].onPlace(0); } catch (_) { /* as above */ } }
      tellLine();
    };
    const turn = (value) => task(value);
    const run = queue.then(turn, turn);
    queue = run.then(leave, leave);
    return run;
  }

  // ---- the house wallet, as last read --------------------------------------------
  // Read from the helper on every maintenance pass and adjusted, in the same
  // breath as the ledger, whenever a swap here changes it.
  const house = { balance: null, status: null, swapFeeGrains: null, lostSends: 0, readAt: 0 };
  const heldGrains = () => sql.prepare("SELECT COALESCE(SUM(amount),0) AS t FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED'").get().t;
  // What the house holds in ecash: its own notes, plus the notes made for players
  // that nobody has collected yet (we hold a copy, and they are still owed).
  function walletGrains() {
    if (house.balance === null) throw new Error('The house ecash wallet has not been read yet');
    return house.balance + heldGrains();
  }
  async function readHouse() {
    const b = await ecash.balance();
    if (!Number.isSafeInteger(b.balance) || b.balance < 0) throw new Error('The ecash helper returned an unusable balance');
    Object.assign(house, { balance: b.balance, status: b.status, swapFeeGrains: b.swapFeeGrains, lostSends: b.lostSends || 0, readAt: now() });
    if (b.status !== 'ACTIVE') alertOnce('migrating', `The ecash mint reports status ${b.status}. New ecash deposits and withdrawals are paused; see the mint's migration notice.`, 60 * 60 * 1000);
    if (house.lostSends) alertOnce('lost-sends', `The ecash helper has ${house.lostSends} send(s) whose note was lost after the swap. Operator review required.`, 6 * 60 * 60 * 1000);
  }

  const enabled = () => !!config.SCRUPLE_ECASH_ENABLED;
  const mintOpen = () => house.status === null || house.status === 'ACTIVE';
  const depositsEnabled = () => enabled() && mintOpen() && !!base.depositsEnabled();
  const withdrawalsEnabled = () => enabled() && mintOpen() && !!base.withdrawalsEnabled();

  // What a player is told when the helper says no.
  function playerMessage(error) {
    switch (error && error.code) {
      case 'ALREADY_SPENT': return 'This note was already used.';
      case 'BAD_TOKEN': return 'That is not a valid ecash note. Copy the whole note, starting with "scashA".';
      case 'WRONG_FEDERATION': return 'That note is from a different mint. This site accepts Scruple ecash from its own mint only.';
      case 'LOCKED_NOTE': return 'That note is locked to a key and cannot be deposited. Send a plain note instead.';
      case 'MINT_REJECTED': return 'The mint did not accept this note. Nothing was credited.';
      case 'BAD_REQUEST': return 'That note is too small to deposit.';
      default: return 'The note could not be checked right now. Nothing was taken; please try again shortly.';
    }
  }

  // ======================= DEPOSITS =======================================

  const depositById = id => sql.prepare('SELECT * FROM xsl_ecash_deposits WHERE id=?').get(id);
  const depositByRequest = id => sql.prepare('SELECT * FROM xsl_ecash_deposits WHERE request_id=?').get(id);
  const depositByKey = key => sql.prepare('SELECT * FROM xsl_ecash_deposits WHERE note_key=?').get(key);
  // A withdrawal note its owner cancelled (or is cancelling). The house takes such
  // a note back itself, and the helper would answer "received" for it again, so
  // it must never also be credited as a deposit.
  const cancelledNote = key => !!sql.prepare('SELECT 1 FROM xsl_ecash_withdrawals WHERE cancel_note_key=?').get(key);
  const CANCELLED_NOTE = 'This note was cancelled by the player who withdrew it. It is no longer valid.';
  // The player pays the mint's fee: an account is credited what the mint passed
  // on to the house for the note, never the note's face amount.
  // (For a while withdrawal notes made here held a little extra for the fee a
  // wallet pays to import them. `own_fee` records that extra for such a note
  // deposited straight back; it only matters for the estimate shown beforehand.)
  const ownNoteFee = key => Math.max(0, (sql.prepare('SELECT collect_fee FROM xsl_ecash_withdrawals WHERE note_key=?').get(key)
    || sql.prepare('SELECT collect_fee FROM xsl_house_ecash_withdrawals WHERE note_key=?').get(key))?.collect_fee || 0);
  const knownFee = () => (Number.isSafeInteger(house.swapFeeGrains) ? house.swapFeeGrains : 0);
  // What a note will put in the account, as far as can be told before the swap.
  const expectedCredit = (amount, ownFee = 0) => Math.max(0, Math.min(amount - (ownFee || 0), amount - knownFee()));
  // What a deposit did credit (rows from before this rule were credited in full).
  const creditOf = row => (row.state === 'DONE' ? (row.credited ?? row.amount - (row.own_fee || 0)) : expectedCredit(row.amount, row.own_fee));
  const depositSummary = row => ({ status: row.state === 'DONE' ? 'credited' : row.state === 'FAILED' ? 'failed' : 'pending',
    requestId: row.request_id, amountGrains: creditOf(row), noteGrains: row.amount,
    feeGrains: row.state === 'DONE' ? row.amount - creditOf(row) : knownFee() });
  const receiving = new Set(); // deposit rows this process is swapping right now

  function cleanNote(token) {
    if (typeof token !== 'string' || !token.trim()) throw new Error('Paste an ecash note');
    token = token.trim();
    if (!token.startsWith('scashA') || token.length > MAX_NOTE_LENGTH || /\s/.test(token)) {
      throw new Error('That is not a Scruple ecash note. It should be one line starting with "scashA".');
    }
    return token;
  }

  // What a pasted note is worth, before anything is done with it. Checked
  // offline by the helper: the mint is not contacted and nothing is recorded.
  async function previewDeposit({ token }) {
    token = cleanNote(token);
    let decoded;
    try { decoded = await ecash.decode(token); }
    catch (error) { throw new Error(playerMessage(error)); }
    if (decoded.amount < E().minDepositGrains) throw new Error(`The smallest ecash deposit is ${E().minDepositGrains} grains; this note is ${decoded.amount}.`);
    if (depositByKey(decoded.noteKey)?.state === 'DONE') throw new Error('This note was already used.');
    if (cancelledNote(decoded.noteKey)) throw new Error(CANCELLED_NOTE);
    // The estimate needs the mint's fee; read it if this is the first thing asked since start-up.
    if (!Number.isSafeInteger(house.swapFeeGrains)) { try { await exclusive(readHouse); } catch (_) { /* shown without the fee; the deposit itself credits what the mint passes on */ } }
    return { amountGrains: expectedCredit(decoded.amount, ownNoteFee(decoded.noteKey)), noteGrains: decoded.amount, feeGrains: knownFee() };
  }

  async function requestDeposit({ userId, token, requestId, onQueue = null }) {
    if (!depositsEnabled()) throw new Error('Ecash deposits are temporarily paused');
    if (typeof userId !== 'string' || !userId) throw new Error('Sign in to deposit');
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('Invalid deposit request');
    token = cleanNote(token);

    // A lost reply must be retryable: the same request id never credits twice.
    const prior = depositByRequest(requestId);
    if (prior && prior.user_id !== userId) throw new Error('Invalid deposit request');
    if (prior && prior.state === 'DONE') return depositSummary(prior);

    let decoded;
    try { decoded = await ecash.decode(token); }
    catch (error) { throw new Error(playerMessage(error)); }
    if (!/^[0-9a-f]{64}$/.test(decoded.noteKey || '') || !Number.isSafeInteger(decoded.amount) || decoded.amount <= 0) {
      alertOnce('decode', 'The ecash helper returned an unusable answer for a note. Ecash deposits cannot proceed.');
      throw new Error('The note could not be checked right now. Nothing was taken; please try again shortly.');
    }
    if (prior && prior.note_key !== decoded.noteKey) throw new Error('This deposit request was already used for a different note');
    if (decoded.amount < E().minDepositGrains) throw new Error(`The smallest ecash deposit is ${E().minDepositGrains} grains`);

    // Write the receipt down BEFORE the mint is asked for anything.
    const row = sql.transaction(() => {
      const same = depositByKey(decoded.noteKey);
      if (!same) {
        sql.prepare("INSERT INTO xsl_ecash_deposits(request_id,note_key,user_id,amount,own_fee,state) VALUES(?,?,?,?,?,'PENDING')")
          .run(requestId, decoded.noteKey, userId, decoded.amount, ownNoteFee(decoded.noteKey));
        return depositByKey(decoded.noteKey);
      }
      if (same.state === 'DONE') throw new Error(same.user_id === userId ? 'This note was already deposited to your account.' : 'This note was already used.');
      if (same.state === 'PENDING' && same.user_id !== userId) throw new Error('This note is already being deposited.');
      // A note that failed earlier (nothing was credited) may be tried again.
      if (same.state === 'FAILED') {
        sql.prepare("UPDATE xsl_ecash_deposits SET state='PENDING', user_id=?, last_error=NULL, updated_at=? WHERE id=?").run(userId, nowSec(), same.id);
      }
      return depositById(same.id);
    })();

    if (receiving.has(row.id)) throw new Error('This note is already being deposited. One moment.');
    receiving.add(row.id);
    try { return await exclusive(() => receiveInto(row.id, token), onQueue); }
    finally { receiving.delete(row.id); }
  }

  // Must run inside `exclusive`.
  async function receiveInto(id, token) {
    const row = depositById(id);
    if (row.state === 'DONE') return depositSummary(row);
    // Checked here, where deposits and cancels take turns, as well as at the door.
    if (cancelledNote(row.note_key)) {
      sql.prepare("UPDATE xsl_ecash_deposits SET state='FAILED', last_error='cancelled note', updated_at=? WHERE id=? AND state='PENDING'").run(nowSec(), id);
      throw new Error(CANCELLED_NOTE);
    }
    const started = now();
    let received;
    try { received = await ecash.receive(token); }
    catch (error) {
      const reason = String(error.code || 'error');
      if (DEFINITIVE_DEPOSIT_FAILURES.has(error.code)) {
        sql.prepare("UPDATE xsl_ecash_deposits SET state='FAILED', last_error=?, updated_at=? WHERE id=? AND state='PENDING'").run(reason, nowSec(), id);
        throw new Error(playerMessage(error));
      }
      // Not knowing is not the same as failing: the swap may have happened. The
      // row stays pending and the maintenance pass asks the helper what became of it.
      sql.prepare('UPDATE xsl_ecash_deposits SET last_error=?, updated_at=? WHERE id=?').run(reason, nowSec(), id);
      alertOnce(`receive:${reason}`, `An ecash deposit (${row.amount} grains, note ${short(row.note_key)}) could not be completed (${reason}): ${error.message}. It stays pending and is retried.`);
      throw new Error('The mint could not be reached, so nothing has been credited yet. Your note is not lost: this deposit will finish on its own if the mint already took the note, and if not you can paste the same note again in a minute.');
    }
    return creditDeposit(id, received, now() - started);
  }

  // The mint accepted the swap: credit the account, once.
  function creditDeposit(id, received, elapsedMs = null) {
    const row = depositById(id);
    if (received.noteKey !== row.note_key || received.amount !== row.amount
      || !Number.isSafeInteger(received.received) || received.received <= 0 || received.received > row.amount) {
      alertOnce(`credit:${id}`, `Ecash deposit ${id} (note ${short(row.note_key)}): the helper's answer does not match the receipt (expected ${row.amount} grains). Nothing was credited; operator review required.`);
      throw new Error('This deposit needs a manual check before it can be credited. Nothing is lost; please contact support.');
    }
    const result = sql.transaction(() => {
      const current = depositById(id);
      if (current.state === 'DONE') return { row: current, ledger: null };
      const hash = `ecash:${current.note_key}`;
      // The mint's fee is the player's: credit what the house actually received.
      // (Never more than a site note's own amount without its old built-in extra.)
      const credit = Math.min(received.received, current.amount - (current.own_fee || 0));
      const existing = db.getLedgerByHash(hash, 'deposit');
      if (!existing) {
        db.createDepositRow({ userId: current.user_id, tableId: db.ACCOUNT, amountSats: credit, paymentHash: hash, bolt11: 'ecash', seatIndex: null });
      } else if (existing.amount_sats !== credit) throw new Error('the ledger already holds this note for a different amount');
      const settled = db.settleDeposit(hash, credit);
      if (settled.status !== 'settled') throw new Error(`the ledger already holds this note as ${settled.status}`);
      db.getAccountBalance(current.user_id); // moves the settled deposit into the account, as on-chain deposits do
      sql.prepare("UPDATE xsl_ecash_deposits SET state='DONE', received=?, fee=?, credited=?, last_error=NULL, updated_at=? WHERE id=?")
        .run(received.received, current.amount - received.received, credit, nowSec(), id);
      // A replayed answer was already counted the first time the wallet was read.
      if (!received.reused && house.balance !== null) house.balance += received.received;
      return { row: depositById(id), ledger: db.getLedgerByHash(hash, 'deposit') };
    })();
    if (result.ledger) {
      observe(result.ledger.id, 'ecash_deposit_credited', elapsedMs);
      console.log(`[Ecash] Deposit credited: ${creditOf(result.row)} grains, note ${short(result.row.note_key)}, player ${short(result.row.user_id)}`);
      try { onDeposit(result.ledger); } catch (_) { alert('Ecash deposit notification failed; credited funds remain recorded'); }
    }
    return depositSummary(result.row);
  }

  // Deposits left pending by a lost reply or a restart. The note itself was not
  // kept, so the helper is asked by key: it either finished the swap (credit
  // now) or never saw the note (nothing was taken; the player may paste again).
  // Must run inside `exclusive`.
  async function settlePendingDeposits() {
    const rows = sql.prepare("SELECT * FROM xsl_ecash_deposits WHERE state='PENDING' ORDER BY id").all();
    for (const row of rows) {
      if (receiving.has(row.id)) continue;
      try {
        const received = await ecash.receiveStatus(row.note_key);
        creditDeposit(row.id, received);
      } catch (error) {
        if (error.code === 'NOT_FOUND' || DEFINITIVE_DEPOSIT_FAILURES.has(error.code)) {
          sql.prepare("UPDATE xsl_ecash_deposits SET state='FAILED', last_error=?, updated_at=? WHERE id=? AND state='PENDING'").run(String(error.code), nowSec(), row.id);
        } else {
          alertOnce(`pending-deposit:${row.id}`, `Ecash deposit ${row.id} (${row.amount} grains, note ${short(row.note_key)}) is still pending: ${error.message}`);
        }
      }
    }
  }

  // ======================= WITHDRAWALS ====================================

  const noteRow = id => sql.prepare('SELECT * FROM xsl_ecash_withdrawals WHERE ledger_id=?').get(id);
  const owns = ledgerId => !!sql.prepare('SELECT 1 FROM xsl_ecash_withdrawals WHERE ledger_id=?').get(ledgerId);
  // The helper's reference for a withdrawal. The ledger id alone would repeat if
  // the database were ever recreated beside the same wallet, so the request id is folded in.
  const sendReference = row => `e${row.id}-${crypto.createHash('sha256').update(String(row.payment_hash)).digest('hex').slice(0, 16)}`;

  function publicWithdrawal(id, { withNote = false } = {}) {
    const e = noteRow(id);
    if (!e) return null;
    const cancelling = e.state === 'UNCLAIMED' && !!e.cancel_requested_at;
    // Waiting: reserved, and the last try ended before anything was sent (see NOTHING_SENT).
    const waiting = e.state === 'RESERVED' && NOTHING_SENT.has(e.last_error);
    const status = cancelling ? 'cancelling' : e.state === 'UNCLAIMED' ? 'ready' : e.state === 'COLLECTED' ? 'collected'
      : e.state === 'FAILED' ? (e.last_error === 'cancelled' ? 'cancelled' : 'failed') : waiting ? 'waiting' : 'preparing';
    let note = null;
    // A note being cancelled is no longer shown: the house is taking it back.
    if (withNote && e.state === 'UNCLAIMED' && !cancelling && e.note_enc) {
      try { note = unseal(e.note_enc); }
      catch (_) { alertOnce(`unseal:${id}`, `The stored note of ecash withdrawal ${id} cannot be decrypted. Was SCRUPLE_ECASH_NOTE_KEY changed? Operator review required.`); }
    }
    return { kind: 'ecash', status, requestId: e.request_id, paymentHash: e.request_id, amountGrains: e.amount, amountSats: e.amount,
      // What the note holds on top of the amount, to pay the mint when a wallet imports it.
      collectFeeGrains: Math.max(0, e.collect_fee || 0),
      // What the note itself is worth: the amount (the house pays for making it).
      // A few notes from one earlier day carried their own making fee instead.
      noteGrains: e.collect_fee === null ? null : e.amount + e.collect_fee, makeFeeGrains: Math.max(0, -(e.collect_fee || 0)),
      // What cancelling cost the player (the mint's fees), once it is cancelled.
      cancelFeeGrains: e.cancel_fee_charged || 0, refundedGrains: e.state === 'FAILED' ? e.amount - (e.cancel_fee_charged || 0) : null,
      note, createdAt: e.created_at, issuedAt: e.issued_at, collectedAt: e.collected_at };
  }
  function notify(id) {
    try { const e = noteRow(id); if (e) onWithdrawalUpdate(e.user_id, publicWithdrawal(id)); }
    catch (_) { /* a notification must never affect the payment */ }
  }

  async function requestWithdrawal({ userId, amount, requestId, onReserved = () => {}, onQueue = null }) {
    if (!withdrawalsEnabled()) throw new Error('Ecash withdrawals are temporarily paused');
    if (typeof userId !== 'string' || !userId) throw new Error('Sign in to withdraw');
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('Invalid withdrawal request');
    amount = Number(amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter a whole number of grains');

    // A lost reply must be retryable. The same request id never reserves or
    // makes a second note; it returns the note already made.
    const existing = db.getLedgerByHash(requestId, 'withdrawal');
    if (existing) {
      const e = noteRow(existing.id);
      if (!e || existing.user_id !== userId || existing.amount_sats !== amount) throw new Error('This withdrawal was already submitted');
      return publicWithdrawal(existing.id, { withNote: true });
    }

    if (amount < E().minWithdrawalGrains) throw new Error(`The smallest ecash withdrawal is ${E().minWithdrawalGrains} grains`);
    if (E().maxWithdrawalGrains && amount > E().maxWithdrawalGrains) throw new Error(`The largest ecash withdrawal is ${E().maxWithdrawalGrains} grains`);
    if (amount > db.getAccountBalance(userId)) throw new Error('Amount exceeds available account balance');
    // The site only makes a note it can pay for now. Part of what backs a balance
    // may be on-chain, and that part cannot leave as ecash.
    const payable = payableGrains();
    if (payable !== null && amount > payable) {
      throw new Error(payable >= E().minWithdrawalGrains
        ? `The site can pay up to ${payable} grains as ecash right now. Withdraw that much, or less, and the rest another way or later.`
        : 'The site cannot pay ecash withdrawals right now. Your balance stays recorded; please try again later.');
    }
    // The same rule as on-chain withdrawals: money from a payment that has not
    // confirmed yet can be played with, but it does not leave the site.
    if (sql.prepare('SELECT 1 FROM xsl_instant_credits WHERE user_id=?').get(userId)) {
      throw new Error('Your latest on-chain deposit is still confirming. You can withdraw once it has confirmed.');
    }

    // Reserve the account credit and record the request in one transaction.
    let row;
    try {
      row = sql.transaction(() => {
        if (!withdrawalsEnabled()) throw new Error('Ecash withdrawals are temporarily paused');
        if (db.getAccountBalance(userId) < amount) throw new Error('Your balance changed — please retry');
        db.insertWithdrawalReserved({ userId, tableId: db.ACCOUNT, amountSats: amount, paymentHash: requestId, bolt11: 'ecash', seatIndex: null });
        const r = db.getLedgerByHash(requestId, 'withdrawal');
        sql.prepare("INSERT INTO xsl_ecash_withdrawals(ledger_id,request_id,user_id,amount,state) VALUES(?,?,?,?,'RESERVED')").run(r.id, requestId, userId, amount);
        observe(r.id, 'withdrawal_reserved');
        db.debitAccount(userId, db.ACCOUNT, 'withdrawal_reserved', amount);
        return r;
      })();
    } catch (e) {
      if (e && (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE/.test(String(e.message)))) throw new Error('This withdrawal was already submitted');
      throw e;
    }

    try { onReserved(publicWithdrawal(row.id)); }
    catch (error) { alert(`Ecash withdrawal reservation notification failed: ${error.message}`); }

    // Make the note now rather than on the next maintenance pass. Any failure
    // here leaves the request reserved for the maintenance pass to continue.
    try { await exclusive(() => advanceWithdrawal(row.id), onQueue); }
    catch (error) { alertOnce(`dispatch:${row.id}`, `Ecash withdrawal ${row.id} could not be sent yet: ${error.message}. It stays queued.`); }
    return publicWithdrawal(row.id, { withNote: true });
  }

  // Re-credit a player after a DEFINITIVE refusal before anything was sent. Only ever from `failed`.
  function refund(id) {
    const fresh = sql.transaction(() => {
      const current = db.getLedgerById(id);
      const e = noteRow(id);
      if (!current || !e || current.status !== 'failed') return null;
      // Belt and braces: a request that has a note can never be refunded.
      if (e.note_enc || e.nullifier || e.state !== 'RESERVED') return null;
      db.creditAccount(current.user_id, current.table_id, 'withdrawal_refunded', current.amount_sats);
      db.updateLedgerStatus(current.id, 'refunded', { settledAt: nowSec() });
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='FAILED' WHERE ledger_id=?").run(id);
      return current;
    })();
    if (!fresh) return;
    try { onRefund(fresh); } catch (e) { alert(`Refund handler failed for ecash withdrawal ${id}: ${e.message}`); }
  }

  // Move one withdrawal as far as it can go right now. Must run inside `exclusive`.
  async function advanceWithdrawal(id) {
    const row = db.getLedgerById(id);
    const e = noteRow(id);
    if (!row || !e || row.direction !== 'withdrawal') return;
    if (row.status === 'failed') { refund(id); notify(id); return; }
    if (row.status !== 'reserved' || e.state !== 'RESERVED') return; // REVIEW waits for the operator
    if (!withdrawalsEnabled()) return; // nothing new is sent while payments are paused

    // The note is for exactly what left the account. The HOUSE pays the mint's
    // fee for making it (owner's decision, 2026-12-23: a withdrawal should cost
    // the player as little as ecash can); the mint keeps one more fee from the
    // player's wallet when the note is imported, and the page says so.
    // `collect_fee` is what the note holds on top of the amount: nothing now. An
    // earlier withdrawal that was given an extra (or carried its own making fee)
    // keeps it, so a retry always asks for the same note.
    let collectFee = e.collect_fee;
    if (collectFee === null) {
      collectFee = 0;
      sql.prepare('UPDATE xsl_ecash_withdrawals SET collect_fee=? WHERE ledger_id=? AND collect_fee IS NULL').run(collectFee, id);
    }
    const noteAmount = e.amount + collectFee;

    const reference = sendReference(row);
    const started = now();
    let sent;
    try { sent = await ecash.send({ reference, amount: noteAmount }); }
    catch (error) {
      const reason = String(error.code || 'error');
      sql.prepare('UPDATE xsl_ecash_withdrawals SET last_error=? WHERE ledger_id=?').run(reason, id);
      if (DEFINITIVE_SEND_FAILURES.has(error.code)) {
        if (db.transitionLedgerStatus(id, ['reserved'], 'failed')) { observe(id, 'withdrawal_failed'); refund(id); notify(id); }
        return;
      }
      if (error.code === 'SEND_LOST') {
        // The swap happened and its note is gone. Never refunded automatically:
        // the house has paid once already, and only a person can decide the rest.
        sql.prepare("UPDATE xsl_ecash_withdrawals SET state='REVIEW' WHERE ledger_id=?").run(id);
        alert(`Ecash withdrawal ${id} (${e.amount} grains, player ${short(e.user_id)}): the mint swap finished but the note was lost before it could be stored. The player's ${e.amount} grains stay reserved. Operator review required.`);
        return;
      }
      if (error.code === 'INSUFFICIENT_FUNDS') {
        alertOnce(`funds:${id}`, `Ecash withdrawal ${id} (${e.amount} grains) is waiting: the house ecash wallet does not hold enough (${error.message}). Stock it with fund-address / fund-claim; the withdrawal goes out on its own once it can.`);
      } else {
        alertOnce(`send:${id}`, `Ecash withdrawal ${id} could not be sent (${reason}): ${error.message}. It stays queued and the same request is retried.`);
      }
      return; // stays reserved; the same reference is retried
    }

    if (typeof sent.token !== 'string' || !sent.token.startsWith('scashA') || sent.amount !== noteAmount
      || !/^[0-9a-f]{64}$/.test(sent.nullifier || '') || !Number.isSafeInteger(sent.treeId) || !Number.isSafeInteger(sent.fee) || sent.fee < 0) {
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='REVIEW', last_error='unusable note' WHERE ledger_id=?").run(id);
      alert(`Ecash withdrawal ${id} (${e.amount} grains, player ${short(e.user_id)}): the helper answered without a usable note. The player's grains stay reserved. Operator review required.`);
      return;
    }
    // The note's key, as deposits know notes (worked out offline). Without it the
    // note still pays; it just would not be recognised if deposited straight back.
    let key = null;
    try { key = (await ecash.decode(sent.token)).noteKey; } catch (_) { /* see above */ }
    if (!/^[0-9a-f]{64}$/.test(key || '')) key = null;
    // Store the note and leave 'reserved' together. From here on this request
    // is paid by this exact note and nothing else.
    sql.transaction(() => {
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='UNCLAIMED', note_enc=?, note_key=?, tree_id=?, nullifier=?, fee=?, issued_at=?, last_error=NULL WHERE ledger_id=? AND state='RESERVED'")
        .run(seal(sent.token), key, sent.treeId, sent.nullifier, sent.fee, nowSec(), id);
      if (noteRow(id).state !== 'UNCLAIMED') throw new Error('ecash withdrawal already bound to a different note');
      db.transitionLedgerStatus(id, ['reserved'], 'in_flight', { feeSats: sent.fee });
      if (!sent.reused && house.balance !== null) house.balance = Math.max(0, house.balance - sent.amount - sent.fee);
    })();
    observe(id, 'ecash_withdrawal_issued', now() - started);
    console.log(`[Ecash] Withdrawal note made: ${e.amount} grains, player ${short(e.user_id)}, request ${short(e.request_id)}`);
    // The house pays for making a note: normally one swap. More than that means
    // the note took several swaps (a wallet in many small notes), which is worth knowing.
    if (Number.isSafeInteger(house.swapFeeGrains) && sent.fee > house.swapFeeGrains && !sent.reused) {
      alertOnce('note-fee', `Ecash withdrawal ${id}: making the note cost the house ${sent.fee} grains at the mint instead of the usual ${house.swapFeeGrains}. If this repeats, the house ecash wallet may hold too many small notes.`, 6 * 60 * 60 * 1000);
    }
    // Our copy is stored; the helper may drop its own. Not critical if it fails.
    try { await ecash.forget(reference); } catch (_) { /* retried implicitly: the helper keeps it, encrypted with the wallet */ }
    notify(id);
  }

  // Has the player's wallet imported the note? Once the mint shows it spent,
  // the withdrawal is finished and our copy of the note is deleted.
  // Must run inside `exclusive`.
  async function markCollected() {
    // A note being cancelled is left out: if it shows as spent, that may be the
    // house taking it back, which finishCancel settles, not a collection.
    const rows = sql.prepare("SELECT ledger_id, tree_id, nullifier FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED' AND cancel_requested_at IS NULL ORDER BY ledger_id").all();
    for (let i = 0; i < rows.length; i += CHECKSTATE_BATCH) {
      const batch = rows.slice(i, i + CHECKSTATE_BATCH);
      const states = await ecash.checkstate(batch.map(r => ({ treeId: r.tree_id, nullifier: r.nullifier })));
      const spent = new Set(states.filter(s => s.state === 'SPENT' || s.state === 'PRUNED').map(s => `${s.treeId}:${s.nullifier}`));
      for (const r of batch) {
        if (!spent.has(`${r.tree_id}:${r.nullifier}`)) continue;
        const done = sql.transaction(() => {
          const e = noteRow(r.ledger_id);
          if (!e || e.state !== 'UNCLAIMED') return false;
          if (!db.transitionLedgerStatus(r.ledger_id, ['in_flight'], 'succeeded', { settledAt: nowSec() })) return false;
          sql.prepare("UPDATE xsl_ecash_withdrawals SET state='COLLECTED', note_enc=NULL, collected_at=? WHERE ledger_id=?").run(nowSec(), r.ledger_id);
          return true;
        })();
        if (done) { observe(r.ledger_id, 'withdrawal_succeeded'); notify(r.ledger_id); }
      }
    }
  }

  // ======================= THE HOUSE'S OWN MONEY ==========================
  // The owner takes spare house money out as an ecash note, from the admin page.
  // Spare is what the site holds beyond what players are owed, as the last full
  // check found it. An owner withdrawal can take that, less a reserve kept for
  // the mint's fees, and never more than the house ecash wallet itself holds.
  // It is nobody's balance, so there is no ledger entry: the wallet holds less,
  // and the next check sees it. If anything here were ever wrong, that check
  // trips the breaker, as for any other shortfall.
  const houseRow = id => sql.prepare('SELECT * FROM xsl_house_ecash_withdrawals WHERE id=?').get(id);
  const houseReference = row => `h${row.id}-${crypto.createHash('sha256').update(String(row.request_id)).digest('hex').slice(0, 16)}`;
  const STALE_CHECK_MS = 2 * 60 * 1000;

  function houseAvailable() {
    const none = reason => ({ availableGrains: 0, spareGrains: null, reserveGrains: E().houseReserveGrains, reason });
    if (!enabled()) return none('Ecash is switched off.');
    if (!withdrawalsEnabled()) return none('Payments are paused.');
    const status = base.status();
    const fee = house.swapFeeGrains;
    if (!status.ok || !Number.isSafeInteger(status.surplusGrains) || !Number.isSafeInteger(fee) || house.balance === null) return none('The wallet has not been checked yet.');
    if (now() - status.checkedAt > STALE_CHECK_MS) return none('The last wallet check is too old.');
    // Owner withdrawals the last check could not have seen yet: not sent, or sent
    // after it. One sent in the very same millisecond counts as unseen: the
    // doubt is settled against the owner, never against the players.
    const unseen = sql.prepare(`SELECT COALESCE(SUM(amount + collect_fee + COALESCE(fee, ?)),0) AS t FROM xsl_house_ecash_withdrawals
      WHERE state='RESERVED' OR (state IN ('UNCLAIMED','COLLECTED','REVIEW') AND issued_ms >= ?)`).get(fee, status.checkedAt).t;
    const notSent = sql.prepare("SELECT COALESCE(SUM(amount + collect_fee + ?),0) AS t FROM xsl_house_ecash_withdrawals WHERE state='RESERVED'").get(fee).t;
    const spare = status.surplusGrains - unseen;
    // A note costs its amount, the collecting fee put inside it, and the swap fee for making it.
    const available = Math.min(spare - E().houseReserveGrains, house.balance - notSent) - 2 * fee;
    return { availableGrains: Math.max(0, available), spareGrains: spare, reserveGrains: E().houseReserveGrains, reason: null };
  }

  function publicHouseWithdrawal(id, { withNote = false } = {}) {
    const h = houseRow(id);
    if (!h) return null;
    const status = h.state === 'UNCLAIMED' ? 'ready' : h.state === 'COLLECTED' ? 'collected' : h.state === 'FAILED' ? 'failed' : h.state === 'REVIEW' ? 'review' : 'preparing';
    let note = null;
    if (withNote && h.state === 'UNCLAIMED' && h.note_enc) {
      try { note = unseal(h.note_enc); }
      catch (_) { alertOnce(`house-unseal:${id}`, `The stored note of owner withdrawal ${id} cannot be decrypted. Was SCRUPLE_ECASH_NOTE_KEY changed?`); }
    }
    return { id: h.id, status, requestId: h.request_id, amountGrains: h.amount, collectFeeGrains: h.collect_fee, note,
      createdAt: h.created_at, collectedAt: h.collected_at, lastError: h.last_error };
  }

  async function requestHouseWithdrawal({ amount, requestId }) {
    if (!enabled()) throw new Error('Ecash is switched off');
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('Invalid request');
    amount = Number(amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter a whole number of grains');
    return exclusive(async () => {
      // A lost reply must be retryable: the same request never makes a second note.
      let row = sql.prepare('SELECT * FROM xsl_house_ecash_withdrawals WHERE request_id=?').get(requestId);
      if (row && row.amount !== amount) throw new Error('This request was already used for a different amount');
      if (!row) {
        if (amount < E().minWithdrawalGrains) throw new Error(`The smallest ecash note is ${E().minWithdrawalGrains} grains`);
        const room = houseAvailable();
        if (room.reason) throw new Error(`Nothing can be taken out right now: ${room.reason}`);
        if (amount > room.availableGrains) throw new Error(`Only ${room.availableGrains} grains can be taken out right now (${room.reserveGrains} of the spare is kept for mint fees)`);
        sql.prepare("INSERT INTO xsl_house_ecash_withdrawals(request_id,amount,collect_fee,state) VALUES(?,?,?,'RESERVED')").run(requestId, amount, house.swapFeeGrains);
        row = sql.prepare('SELECT * FROM xsl_house_ecash_withdrawals WHERE request_id=?').get(requestId);
        console.warn(`[Ecash] Owner withdrawal requested: ${amount} grains, request ${short(requestId)}`);
      }
      await advanceHouseWithdrawal(row.id);
      return publicHouseWithdrawal(row.id, { withNote: true });
    });
  }

  // Must run inside `exclusive`.
  async function advanceHouseWithdrawal(id) {
    const h = houseRow(id);
    if (!h || h.state !== 'RESERVED') return;
    if (!withdrawalsEnabled()) return; // nothing new is sent while payments are paused
    const noteAmount = h.amount + h.collect_fee;
    const reference = houseReference(h);
    let sent;
    try { sent = await ecash.send({ reference, amount: noteAmount }); }
    catch (error) {
      const reason = String(error.code || 'error');
      if (DEFINITIVE_SEND_FAILURES.has(error.code)) {
        sql.prepare("UPDATE xsl_house_ecash_withdrawals SET state='FAILED', last_error=? WHERE id=? AND state='RESERVED'").run(reason, id);
        return;
      }
      if (error.code === 'SEND_LOST') {
        sql.prepare("UPDATE xsl_house_ecash_withdrawals SET state='REVIEW', last_error='note lost after the swap', issued_ms=? WHERE id=?").run(now(), id);
        alert(`Owner withdrawal ${id} (${h.amount} grains): the mint swap finished but the note was lost before it could be stored. Operator review required.`);
        return;
      }
      sql.prepare('UPDATE xsl_house_ecash_withdrawals SET last_error=? WHERE id=?').run(reason, id);
      alertOnce(`house-send:${id}`, `Owner withdrawal ${id} (${h.amount} grains) could not be sent yet (${reason}): ${error.message}. The same request is retried.`);
      return; // stays reserved; the same reference is retried
    }
    if (typeof sent.token !== 'string' || !sent.token.startsWith('scashA') || sent.amount !== noteAmount
      || !/^[0-9a-f]{64}$/.test(sent.nullifier || '') || !Number.isSafeInteger(sent.treeId) || !Number.isSafeInteger(sent.fee) || sent.fee < 0) {
      sql.prepare("UPDATE xsl_house_ecash_withdrawals SET state='REVIEW', last_error='unusable note', issued_ms=? WHERE id=?").run(now(), id);
      alert(`Owner withdrawal ${id} (${h.amount} grains): the helper answered without a usable note. Operator review required.`);
      return;
    }
    let key = null;
    try { key = (await ecash.decode(sent.token)).noteKey; } catch (_) { /* the note still pays without it */ }
    if (!/^[0-9a-f]{64}$/.test(key || '')) key = null;
    sql.transaction(() => {
      sql.prepare("UPDATE xsl_house_ecash_withdrawals SET state='UNCLAIMED', note_enc=?, note_key=?, tree_id=?, nullifier=?, fee=?, issued_ms=?, last_error=NULL WHERE id=? AND state='RESERVED'")
        .run(seal(sent.token), key, sent.treeId, sent.nullifier, sent.fee, now(), id);
      if (!sent.reused && house.balance !== null) house.balance = Math.max(0, house.balance - sent.amount - sent.fee);
    })();
    console.warn(`[Ecash] Owner withdrawal note made: ${h.amount} grains, request ${short(h.request_id)}`);
    try { await ecash.forget(reference); } catch (_) { /* the helper keeps it, encrypted with the wallet */ }
  }
  async function advanceHouseWithdrawals() {
    for (const r of sql.prepare("SELECT id FROM xsl_house_ecash_withdrawals WHERE state='RESERVED' ORDER BY id").all()) await advanceHouseWithdrawal(r.id);
  }
  // Once the owner's wallet has imported a note, our copy of it is deleted.
  async function markHouseCollected() {
    const rows = sql.prepare("SELECT id, tree_id, nullifier FROM xsl_house_ecash_withdrawals WHERE state='UNCLAIMED' ORDER BY id").all();
    for (let i = 0; i < rows.length; i += CHECKSTATE_BATCH) {
      const batch = rows.slice(i, i + CHECKSTATE_BATCH);
      const states = await ecash.checkstate(batch.map(r => ({ treeId: r.tree_id, nullifier: r.nullifier })));
      const spent = new Set(states.filter(s => s.state === 'SPENT' || s.state === 'PRUNED').map(s => `${s.treeId}:${s.nullifier}`));
      for (const r of batch) {
        if (spent.has(`${r.tree_id}:${r.nullifier}`)) sql.prepare("UPDATE xsl_house_ecash_withdrawals SET state='COLLECTED', note_enc=NULL, collected_at=? WHERE id=? AND state='UNCLAIMED'").run(nowSec(), r.id);
      }
    }
  }
  // The note of an owner withdrawal that has not been collected yet, to show it again.
  function houseNote(requestId) {
    const row = sql.prepare('SELECT id FROM xsl_house_ecash_withdrawals WHERE request_id=?').get(String(requestId || ''));
    if (!row) throw new Error('That withdrawal was not found');
    return publicHouseWithdrawal(row.id, { withNote: true });
  }

  // The largest ecash withdrawal the house ecash wallet could pay right now:
  // what it holds, less what waiting withdrawals will take, less the swap fee
  // a note costs to make. Unknown (null) until the wallet has been read.
  function payableGrains() {
    const fee = house.swapFeeGrains;
    if (house.balance === null || !Number.isSafeInteger(fee)) return null;
    const spoken = sql.prepare("SELECT COALESCE(SUM(amount + COALESCE(collect_fee, 0) + ?),0) AS t FROM xsl_ecash_withdrawals WHERE state='RESERVED'").get(fee).t
      + sql.prepare("SELECT COALESCE(SUM(amount + collect_fee + ?),0) AS t FROM xsl_house_ecash_withdrawals WHERE state='RESERVED'").get(fee).t;
    // A new note costs the house its amount and the mint's fee for making it.
    return Math.max(0, house.balance - spoken - fee);
  }

  // ---- cancelling an uncollected note ------------------------------------------
  // The player changed their mind before importing the note. The house holds a
  // copy, so it swaps the note back into its own wallet at the mint, exactly as
  // it takes in a deposit, and only once the mint has accepted that swap is the
  // account re-credited. If the player's wallet got there first the mint
  // refuses, and the withdrawal stands. The request is written down before the
  // mint is asked, and from then on the note is hidden from the player and the
  // collection check leaves it alone, so an interrupted cancel is finished by
  // the maintenance pass and can never be both refunded and collected.
  async function cancelWithdrawal({ userId, requestId, onQueue = null }) {
    if (!enabled()) throw new Error('Ecash is not available right now');
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('Invalid request id');
    const row = db.getLedgerByHash(requestId, 'withdrawal');
    const e = row && noteRow(row.id);
    if (!e || e.user_id !== userId) throw new Error('That withdrawal was not found');
    return exclusive(async () => {
      const COLLECTED = 'This note has already been collected by a wallet, so it cannot be cancelled.';
      const before = noteRow(row.id);
      // Still waiting for its note, and the last try sent nothing: there is no
      // note to take back. The reservation is simply released, once.
      if (before.state === 'RESERVED' && NOTHING_SENT.has(before.last_error)) {
        const released = sql.transaction(() => {
          const current = noteRow(row.id);
          if (current.state !== 'RESERVED' || !NOTHING_SENT.has(current.last_error) || current.note_enc || current.nullifier) return false;
          if (!db.transitionLedgerStatus(row.id, ['reserved'], 'failed')) return false;
          const ledger = db.getLedgerById(row.id);
          db.creditAccount(ledger.user_id, ledger.table_id, 'withdrawal_refunded', ledger.amount_sats);
          db.updateLedgerStatus(row.id, 'refunded', { settledAt: nowSec() });
          sql.prepare("UPDATE xsl_ecash_withdrawals SET state='FAILED', last_error='cancelled' WHERE ledger_id=?").run(row.id);
          return true;
        })();
        if (released) {
          observe(row.id, 'ecash_withdrawal_cancelled');
          console.log(`[Ecash] Waiting withdrawal cancelled: ${before.amount} grains back to player ${short(before.user_id)}, request ${short(before.request_id)}`);
          notify(row.id);
        }
        return publicWithdrawal(row.id);
      }
      // The note's key, as deposits know notes: worked out offline, before anything is marked.
      let key = before.cancel_note_key;
      if (!key && before.state === 'UNCLAIMED' && before.note_enc) {
        let decoded;
        try { decoded = await ecash.decode(unseal(before.note_enc)); }
        catch (_) { throw new Error('This withdrawal cannot be cancelled right now.'); }
        if (!/^[0-9a-f]{64}$/.test(decoded.noteKey || '') || !(decoded.amount >= before.amount + Math.min(0, before.collect_fee || 0))) throw new Error('This withdrawal cannot be cancelled right now.');
        key = decoded.noteKey;
      }
      const marked = sql.transaction(() => {
        const current = noteRow(row.id);
        if (current.state === 'FAILED' && current.last_error === 'cancelled') return 'done';
        if (current.state === 'COLLECTED') throw new Error(COLLECTED);
        if (current.state !== 'UNCLAIMED' || !current.note_enc || !key) throw new Error('This withdrawal cannot be cancelled right now.');
        // The note has been handed to a deposit here (by anyone): it is collected, or about to be.
        const deposit = depositByKey(key);
        if (deposit && deposit.state !== 'FAILED') throw new Error(COLLECTED);
        if (!current.cancel_requested_at) {
          sql.prepare("UPDATE xsl_ecash_withdrawals SET cancel_requested_at=?, cancel_note_key=? WHERE ledger_id=? AND state='UNCLAIMED'").run(nowSec(), key, row.id);
          observe(row.id, 'ecash_withdrawal_cancel_requested');
        }
        return 'marked';
      })();
      if (marked === 'marked') await finishCancel(row.id);
      const after = publicWithdrawal(row.id);
      if (after.status === 'ready' || after.status === 'collected') throw new Error('This note has already been collected by a wallet, so it cannot be cancelled.');
      return after;
    }, onQueue);
  }

  // The operator releases a waiting withdrawal for its player (the admin page),
  // for when the player cannot reach their account. The same rule and the same
  // code as the player's own cancel: only a withdrawal that sent nothing.
  async function cancelWaitingWithdrawal(ledgerId) {
    const e = noteRow(Number(ledgerId));
    if (!e) throw new Error('That withdrawal was not found');
    if (!(e.state === 'RESERVED' && NOTHING_SENT.has(e.last_error))) throw new Error('Only a withdrawal that is waiting for ecash can be released this way');
    return cancelWithdrawal({ userId: e.user_id, requestId: e.request_id });
  }

  // Take the note back and re-credit, or find out that it was collected after all.
  // Safe to repeat: the helper answers from its journal if it already took the note.
  // Must run inside `exclusive`.
  async function finishCancel(id) {
    const e = noteRow(id);
    if (!e || e.state !== 'UNCLAIMED' || !e.cancel_requested_at) return;
    let token;
    try { token = unseal(e.note_enc); }
    catch (_) {
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='REVIEW', last_error='cancel: note unreadable' WHERE ledger_id=?").run(id);
      alert(`Ecash withdrawal ${id} (${e.amount} grains, player ${short(e.user_id)}): the player cancelled it but the stored note cannot be decrypted. Nothing was refunded. Operator review required.`);
      return;
    }
    let received;
    try { received = await ecash.receive(token); }
    catch (error) {
      if (error.code === 'ALREADY_SPENT') {
        // A wallet took it first: the withdrawal stands, and the collection check finishes it.
        sql.prepare('UPDATE xsl_ecash_withdrawals SET cancel_requested_at=NULL, cancel_note_key=NULL WHERE ledger_id=?').run(id);
        notify(id);
        return;
      }
      if (DEFINITIVE_DEPOSIT_FAILURES.has(error.code)) {
        sql.prepare("UPDATE xsl_ecash_withdrawals SET state='REVIEW', last_error=? WHERE ledger_id=?").run(`cancel: ${String(error.code)}`, id);
        alert(`Ecash withdrawal ${id} (${e.amount} grains, player ${short(e.user_id)}): the player cancelled it but the mint refused the note (${error.code}). Nothing was refunded. Operator review required.`);
        return;
      }
      // Not knowing is not the same as failing: stays marked, and the next pass asks again.
      alertOnce(`cancel:${id}`, `Ecash withdrawal ${id}: cancelling could not be completed yet (${String(error.code || 'error')}): ${error.message}. It is retried.`);
      return;
    }
    // The note must be worth what was made for this withdrawal: the amount, less the making fee it carried.
    if (received.noteKey !== e.cancel_note_key || !Number.isSafeInteger(received.amount) || received.amount < e.amount + Math.min(0, e.collect_fee || 0)
      || !Number.isSafeInteger(received.received) || received.received <= 0 || received.received > received.amount) {
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='REVIEW', last_error='cancel: unexpected answer' WHERE ledger_id=?").run(id);
      alert(`Ecash withdrawal ${id} (${e.amount} grains, player ${short(e.user_id)}): the helper's answer to taking the cancelled note back does not match it. Nothing was refunded. Operator review required.`);
      return;
    }
    // The mint accepted the swap: the note is the house's again. Re-credit, once.
    // The player pays what the mint charged for this round trip (making the note
    // and taking it back), so cancelling can never be used to drain the house.
    const refunded = sql.transaction(() => {
      const current = noteRow(id);
      if (!current || current.state !== 'UNCLAIMED' || !current.cancel_requested_at) return null;
      if (!db.transitionLedgerStatus(id, ['in_flight'], 'failed')) return null;
      const ledger = db.getLedgerById(id);
      const backFee = received.amount - received.received;
      // A cancelled note costs two swaps (making it, taking it back). Both are
      // the player's, so cancelling can never be used to drain the house.
      const charged = Math.min(ledger.amount_sats, (current.fee || 0) + backFee);
      if (ledger.amount_sats - charged > 0) db.creditAccount(ledger.user_id, ledger.table_id, 'withdrawal_refunded', ledger.amount_sats - charged);
      db.updateLedgerStatus(id, 'refunded', { settledAt: nowSec() });
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='FAILED', note_enc=NULL, last_error='cancelled', fee=COALESCE(fee,0)+?, cancel_fee_charged=? WHERE ledger_id=?")
        .run(backFee, charged, id);
      if (!received.reused && house.balance !== null) house.balance += received.received;
      return ledger;
    })();
    if (!refunded) return;
    observe(id, 'ecash_withdrawal_cancelled');
    console.log(`[Ecash] Withdrawal cancelled: ${e.amount} grains less the mint's fees back to player ${short(e.user_id)}, request ${short(e.request_id)}`);
    // The player asked for this, so it is not announced as a failed payment
    // (onRefund): the update below tells their screen it was cancelled.
    notify(id);
  }
  async function finishCancels() {
    const rows = sql.prepare("SELECT ledger_id FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED' AND cancel_requested_at IS NOT NULL ORDER BY ledger_id").all();
    for (const r of rows) {
      try { await finishCancel(r.ledger_id); }
      catch (error) { alertOnce(`cancel:${r.ledger_id}`, `Ecash withdrawal ${r.ledger_id}: cancelling could not be completed: ${error.message}`); }
    }
  }

  async function advanceWithdrawals() {
    const rows = sql.prepare(`SELECT l.id FROM ${db.MONEY_TABLES.ledger} l JOIN xsl_ecash_withdrawals e ON e.ledger_id=l.id
      WHERE l.status IN ('reserved','failed') AND e.state='RESERVED' ORDER BY l.id`).all();
    for (const r of rows) {
      try { await advanceWithdrawal(r.id); }
      catch (error) { alertOnce(`advance:${r.id}`, `Ecash withdrawal ${r.id} could not be processed: ${error.message}`); }
    }
  }

  // ======================= MAINTENANCE ====================================

  // One pass: read the house wallet, finish deposits and withdrawals that were
  // left part-way, and see which notes have been collected. Throws only when
  // the house wallet has never been read (the books cannot be judged yet).
  function maintain() {
    return exclusive(async () => {
      try { await readHouse(); }
      catch (error) {
        if (house.balance === null) throw new Error(`The house ecash wallet cannot be read: ${error.message}`);
        alertOnce('house', `The house ecash wallet could not be read (${error.message}). Using the last known balance.`);
      }
      const steps = [['pending deposits', settlePendingDeposits], ['withdrawals', advanceWithdrawals], ['owner withdrawals', advanceHouseWithdrawals],
        ['cancelled notes', finishCancels], ['collected notes', markCollected], ['collected owner notes', markHouseCollected]];
      for (const [name, step] of steps) {
        try { await step(); }
        catch (error) { alertOnce(`step:${name}`, `Ecash maintenance (${name}) failed: ${error.message}`); }
      }
      warnWhenSpareIsLow();
      return report();
    });
  }

  // An early warning, well before the breaker: the spare (what the site holds
  // beyond what players are owed) is nearly gone. Every deposit and withdrawal
  // costs the house a mint fee out of it. Told once, then again every six hours
  // while it lasts; the breaker itself still decides whether payments stop.
  function warnWhenSpareIsLow() {
    const status = base.status();
    if (!status.ok || !Number.isSafeInteger(status.surplusGrains)) return;
    if (status.surplusGrains < E().houseReserveGrains) {
      alertOnce('low-spare', `LOW SPARE: the site holds ${status.walletGrains} grains and players are owed ${status.owedGrains}, leaving only ${status.surplusGrains} spare (the warning level is ${E().houseReserveGrains}). Stock the house ecash wallet before it reaches zero, or payments will pause.`, 6 * 60 * 60 * 1000);
    }
  }

  // Refuse to run against anything but the mint this instance was set up for.
  // Ecash from one network must never be credited to another network's accounts.
  async function verifyMint() {
    const info = await ecash.info();
    const problems = [];
    if (info.network !== config.SCRUPLE.network) problems.push(`the mint is on ${info.network}, this instance on ${config.SCRUPLE.network}`);
    if (info.federationId !== E().federationId) problems.push(`the mint is federation ${info.federationId}, expected ${E().federationId}`);
    if (info.status !== 'ACTIVE') problems.push(`the mint's status is ${info.status}`);
    if (!(Number.isInteger(info.threshold) && Number.isInteger(info.guardiansTotal) && 3 * info.threshold > 2 * info.guardiansTotal)) {
      problems.push(`the mint's quorum (${info.threshold} of ${info.guardiansTotal}) is not safe`);
    }
    if (problems.length) throw new Error(problems.join('; '));
    return info;
  }

  // ======================= WHAT PEOPLE SEE ================================

  // A player's own withdrawal notes: the uncollected ones with the note itself,
  // and the most recent collected ones for reference.
  function playerNotes(userId) {
    return sql.prepare(`SELECT ledger_id FROM xsl_ecash_withdrawals WHERE user_id=? AND state IN ('RESERVED','UNCLAIMED','REVIEW')
      UNION ALL SELECT ledger_id FROM (SELECT ledger_id FROM xsl_ecash_withdrawals WHERE user_id=? AND state='COLLECTED' ORDER BY ledger_id DESC LIMIT 5)
      ORDER BY ledger_id DESC`).all(userId, userId).map(r => publicWithdrawal(r.ledger_id, { withNote: true }));
  }
  function limits() {
    return { minDepositGrains: E().minDepositGrains, minWithdrawalGrains: E().minWithdrawalGrains, maxWithdrawalGrains: E().maxWithdrawalGrains,
      depositsEnabled: depositsEnabled(), withdrawalsEnabled: withdrawalsEnabled(),
      // What the mint keeps from the player's wallet when it takes a withdrawal note in.
      swapFeeGrains: Number.isSafeInteger(house.swapFeeGrains) ? house.swapFeeGrains : null,
      // The largest ecash withdrawal the site could pay right now (null: not known yet).
      payableGrains: payableGrains(),
      // The note is for the amount withdrawn; the mint's fee comes out of it on import.
      coversCollectFee: false };
  }
  // The operator's view: what the house holds in ecash, what is still out, and what the mint has cost.
  function report() {
    const one = (q) => sql.prepare(q).get();
    // A site note deposited straight back returns its collecting fee to the house: not credited, and not a cost after all.
    // What a deposit cost the house: what it credited beyond what the mint passed on (nothing, since players pay the fee).
    const deposits = one("SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(credited, amount - COALESCE(own_fee,0))),0) AS grains, COALESCE(SUM(COALESCE(credited, amount - COALESCE(own_fee,0)) - received),0) AS fees FROM xsl_ecash_deposits WHERE state='DONE'");
    // A note costs the house its own swap fee and the collecting fee put inside it.
    const issued = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, COALESCE(SUM(fee),0) + COALESCE(SUM(collect_fee),0) AS fees FROM xsl_ecash_withdrawals WHERE state IN ('UNCLAIMED','COLLECTED')");
    const uncollected = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, MIN(issued_at) AS oldest FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED'");
    // A cancelled withdrawal cost two swaps: making the note and taking it back.
    const cancelled = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, COALESCE(SUM(fee),0) - COALESCE(SUM(cancel_fee_charged),0) AS fees FROM xsl_ecash_withdrawals WHERE state='FAILED' AND last_error='cancelled'");
    const waiting = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains FROM xsl_ecash_withdrawals WHERE state='RESERVED'");
    const review = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains FROM xsl_ecash_withdrawals WHERE state='REVIEW'");
    const pending = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains FROM xsl_ecash_deposits WHERE state='PENDING'");
    const owner = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, COALESCE(SUM(collect_fee + COALESCE(fee,0)),0) AS fees FROM xsl_house_ecash_withdrawals WHERE state IN ('UNCLAIMED','COLLECTED')");
    return {
      enabled: enabled(), mintStatus: house.status, houseGrains: house.balance, readAt: house.readAt || null,
      uncollected: { count: uncollected.n, grains: uncollected.grains, oldestIssuedAt: uncollected.oldest },
      walletGrains: house.balance === null ? null : house.balance + uncollected.grains,
      deposits: { count: deposits.n, grains: deposits.grains },
      withdrawals: { count: issued.n, grains: issued.grains },
      pendingDeposits: { count: pending.n, grains: pending.grains },
      waitingWithdrawals: { count: waiting.n, grains: waiting.grains },
      review: { count: review.n, grains: review.grains },
      // Mint fees that came out of the HOUSE's money (owner withdrawals, and
      // anything a player was not charged). Player payments should add nothing here.
      swapFeesPaidGrains: deposits.fees + issued.fees + cancelled.fees + owner.fees,
      // Mint fees that came out of PLAYERS' money, all of it paid to the mint: on
      // deposits, for making notes, and for cancelling them. None of it is the site's.
      playerMintFeesGrains: one("SELECT COALESCE(SUM(amount - credited),0) AS t FROM xsl_ecash_deposits WHERE state='DONE' AND credited IS NOT NULL").t
        + one("SELECT COALESCE(SUM(MAX(0, -COALESCE(collect_fee,0))),0) AS t FROM xsl_ecash_withdrawals WHERE state IN ('UNCLAIMED','COLLECTED')").t
        + one("SELECT COALESCE(SUM(cancel_fee_charged),0) AS t FROM xsl_ecash_withdrawals WHERE state='FAILED' AND last_error='cancelled'").t,
      // The owner's own withdrawals of spare house money, and what could be taken out now.
      house: { ...houseAvailable(), taken: { count: owner.n, grains: owner.grains },
        withdrawals: sql.prepare('SELECT id FROM xsl_house_ecash_withdrawals ORDER BY id DESC LIMIT 25').all().map(r => publicHouseWithdrawal(r.id)) },
      cancelledWithdrawals: { count: cancelled.n, grains: cancelled.grains },
      lostSends: house.lostSends,
    };
  }

  return {
    requestDeposit, previewDeposit, requestWithdrawal, cancelWithdrawal,
    requestHouseWithdrawal, houseNote, houseAvailable, cancelWaitingWithdrawal,
    maintain, verifyMint,
    walletGrains, owns,
    playerNotes, limits, report,
    depositsEnabled, withdrawalsEnabled,
  };
}

module.exports = { createScrupleEcashPayments };
