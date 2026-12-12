'use strict';
/**
 * Custodial account payments in Scruple (XSL). Amounts are GRAINS
 * (100,000,000 grains = 1 XSL), stored in the xsl_ ledger tables. Because the
 * ledger functions are shared with the Lightning rail, fields named *Sats /
 * *_sats carry grains here.
 *
 * Deposits. Each player has one permanent on-chain address. A coin arriving
 * there is recorded when it is first seen in a block and credited once it is
 * buried under SCRUPLE_DEPOSIT_CONFIRMATIONS blocks. A coin is identified by
 * "<txid>:<output index>", and UNIQUE(payment_hash, direction) in the ledger
 * makes a second credit for the same coin impossible.
 *
 * Withdrawals. The account is debited and the request recorded in one
 * transaction. The helper (scruple-teller) then signs the payment and locks its
 * coins WITHOUT broadcasting; the signed transaction is stored here before it
 * is ever submitted. From then on the same transaction is re-submitted until
 * the chain confirms it. Nothing else is ever signed for that request, so a
 * crash, timeout or lost reply cannot pay twice, and an unknown outcome is
 * never refunded. A refund happens only when the helper refuses BEFORE signing
 * for a reason that cannot change (bad address, amount below the dust floor).
 *
 * Coins of a deposit that has not been credited yet are never handed to the
 * helper as spendable, so a withdrawal cannot consume a deposit before its
 * owner is credited.
 */
const { createTableTransfers } = require('./table-transfers');

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
// Helper refusals that happen before anything is signed and cannot succeed later.
const DEFINITIVE_PREPARE_FAILURES = new Set(['BAD_ADDRESS', 'BELOW_DUST']);
const SOLVENCY_CONFIRMATIONS = 2;
const BOOKS_CONFIRMATIONS = 2;

function createScruplePayments(deps) {
  const {
    node, teller, db, config, getGame,
    liveStacksTotal = () => 0,
    onDeposit = () => {},
    onRefund = () => {},
    onWithdrawalUpdate = () => {},
    alert = (m) => console.error('[Scruple][ALERT]', m),
    now = () => Date.now(),
  } = deps;

  const S = () => config.SCRUPLE;
  const T = db.MONEY_TABLES;
  if (db.MONEY_PREFIX !== 'xsl_') throw new Error('Scruple payments require the grains ledger (SCRUPLE_ENABLED=true before the database loads)');
  const sql = db.db;
  const nowSec = () => Math.floor(now() / 1000);

  // ---- telemetry / alerts ---------------------------------------------------
  function observe(row, event, elapsedMs = null) {
    try { db.recordPaymentEvent(row.id, event, elapsedMs); }
    catch (_) { alert('Payment telemetry could not be recorded'); }
  }
  // The maintenance loop runs every few seconds; the same standing problem must
  // not page the operator on every pass.
  const lastAlertAt = new Map();
  function alertOnce(key, message, everyMs = 15 * 60 * 1000) {
    const last = lastAlertAt.get(key) || 0;
    if (now() - last < everyMs) return;
    lastAlertAt.set(key, now());
    alert(message);
  }

  // ---- circuit breaker ------------------------------------------------------
  let breaker = { tripped: false, reason: null };
  function tripBreaker(reason) {
    if (!breaker.tripped) { breaker = { tripped: true, reason }; alert(`CIRCUIT BREAKER TRIPPED: ${reason}`); }
  }
  function resetBreaker() { breaker = { tripped: false, reason: null }; insolventStreak = 0; unbackedStreak = 0; }
  function breakerState() { return { ...breaker }; }
  function withdrawalsEnabled() { return config.WITHDRAWALS_ENABLED && !breaker.tripped; }

  // ---- what the site owes ---------------------------------------------------
  function pendingWithdrawalRows() {
    return db.getPendingLedger().filter(r => r.direction === 'withdrawal');
  }
  function outstandingWithdrawals() {
    return pendingWithdrawalRows().reduce((sum, r) => sum + r.amount_sats, 0);
  }
  function totalOwed() {
    return liveStacksTotal() + db.sumWalletCredits() + db.sumHeldDeposits() + outstandingWithdrawals();
  }
  // New deposits stop once the site holds its limit. Coins that arrive anyway
  // are still credited: an on-chain payment cannot be refused.
  function depositsEnabled() {
    if (config.DEPOSITS_ENABLED === false || breaker.tripped) return false;
    return !(S().hotWalletCapGrains && totalOwed() >= S().hotWalletCapGrains);
  }

  // ---- one thing at a time --------------------------------------------------
  // Deposit scans, signing and solvency all read or change the same wallet and
  // ledger. Running them strictly one after another removes every interleaving.
  let queue = Promise.resolve();
  function exclusive(task) {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  // ---- wallet addresses -----------------------------------------------------
  let walletHashes = null; // Set of every address hash the hot wallet owns
  let walletHashesAt = 0;
  // Read again every few minutes as well: the operator may add an address for
  // the float with the helper directly, outside this process.
  const WALLET_HASHES_MAX_AGE_MS = 5 * 60 * 1000;
  async function ownedHashes(force = false) {
    if (!walletHashes || force || now() - walletHashesAt > WALLET_HASHES_MAX_AGE_MS) {
      walletHashes = new Set((await teller.addresses()).map(k => k.addrHash));
      walletHashesAt = now();
    }
    return walletHashes;
  }
  const withdrawalTx = id => sql.prepare('SELECT * FROM xsl_withdrawal_txs WHERE ledger_id=?').get(id);
  const depositAddressRow = userId => sql.prepare('SELECT * FROM xsl_deposit_addresses WHERE user_id=?').get(userId);

  // ======================= DEPOSIT ADDRESSES ==============================

  const addressRequests = new Map();
  function getDepositAddress({ userId }) {
    if (typeof userId !== 'string' || !userId) return Promise.reject(new Error('Sign in to deposit'));
    const existing = depositAddressRow(userId);
    if (existing) return Promise.resolve(publicAddress(existing));
    if (!depositsEnabled()) return Promise.reject(new Error('New deposits are temporarily paused'));
    if (addressRequests.has(userId)) return addressRequests.get(userId);
    const request = exclusive(async () => {
      const again = depositAddressRow(userId);
      if (again) return publicAddress(again);
      const derived = await teller.address();
      if (!/^[0-9a-f]{64}$/.test(derived.addrHash) || typeof derived.address !== 'string' || !derived.address) {
        throw new Error('Deposit address could not be created');
      }
      // The wallet file holding this key is already saved (the helper saves
      // before answering). If this insert is lost, the address is simply unused.
      sql.prepare('INSERT INTO xsl_deposit_addresses(user_id,hd_index,addr_hash,address) VALUES(?,?,?,?)')
        .run(userId, derived.index ?? null, derived.addrHash, derived.address);
      walletHashes?.add(derived.addrHash);
      return publicAddress(depositAddressRow(userId));
    }).finally(() => addressRequests.delete(userId));
    addressRequests.set(userId, request);
    return request;
  }
  function publicAddress(row) {
    return { address: row.address, confirmations: S().depositConfirmations, minDepositGrains: config.SCRUPLE_DUST_GRAINS };
  }

  // ======================= CHAIN SNAPSHOT =================================

  // One consistent view: the chain tip and every coin the hot wallet holds.
  // The tip is read before and after; if a block arrived in between, read again.
  async function takeSnapshot() {
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = await node.info();
      if (before.network !== S().network) throw new Error(`Scruple node is on ${before.network || 'an unknown network'}, expected ${S().network}`);
      if (!before.txindex) throw new Error('Scruple node must run with --txindex');
      if (before.headerHeight > before.height + 1) throw new Error('Scruple node is still synchronizing');
      if (S().network !== 'devnet' && before.connectedPeers < 1) throw new Error('Scruple node has no peers');
      const coins = await node.utxos([...await ownedHashes()]);
      const after = await node.info();
      if (after.tipHash === before.tipHash) return { height: before.height, tipHash: before.tipHash, coins };
    }
    throw new Error('Scruple chain tip kept changing while reading it');
  }

  // ======================= DEPOSITS =======================================

  // Idempotent account credit for one coin.
  function creditDeposit(key, amount) {
    const started = now();
    const res = sql.transaction(() => {
      const result = db.settleDeposit(key, amount);
      if (result.row && ['settled', 'amount_mismatch'].includes(result.status)) db.getAccountBalance(result.row.user_id);
      return result;
    })();
    if (['settled', 'amount_mismatch'].includes(res.status)) {
      observe(res.row, 'deposit_credited', now() - started);
      try { onDeposit(res.row); } catch (_) { alert('Deposit notification failed; credited funds remain recorded'); }
    }
    return res;
  }

  let liveDeposits = new Map(); // coin key -> { userId, amount, confirmations } (unspent coins at player addresses)
  function scanDeposits(snapshot) {
    const addresses = new Map(sql.prepare('SELECT user_id, addr_hash, address FROM xsl_deposit_addresses').all().map(r => [r.addr_hash, r]));
    const seen = new Map();
    for (const coin of snapshot.coins.values()) {
      const owner = addresses.get(coin.addrHash);
      if (!owner) continue; // change, or the operator's own float
      if (!Number.isSafeInteger(coin.amount) || coin.amount <= 0) continue;
      const confirmations = Math.max(0, snapshot.height - coin.height + 1);
      seen.set(coin.key, { userId: owner.user_id, amount: coin.amount, confirmations, txid: coin.txid });
      let row = db.getLedgerByHash(coin.key, 'deposit');
      if (!row) {
        db.createDepositRow({ userId: owner.user_id, tableId: db.ACCOUNT, amountSats: coin.amount,
          paymentHash: coin.key, bolt11: owner.address, seatIndex: null });
        row = db.getLedgerByHash(coin.key, 'deposit');
        observe(row, 'deposit_seen');
      }
      // A coin that left the chain in a reorganization and came back.
      if (row.status === 'expired' && confirmations < S().depositConfirmations) db.transitionLedgerStatus(row.id, ['expired'], 'pending');
      if (['pending', 'expired'].includes(row.status) && confirmations >= S().depositConfirmations && coin.mature) {
        creditDeposit(coin.key, coin.amount);
      }
    }
    // A deposit seen in a block but gone before it was credited was removed by
    // a chain reorganization (uncredited coins are never spendable by us). It
    // stays on record and is credited if the coin returns.
    for (const row of db.getPendingLedger()) {
      if (row.direction !== 'deposit' || seen.has(row.payment_hash)) continue;
      if (db.transitionLedgerStatus(row.id, ['pending'], 'expired')) {
        alert(`Scruple deposit ${row.payment_hash} (${row.amount_sats} grains) left the chain before it was credited. Nothing was credited; it will be credited if it confirms again.`);
      }
    }
    liveDeposits = seen;
  }

  // The wallet's coins, sorted into what belongs to the books and what may be
  // spent. A coin at a player's address whose deposit is not credited yet is
  // neither: it is not owed to anyone yet, and it must not pay a withdrawal.
  // A coin may be spent only once it is buried under SCRUPLE_SPEND_CONFIRMATIONS
  // blocks: Scruple transactions point at a coin's position in the chain, so a
  // payment signed against a coin that a small reorganization then moves could
  // never confirm.
  function walletView(snapshot) {
    const playerHashes = new Set(sql.prepare('SELECT addr_hash FROM xsl_deposit_addresses').all().map(r => r.addr_hash));
    const spendable = [];
    let total = 0;
    for (const coin of snapshot.coins.values()) {
      if (playerHashes.has(coin.addrHash) && db.getLedgerByHash(coin.key, 'deposit')?.status !== 'credited') continue;
      total += coin.amount;
      if (coin.mature && snapshot.height - coin.height + 1 >= S().spendConfirmations) spendable.push(coin.key);
    }
    return { spendable, total };
  }
  const inputKeysOf = id => { try { return JSON.parse(withdrawalTx(id)?.inputs_json || '[]'); } catch (_) { return []; } };

  // ======================= ACCOUNT <-> TABLE ==============================

  const { buyInFromAccount, returnStackToAccount } = createTableTransfers({
    db, config, getGame, isPaused: () => breaker.tripped, depositHint: 'Deposit Scruple first.',
  });

  // ======================= WITHDRAWALS ====================================

  function publicStatus(row) {
    const tx = withdrawalTx(row.id);
    const status = row.status === 'refunded' ? 'failed' : row.status === 'reserved' ? 'in_flight' : row.status;
    return { status, paymentHash: row.payment_hash, amountSats: row.amount_sats,
      netGrains: tx?.net_grains ?? null, feeGrains: tx?.fee_charge_grains ?? null,
      address: tx?.address ?? row.bolt11, txid: tx?.txid ?? null };
  }

  async function requestWithdrawal({ userId, address, amount, requestId, onReserved = () => {} }) {
    if (!withdrawalsEnabled()) throw new Error('Withdrawals are temporarily paused');
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('Invalid withdrawal request');
    if (typeof address !== 'string' || !address.trim() || address.length > 200) throw new Error('Enter a Scruple address');
    amount = Number(amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter a whole number of grains');

    // A lost reply must be retryable. The same request id never reserves or
    // sends a second payment.
    const existing = db.getLedgerByHash(requestId, 'withdrawal');
    if (existing) {
      if (existing.user_id !== userId || existing.amount_sats !== amount) throw new Error('This withdrawal was already submitted');
      return publicStatus(existing);
    }

    const fee = S().withdrawalFeeGrains;
    const net = amount - fee;
    if (amount < S().minWithdrawalGrains) throw new Error(`Minimum withdrawal is ${S().minWithdrawalGrains} grains`);
    if (S().maxWithdrawalGrains && amount > S().maxWithdrawalGrains) throw new Error(`Maximum withdrawal is ${S().maxWithdrawalGrains} grains`);
    if (net < config.SCRUPLE_DUST_GRAINS) throw new Error('Amount is too small to send after the network fee');
    if (amount > db.getAccountBalance(userId)) throw new Error('Amount exceeds available account balance');

    let parsed;
    try { parsed = await teller.parse(address.trim()); }
    catch (error) {
      if (error.code === 'BAD_ADDRESS') throw new Error(`That is not a valid Scruple ${S().network} address`);
      throw new Error('The address could not be checked right now. Your balance is unchanged; please try again.');
    }
    if (parsed.version !== 1 && parsed.version !== 2) throw new Error('Unsupported Scruple address type');
    let owned;
    try { owned = await ownedHashes(); }
    catch (_) { throw new Error('The wallet is unavailable right now. Your balance is unchanged; please try again.'); }
    if (owned.has(parsed.addrHash) || sql.prepare('SELECT 1 FROM xsl_deposit_addresses WHERE addr_hash=?').get(parsed.addrHash)) {
      throw new Error('That is a SatoshiStacks deposit address. Withdraw to your own wallet.');
    }

    // Reserve the account credit and record the request in one transaction. A
    // concurrent buy-in or withdrawal must see the reduced balance.
    let row;
    try {
      row = sql.transaction(() => {
        if (!withdrawalsEnabled()) throw new Error('Withdrawals are temporarily paused');
        if (db.getAccountBalance(userId) < amount) throw new Error('Your balance changed — please retry');
        db.insertWithdrawalReserved({ userId, tableId: db.ACCOUNT, amountSats: amount, paymentHash: requestId, bolt11: parsed.address, seatIndex: null });
        const r = db.getLedgerByHash(requestId, 'withdrawal');
        sql.prepare('INSERT INTO xsl_withdrawal_txs(ledger_id,address,addr_hash,net_grains,fee_charge_grains) VALUES(?,?,?,?,?)')
          .run(r.id, parsed.address, parsed.addrHash, net, fee);
        observe(r, 'withdrawal_reserved');
        db.debitAccount(userId, db.ACCOUNT, 'withdrawal_reserved', amount);
        return r;
      })();
    } catch (e) {
      if (e && (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE/.test(String(e.message)))) throw new Error('This withdrawal was already submitted');
      throw e;
    }

    try { onReserved(publicStatus(row)); }
    catch (error) { alert(`Withdrawal reservation notification failed: ${error.message}`); }

    // Sign and send now rather than on the next maintenance pass. Any failure
    // here leaves the request reserved for the maintenance loop to continue.
    try { await exclusive(async () => { const snapshot = await takeSnapshot(); scanDeposits(snapshot); await advanceWithdrawal(row.id, snapshot); }); }
    catch (error) { alertOnce(`dispatch:${row.id}`, `Scruple withdrawal ${row.id} could not be sent yet: ${error.message}. It stays queued.`); }
    return publicStatus(db.getLedgerById(row.id));
  }

  // Re-credit a player after a DEFINITIVE pre-signing refusal. Only ever from `failed`.
  function doRefund(row) {
    const fresh = sql.transaction(() => {
      const current = db.getLedgerById(row.id);
      if (!current || current.status !== 'failed') return null;
      // Belt and braces: a request that has a signed transaction can never be refunded.
      if (withdrawalTx(current.id)?.txid) return null;
      db.creditAccount(current.user_id, current.table_id, 'withdrawal_refunded', current.amount_sats);
      db.updateLedgerStatus(current.id, 'refunded', { settledAt: nowSec() });
      return current;
    })();
    if (!fresh) return;
    try { onRefund(fresh); } catch (e) { alert(`Refund handler failed for withdrawal ${row.id}: ${e.message}`); }
  }

  function notify(id) {
    try { const row = db.getLedgerById(id); if (row) onWithdrawalUpdate(row.user_id, publicStatus(row)); }
    catch (_) { /* a notification must never affect the payment */ }
  }

  // Move one withdrawal as far as it can go right now. Must run inside `exclusive`.
  async function advanceWithdrawal(id, snapshot) {
    let row = db.getLedgerById(id);
    if (!row || row.direction !== 'withdrawal') return;
    if (row.status === 'failed') { doRefund(row); notify(id); return; }

    if (row.status === 'reserved') {
      const tx = withdrawalTx(id);
      if (!tx) { alertOnce(`orphan:${id}`, `Scruple withdrawal ${id} has no payment details; operator review required.`); return; }
      if (breaker.tripped) return; // nothing new is signed while payments are paused
      let prepared;
      try {
        // The player's fee pays the miner. A payment that needs more than that
        // (many small coins) may use the wallet's surplus, never players' money.
        const feeCeiling = tx.fee_charge_grains + Math.max(0, projectedSurplus(snapshot));
        prepared = await teller.prepare({ reference: `w${id}`, to: tx.address, amount: tx.net_grains,
          feeRate: S().feeRate, allowed: walletView(snapshot).spendable, maxFee: tx.fee_charge_grains, feeCeiling });
      } catch (error) {
        sql.prepare('UPDATE xsl_withdrawal_txs SET last_error=? WHERE ledger_id=?').run(String(error.message).slice(0, 300), id);
        if (DEFINITIVE_PREPARE_FAILURES.has(error.code)) {
          // Refused before signing, for a reason that cannot change: refund.
          if (db.transitionLedgerStatus(id, ['reserved'], 'failed')) { observe(row, 'withdrawal_failed'); doRefund(row); notify(id); }
          return;
        }
        if (error.code === 'INSUFFICIENT_FUNDS') {
          alertOnce(`funds:${id}`, `Scruple withdrawal ${id} (${row.amount_sats} grains) is waiting: the hot wallet has no spendable coins for it right now (${error.message}).`);
        } else if (error.code === 'DUST_CHANGE' || error.code === 'FEE_TOO_HIGH') {
          alertOnce(`fee:${id}`, `Scruple withdrawal ${id} (${row.amount_sats} grains) is waiting: sending it now would cost more in network fee than the hot wallet has spare (${error.message}). Add a small float to the hot wallet; it goes out on its own once it can.`);
        } else {
          alertOnce(`prepare:${id}`, `Scruple withdrawal ${id} could not be signed (${error.code || 'error'}): ${error.message}. It stays queued.`);
        }
        return; // stays reserved; the same reference is retried
      }
      walletHashes = null; // signing may have added a change address
      if (!/^[0-9a-f]{64}$/.test(prepared.txid || '') || prepared.sendAmount !== tx.net_grains) {
        alertOnce(`prepare:${id}`, `Scruple withdrawal ${id}: the helper returned an unexpected transaction; operator review required.`, 60 * 1000);
        return;
      }
      // Persist the signed transaction and leave 'reserved' together. From here
      // on this request can only ever be paid by this exact transaction.
      sql.transaction(() => {
        sql.prepare(`UPDATE xsl_withdrawal_txs SET txid=?, tx_hex=COALESCE(?,tx_hex), network_fee_grains=?, inputs_json=?, prepared_at=?, last_error=NULL
          WHERE ledger_id=? AND txid IS NULL`).run(prepared.txid, prepared.txHex, prepared.fee ?? null, JSON.stringify(prepared.inputKeys), nowSec(), id);
        if (withdrawalTx(id).txid !== prepared.txid) throw new Error('withdrawal already bound to a different transaction');
        db.transitionLedgerStatus(id, ['reserved'], 'in_flight');
      })();
      observe(row, 'withdrawal_signed');
      row = db.getLedgerById(id);
    }

    if (row.status !== 'in_flight') return;
    const tx = withdrawalTx(id);
    if (!tx?.txid) { alertOnce(`orphan:${id}`, `Scruple withdrawal ${id} is in flight without a transaction; operator review required.`); return; }

    let state;
    try { state = await node.getTx(tx.txid); }
    catch (error) { alertOnce(`track:${id}`, `Scruple withdrawal ${id} (${tx.txid}) could not be checked: ${error.message}`); return; }

    if (state.status === 'confirmed') {
      if (state.confirmations >= S().withdrawalConfirmations) {
        if (db.transitionLedgerStatus(id, ['in_flight'], 'succeeded', { feeSats: tx.network_fee_grains ?? state.fee ?? 0, settledAt: nowSec() })) {
          sql.prepare('UPDATE xsl_withdrawal_txs SET confirmed_height=? WHERE ledger_id=?').run(state.blockHeight, id);
          observe(row, 'withdrawal_succeeded');
          notify(id);
        }
      }
      return;
    }
    if (state.status === 'mempool') {
      if (!tx.first_broadcast_at) { sql.prepare('UPDATE xsl_withdrawal_txs SET first_broadcast_at=?, last_broadcast_at=? WHERE ledger_id=?').run(nowSec(), nowSec(), id); notify(id); }
      if (state.doubleSpendDetected) alertOnce(`ds:${id}`, `Scruple withdrawal ${id} (${tx.txid}) has a competing transaction in the network; operator review required.`);
      return;
    }

    // Not in a block and not in the mempool: (re)submit the SAME transaction.
    if (!tx.tx_hex) { alertOnce(`nohex:${id}`, `Scruple withdrawal ${id} (${tx.txid}) is not on chain and its signed transaction is unavailable; operator review required.`); return; }
    let sent;
    try { sent = await node.submitTx(tx.tx_hex); }
    catch (error) { alertOnce(`submit:${id}`, `Scruple withdrawal ${id} could not be submitted (will retry): ${error.message}`); return; }
    if (sent.accepted) {
      if (sent.txid && sent.txid !== tx.txid) { alert(`Scruple withdrawal ${id}: node reported txid ${sent.txid}, expected ${tx.txid}; operator review required.`); return; }
      sql.prepare('UPDATE xsl_withdrawal_txs SET first_broadcast_at=COALESCE(first_broadcast_at,?), last_broadcast_at=?, last_error=NULL WHERE ledger_id=?').run(nowSec(), nowSec(), id);
      if (!tx.first_broadcast_at) { observe(row, 'withdrawal_broadcast'); notify(id); }
      return;
    }
    // A definite refusal. It is NEVER a reason to refund: the transaction is
    // signed, and may confirm later or already be known to the node.
    sql.prepare('UPDATE xsl_withdrawal_txs SET last_error=? WHERE ledger_id=?').run(String(sent.error).slice(0, 300), id);
    if (/already|duplicate|known/i.test(sent.error)) return;
    alertOnce(`refused:${id}`, `Scruple withdrawal ${id} (${tx.txid}) was refused by the node: ${sent.error}. It stays in flight; operator review required.`);
  }

  async function advanceWithdrawals(snapshot) {
    for (const listed of pendingWithdrawalRows()) {
      try { await advanceWithdrawal(listed.id, snapshot); }
      catch (error) { alertOnce(`advance:${listed.id}`, `Scruple withdrawal ${listed.id} could not be processed: ${error.message}`); }
    }
  }

  // ======================= SOLVENCY + BOOKS ===============================

  // The hot wallet must hold at least what players are owed. Both sides are
  // read from the same snapshot. A signed withdrawal whose coins have already
  // left the wallet (confirmed, but not yet buried deep enough to be marked
  // succeeded) has been paid from the wallet's point of view, so it is not
  // counted as still owed.
  let insolventStreak = 0;
  function solvencyReport(snapshot) {
    const wallet = walletView(snapshot).total;
    let paidButUnsettled = 0;
    for (const row of pendingWithdrawalRows()) {
      if (row.status !== 'in_flight') continue;
      const keys = inputKeysOf(row.id);
      if (keys.length && keys.every(k => !snapshot.coins.has(k))) paidButUnsettled += row.amount_sats;
    }
    const owed = totalOwed() - paidButUnsettled;
    return { wallet, owed, surplus: wallet - owed, height: snapshot.height };
  }
  // What the wallet will have spare once every payment already signed has
  // left it. A signed payment whose coins are still in the snapshot will take
  // (amount - fee collected + network fee) out of the wallet while the books
  // drop by the full amount; only the ones that cost extra are counted.
  function projectedSurplus(snapshot) {
    let surplus = solvencyReport(snapshot).surplus;
    for (const row of pendingWithdrawalRows()) {
      if (row.status !== 'in_flight') continue;
      const tx = withdrawalTx(row.id);
      const keys = inputKeysOf(row.id);
      if (!tx || !keys.length || keys.every(k => !snapshot.coins.has(k))) continue;
      surplus += Math.min(0, tx.fee_charge_grains - (tx.network_fee_grains ?? 0));
    }
    return surplus;
  }
  function solvencyCheck(snapshot) {
    const report = solvencyReport(snapshot);
    if (report.wallet >= report.owed) { insolventStreak = 0; return { ok: true, ...report }; }
    insolventStreak++;
    if (insolventStreak >= SOLVENCY_CONFIRMATIONS) {
      tripBreaker(`Solvency violation: hot wallet holds ${report.wallet} grains but players are owed ${report.owed}`);
    }
    return { ok: false, reason: 'insolvent', ...report };
  }

  //   owed  ==  deposits credited − withdrawals paid
  // needs no node at all. Grains owed that no deposit explains pause payments.
  let unbackedStreak = 0;
  function booksReport() {
    const received = db.sumDepositsReceived();
    const paidOut = db.sumSucceededWithdrawals();
    const revenue = db.sumIdentifierRevenue();
    const expectedOwed = received - paidOut - revenue;
    const owed = totalOwed();
    const accounts = db.accountHistoryMismatches();
    const unbackedAccountSats = accounts.reduce((sum, a) => sum + Math.max(0, a.diffSats), 0);
    return { received, paidOut, revenue, expectedOwed, owed, differenceSats: owed - expectedOwed, unbackedAccountSats,
      accounts: accounts.map(a => ({ ...a, userId: String(a.userId).slice(0, 12) })) };
  }
  function booksCheck() {
    let report;
    try { report = booksReport(); }
    catch (e) { alert(`Books check could not run: ${e.message}`); return { ok: true, skipped: true }; }
    const unbacked = Math.max(report.differenceSats, report.unbackedAccountSats, 0);
    if (unbacked > 0) {
      unbackedStreak++;
      if (unbackedStreak >= BOOKS_CONFIRMATIONS) {
        tripBreaker(`Books do not balance: ${unbacked} grains are owed to players that no deposit explains (owed ${report.owed}, expected ${report.expectedOwed})`);
        return { ok: false, reason: 'unbacked_grains', ...report };
      }
      return { ok: true, unconfirmed: true, ...report };
    }
    unbackedStreak = 0;
    if (report.differenceSats < 0 || report.accounts.length) {
      alertOnce('books-surplus', `Books check: ${-report.differenceSats} grains received are not credited to any player (owed ${report.owed}, expected ${report.expectedOwed}; ${report.accounts.length} account(s) differ from their history). Payments continue; investigate.`, 6 * 60 * 60 * 1000);
    }
    return { ok: true, ...report };
  }

  // ======================= MAINTENANCE ====================================

  let lastStatus = { ok: false, reason: 'starting' };
  // One full pass: read the chain, credit deposits, advance withdrawals, then
  // check that the wallet covers what is owed. Throws when the node or helper
  // is unreachable; the caller marks the wallet not ready.
  function maintain() {
    return exclusive(async () => {
      let snapshot = await takeSnapshot();
      scanDeposits(snapshot);
      await advanceWithdrawals(snapshot);
      // Signing may have added a change address, and time has passed: judge
      // solvency on a fresh snapshot taken after all ledger changes.
      snapshot = await takeSnapshot();
      scanDeposits(snapshot);
      const solvency = solvencyCheck(snapshot);
      const books = booksCheck();
      if (S().hotWalletCapGrains && solvency.owed > S().hotWalletCapGrains) {
        alertOnce('cap', `Scruple exposure ${solvency.owed} grains is above the hot-wallet cap ${S().hotWalletCapGrains}. New deposits are paused.`, 60 * 60 * 1000);
      }
      lastStatus = { ok: solvency.ok && books.ok && !breaker.tripped,
        reason: breaker.reason || (solvency.ok ? null : solvency.reason) || (books.ok ? null : books.reason) || null,
        height: snapshot.height, walletGrains: solvency.wallet, owedGrains: solvency.owed, surplusGrains: solvency.surplus, checkedAt: now() };
      return lastStatus;
    });
  }

  // What a player sees about money on its way in or out.
  function playerActivity(userId) {
    const incoming = [];
    for (const [key, d] of liveDeposits) {
      if (d.userId !== userId) continue;
      const row = db.getLedgerByHash(key, 'deposit');
      if (row?.status === 'credited') continue;
      incoming.push({ txid: d.txid, amountGrains: d.amount, confirmations: d.confirmations, required: S().depositConfirmations });
    }
    return { incoming };
  }

  return {
    rail: 'scruple',
    buyInFromAccount, returnStackToAccount,
    getDepositAddress, depositAddressFor: userId => { const row = depositAddressRow(userId); return row ? row.address : null; },
    requestWithdrawal,
    maintain, status: () => ({ ...lastStatus }),
    playerActivity,
    solvencyReport, booksCheck, booksReport,
    outstandingWithdrawals, outstandingFeeBudgets: () => 0,
    totalOwed,
    metrics: () => db.paymentMetrics(),
    withdrawalsEnabled, depositsEnabled,
    tripBreaker, resetBreaker, breakerState,
  };
}

module.exports = { createScruplePayments };
