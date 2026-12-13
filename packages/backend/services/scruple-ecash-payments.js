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
  let queue = Promise.resolve();
  function exclusive(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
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
  const depositSummary = row => ({ status: row.state === 'DONE' ? 'credited' : row.state === 'FAILED' ? 'failed' : 'pending',
    requestId: row.request_id, amountGrains: row.amount, feeGrains: 0 });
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
    return { amountGrains: decoded.amount };
  }

  async function requestDeposit({ userId, token, requestId }) {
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
        sql.prepare("INSERT INTO xsl_ecash_deposits(request_id,note_key,user_id,amount,state) VALUES(?,?,?,?,'PENDING')")
          .run(requestId, decoded.noteKey, userId, decoded.amount);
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
    try { return await exclusive(() => receiveInto(row.id, token)); }
    finally { receiving.delete(row.id); }
  }

  // Must run inside `exclusive`.
  async function receiveInto(id, token) {
    const row = depositById(id);
    if (row.state === 'DONE') return depositSummary(row);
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
      if (!db.getLedgerByHash(hash, 'deposit')) {
        db.createDepositRow({ userId: current.user_id, tableId: db.ACCOUNT, amountSats: current.amount, paymentHash: hash, bolt11: 'ecash', seatIndex: null });
      }
      const settled = db.settleDeposit(hash, current.amount);
      if (settled.status !== 'settled') throw new Error(`the ledger already holds this note as ${settled.status}`);
      db.getAccountBalance(current.user_id); // moves the settled deposit into the account, as on-chain deposits do
      sql.prepare("UPDATE xsl_ecash_deposits SET state='DONE', received=?, fee=?, last_error=NULL, updated_at=? WHERE id=?")
        .run(received.received, current.amount - received.received, nowSec(), id);
      // A replayed answer was already counted the first time the wallet was read.
      if (!received.reused && house.balance !== null) house.balance += received.received;
      return { row: depositById(id), ledger: db.getLedgerByHash(hash, 'deposit') };
    })();
    if (result.ledger) {
      observe(result.ledger.id, 'ecash_deposit_credited', elapsedMs);
      console.log(`[Ecash] Deposit credited: ${result.row.amount} grains, note ${short(result.row.note_key)}, player ${short(result.row.user_id)}`);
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
    const status = e.state === 'UNCLAIMED' ? 'ready' : e.state === 'COLLECTED' ? 'collected' : e.state === 'FAILED' ? 'failed' : 'preparing';
    let note = null;
    if (withNote && e.state === 'UNCLAIMED' && e.note_enc) {
      try { note = unseal(e.note_enc); }
      catch (_) { alertOnce(`unseal:${id}`, `The stored note of ecash withdrawal ${id} cannot be decrypted. Was SCRUPLE_ECASH_NOTE_KEY changed? Operator review required.`); }
    }
    return { kind: 'ecash', status, requestId: e.request_id, paymentHash: e.request_id, amountGrains: e.amount, amountSats: e.amount,
      note, createdAt: e.created_at, issuedAt: e.issued_at, collectedAt: e.collected_at };
  }
  function notify(id) {
    try { const e = noteRow(id); if (e) onWithdrawalUpdate(e.user_id, publicWithdrawal(id)); }
    catch (_) { /* a notification must never affect the payment */ }
  }

  async function requestWithdrawal({ userId, amount, requestId, onReserved = () => {} }) {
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
    try { await exclusive(() => advanceWithdrawal(row.id)); }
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

    const reference = sendReference(row);
    const started = now();
    let sent;
    try { sent = await ecash.send({ reference, amount: e.amount }); }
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

    if (typeof sent.token !== 'string' || !sent.token.startsWith('scashA') || sent.amount !== e.amount
      || !/^[0-9a-f]{64}$/.test(sent.nullifier || '') || !Number.isSafeInteger(sent.treeId) || !Number.isSafeInteger(sent.fee) || sent.fee < 0) {
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='REVIEW', last_error='unusable note' WHERE ledger_id=?").run(id);
      alert(`Ecash withdrawal ${id} (${e.amount} grains, player ${short(e.user_id)}): the helper answered without a usable note. The player's grains stay reserved. Operator review required.`);
      return;
    }
    // Store the note and leave 'reserved' together. From here on this request
    // is paid by this exact note and nothing else.
    sql.transaction(() => {
      sql.prepare("UPDATE xsl_ecash_withdrawals SET state='UNCLAIMED', note_enc=?, tree_id=?, nullifier=?, fee=?, issued_at=?, last_error=NULL WHERE ledger_id=? AND state='RESERVED'")
        .run(seal(sent.token), sent.treeId, sent.nullifier, sent.fee, nowSec(), id);
      if (noteRow(id).state !== 'UNCLAIMED') throw new Error('ecash withdrawal already bound to a different note');
      db.transitionLedgerStatus(id, ['reserved'], 'in_flight', { feeSats: sent.fee });
      if (!sent.reused && house.balance !== null) house.balance = Math.max(0, house.balance - sent.amount - sent.fee);
    })();
    observe(id, 'ecash_withdrawal_issued', now() - started);
    console.log(`[Ecash] Withdrawal note made: ${e.amount} grains, player ${short(e.user_id)}, request ${short(e.request_id)}`);
    // Our copy is stored; the helper may drop its own. Not critical if it fails.
    try { await ecash.forget(reference); } catch (_) { /* retried implicitly: the helper keeps it, encrypted with the wallet */ }
    notify(id);
  }

  // Has the player's wallet imported the note? Once the mint shows it spent,
  // the withdrawal is finished and our copy of the note is deleted.
  // Must run inside `exclusive`.
  async function markCollected() {
    const rows = sql.prepare("SELECT ledger_id, tree_id, nullifier FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED' ORDER BY ledger_id").all();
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
      const steps = [['pending deposits', settlePendingDeposits], ['withdrawals', advanceWithdrawals], ['collected notes', markCollected]];
      for (const [name, step] of steps) {
        try { await step(); }
        catch (error) { alertOnce(`step:${name}`, `Ecash maintenance (${name}) failed: ${error.message}`); }
      }
      return report();
    });
  }

  // Refuse to run against anything but the mint this instance was set up for.
  // Testnet ecash must never be credited to another network's accounts.
  async function verifyMint() {
    const info = await ecash.info();
    const problems = [];
    if (config.SCRUPLE.network !== 'testnet') problems.push(`this instance is on ${config.SCRUPLE.network}; ecash is testnet only`);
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
      depositsEnabled: depositsEnabled(), withdrawalsEnabled: withdrawalsEnabled() };
  }
  // The operator's view: what the house holds in ecash, what is still out, and what the mint has cost.
  function report() {
    const one = (q) => sql.prepare(q).get();
    const deposits = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, COALESCE(SUM(fee),0) AS fees FROM xsl_ecash_deposits WHERE state='DONE'");
    const issued = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, COALESCE(SUM(fee),0) AS fees FROM xsl_ecash_withdrawals WHERE state IN ('UNCLAIMED','COLLECTED')");
    const uncollected = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains, MIN(issued_at) AS oldest FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED'");
    const waiting = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains FROM xsl_ecash_withdrawals WHERE state='RESERVED'");
    const review = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains FROM xsl_ecash_withdrawals WHERE state='REVIEW'");
    const pending = one("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS grains FROM xsl_ecash_deposits WHERE state='PENDING'");
    return {
      enabled: enabled(), mintStatus: house.status, houseGrains: house.balance, readAt: house.readAt || null,
      uncollected: { count: uncollected.n, grains: uncollected.grains, oldestIssuedAt: uncollected.oldest },
      walletGrains: house.balance === null ? null : house.balance + uncollected.grains,
      deposits: { count: deposits.n, grains: deposits.grains },
      withdrawals: { count: issued.n, grains: issued.grains },
      pendingDeposits: { count: pending.n, grains: pending.grains },
      waitingWithdrawals: { count: waiting.n, grains: waiting.grains },
      review: { count: review.n, grains: review.grains },
      swapFeesPaidGrains: deposits.fees + issued.fees,
      lostSends: house.lostSends,
    };
  }

  return {
    requestDeposit, previewDeposit, requestWithdrawal,
    maintain, verifyMint,
    walletGrains, owns,
    playerNotes, limits, report,
    depositsEnabled, withdrawalsEnabled,
  };
}

module.exports = { createScrupleEcashPayments };
