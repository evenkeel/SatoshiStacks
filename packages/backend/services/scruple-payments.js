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
 *
 * Instant deposits (optional). A payment is credited while it is still
 * unconfirmed, once this node has held it in its mempool for a few seconds
 * with no competing transaction. Each one is tracked in xsl_instant_credits
 * until its coin is buried. Three things keep that honest:
 *   - A sender may bump the fee of a waiting payment, which gives it a new
 *     transaction id. The replacement spends the same coins, so it is
 *     recognised as the SAME deposit and never credited a second time.
 *   - A payment that is gone for good (its coins were spent by something else
 *     in a block) is reversed when the credit is still in the account;
 *     otherwise it stops counting toward the wallet and the solvency check
 *     sees the hole.
 *   - Withdrawals are signed only when CONFIRMED coins cover everything owed.
 *     Money that has not arrived yet can be played with, but nobody is paid
 *     out against it: only the operator's own float can ever be at risk.
 */
const crypto = require('crypto');
const { createTableTransfers } = require('./table-transfers');

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
// Helper refusals that happen before anything is signed and cannot succeed later.
const DEFINITIVE_PREPARE_FAILURES = new Set(['BAD_ADDRESS', 'BELOW_DUST']);
const SOLVENCY_CONFIRMATIONS = 2;
const BOOKS_CONFIRMATIONS = 2;
// The helper's reference for a withdrawal. The ledger id alone would repeat if
// the database were ever recreated beside the same wallet file, so the request
// id is folded in.
const signingReference = row => `w${row.id}-${crypto.createHash('sha256').update(String(row.payment_hash)).digest('hex').slice(0, 16)}`;
const MEMPOOL_LOOKUPS_PER_PASS = 500;

function createScruplePayments(deps) {
  const {
    node, teller, db, config, getGame,
    liveStacksTotal = () => 0,
    onDeposit = () => {},
    onRefund = () => {},
    onWithdrawalUpdate = () => {},
    alert = (m) => console.error('[Scruple][ALERT]', m),
    now = () => Date.now(),
    // Only with SCRUPLE_ECASH_ENABLED: { walletGrains(), owns(ledgerId) } from
    // services/scruple-ecash-payments.js. Absent, nothing below changes.
    ecash = null,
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

  // ---- facts that survive a restart -------------------------------------------
  const stateGet = key => sql.prepare('SELECT value FROM xsl_state WHERE key=?').get(key)?.value ?? null;
  const stateSet = (key, value) => sql.prepare(`INSERT INTO xsl_state(key,value,updated_at) VALUES(?,?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(key, value, nowSec());

  // ---- circuit breaker ------------------------------------------------------
  // Saved in the database: a restart (a deploy, a crash) must not quietly
  // resume payments that were stopped for a reason. Only the operator clears it.
  let breaker = (() => {
    const saved = stateGet('breaker');
    if (!saved) return { tripped: false, reason: null };
    try {
      const b = JSON.parse(saved);
      if (b && b.tripped === false) return { tripped: false, reason: null };
      return { tripped: true, reason: String(b?.reason || 'unknown'), since: b?.since ?? null };
    } catch (_) { return { tripped: true, reason: 'saved breaker state could not be read' }; }
  })();
  function tripBreaker(reason) {
    if (breaker.tripped) return;
    breaker = { tripped: true, reason, since: nowSec() };
    try { stateSet('breaker', JSON.stringify(breaker)); }
    catch (error) { alert(`The tripped circuit breaker could not be saved (${error.message}); a restart would clear it.`); }
    alert(`CIRCUIT BREAKER TRIPPED: ${reason}`);
  }
  function resetBreaker() {
    breaker = { tripped: false, reason: null };
    sql.prepare('DELETE FROM xsl_state WHERE key=?').run('breaker');
    insolventStreak = 0; unbackedStreak = 0;
  }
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
      // The helper's own words can name files on the server: they go to the
      // operator, and the player gets a plain message.
      let derived;
      try { derived = await teller.address(); }
      catch (error) {
        alertOnce('address', `A Scruple deposit address could not be created: ${error.message}`);
        throw new Error('A deposit address could not be created right now. Please try again shortly.');
      }
      if (!/^[0-9a-f]{64}$/.test(derived.addrHash) || typeof derived.address !== 'string' || !derived.address) {
        alertOnce('address', 'The signing helper returned an unusable deposit address.');
        throw new Error('A deposit address could not be created right now. Please try again shortly.');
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

  // What each waiting transaction pays, remembered while it stays in the
  // mempool (a transaction's outputs never change).
  let mempoolCache = new Map(); // txid -> { outputs: [{ index, addrHash, addrVersion, amount }], inputs: [coin ids] }
  async function mempoolView(ids) {
    const next = new Map();
    let lookups = 0;
    for (const txid of ids) {
      let entry = mempoolCache.get(txid);
      if (!entry) {
        if (lookups++ >= MEMPOOL_LOOKUPS_PER_PASS) continue; // the rest on the next pass
        let tx;
        try { tx = await node.getTx(txid); } catch (_) { continue; }
        if (tx.status !== 'mempool') continue; // confirmed or dropped since the list was read
        entry = { outputs: tx.outputs || [], inputs: tx.inputs || [] };
      }
      next.set(txid, entry);
    }
    mempoolCache = next;
    const view = new Map();
    for (const [txid, entry] of next) {
      for (const o of entry.outputs) {
        view.set(`${txid}:${o.index}`, { key: `${txid}:${o.index}`, txid, outIndex: o.index, addrHash: o.addrHash, addrVersion: o.addrVersion, amount: o.amount, inputs: entry.inputs });
      }
    }
    return view;
  }

  // One consistent view: the chain tip, every coin the hot wallet holds and
  // (for instant deposits) what is waiting in the mempool. The tip is read
  // before and after; if a block arrived in between, read again. The mempool is
  // listed BEFORE the coins, so a payment confirmed in between shows up in at
  // least one of the two and is never mistaken for gone.
  async function takeSnapshot() {
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = await node.info();
      if (before.network !== S().network) throw new Error(`Scruple node is on ${before.network || 'an unknown network'}, expected ${S().network}`);
      if (!before.txindex) throw new Error('Scruple node must run with --txindex');
      if (before.headerHeight > before.height + 1) throw new Error('Scruple node is still synchronizing');
      if (S().network !== 'devnet' && before.connectedPeers < 1) throw new Error('Scruple node has no peers');
      const mempoolIds = S().instantDeposits ? await node.mempool() : [];
      const coins = await node.utxos([...await ownedHashes()]);
      const after = await node.info();
      if (after.tipHash !== before.tipHash) continue;
      return { height: before.height, tipHash: before.tipHash, coins,
        mempoolIds: new Set(mempoolIds), mempool: await mempoolView(mempoolIds), instantPending: 0 };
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
  const mempoolSeenAt = new Map(); // coin key -> when this process first saw it waiting
  function scanDeposits(snapshot) {
    const addresses = new Map(sql.prepare('SELECT user_id, addr_hash, address FROM xsl_deposit_addresses').all().map(r => [r.addr_hash, r]));
    const seen = new Map();
    for (const coin of snapshot.coins.values()) {
      const owner = addresses.get(coin.addrHash);
      if (!owner) continue; // change, or the operator's own float
      if (!Number.isSafeInteger(coin.amount) || coin.amount <= 0) continue;
      // A coin of another address type sitting at a player's hash. The wallet
      // holds no key that could ever spend it, so it is not a deposit.
      if (coin.addrVersion !== 1) {
        alertOnce(`version:${coin.key}`, `A coin of ${coin.amount} grains (${coin.key}) was sent to a deposit address in a form the hot wallet cannot spend. It was not credited.`, 24 * 60 * 60 * 1000);
        continue;
      }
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
    // Payments still waiting in the mempool: shown to the player, and the small
    // ones are credited on sight by creditInstantDeposits.
    for (const m of snapshot.mempool.values()) {
      const owner = addresses.get(m.addrHash);
      if (!owner || m.addrVersion !== 1 || seen.has(m.key)) continue;
      if (!Number.isSafeInteger(m.amount) || m.amount < config.SCRUPLE_DUST_GRAINS) continue;
      if (!mempoolSeenAt.has(m.key)) mempoolSeenAt.set(m.key, now());
      seen.set(m.key, { userId: owner.user_id, amount: m.amount, confirmations: 0, txid: m.txid });
    }
    for (const key of mempoolSeenAt.keys()) if (!snapshot.mempool.has(key)) mempoolSeenAt.delete(key);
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

  // ======================= INSTANT DEPOSITS ===============================

  const instantRows = () => sql.prepare('SELECT * FROM xsl_instant_credits').all();
  const instantExposure = () => sql.prepare('SELECT COALESCE(SUM(amount - reclaimed),0) AS t FROM xsl_instant_credits').get().t;
  const instantMissing = () => sql.prepare('SELECT COUNT(*) AS n FROM xsl_instant_credits WHERE missing_since IS NOT NULL').get().n;
  // May a payment of this size be credited before it confirms? Not while
  // payments are paused, not above the per-deposit limit, not when it would
  // take the unburied total over its cap, and not while an earlier one is missing.
  // The most that may be credited early and not yet buried, and the most in
  // one deposit. Left unset they follow the hot-wallet cap, and with no cap at
  // all there is no limit: every deposit is credited on arrival.
  const instantExposureCap = () => S().instantExposureCapGrains || S().hotWalletCapGrains || Infinity;
  const instantDepositMax = () => S().instantDepositMaxGrains || instantExposureCap();
  function instantEligible(amount) {
    if (!S().instantDeposits || breaker.tripped || !depositsEnabled()) return false;
    if (amount > instantDepositMax()) return false;
    if (instantMissing() > 0) return false;
    return instantExposure() + amount <= instantExposureCap();
  }

  const parseInputs = row => { try { const list = JSON.parse(row.inputs_json || '[]'); return Array.isArray(list) ? list : []; } catch (_) { return []; } };

  // Another payment to the same player's address that spends one of the same
  // coins as an early-credited payment that has vanished: its replacement (a
  // fee bump keeps every recipient's output, under a new transaction id).
  async function findSuccessor(row, snapshot) {
    const spent = new Set(parseInputs(row));
    if (!spent.size) return null;
    const address = depositAddressRow(row.user_id);
    if (!address) return null;
    const candidates = [...snapshot.mempool.values(), ...snapshot.coins.values()]
      .filter(c => c.addrHash === address.addr_hash && c.addrVersion === 1 && c.txid !== row.txid && Number.isSafeInteger(c.amount) && c.amount > 0);
    for (const c of candidates) {
      const existing = db.getLedgerByHash(c.key, 'deposit');
      if (existing && !['pending', 'expired'].includes(existing.status)) continue; // already someone's credited deposit
      let inputs = c.inputs, rawHex = null;
      if (!inputs || !snapshot.coins.has(c.key)) {
        // Still waiting: read it again for the copy to keep. In a block: read which coins it spent.
        let tx;
        try { tx = await node.getTx(c.txid); } catch (_) { continue; }
        if (tx.status === 'not_found') continue;
        inputs = tx.inputs || []; rawHex = tx.rawHex || null;
      }
      if (inputs.some(i => spent.has(i))) return { key: c.key, txid: c.txid, amount: c.amount, inputs, rawHex, confirmed: snapshot.coins.has(c.key) };
    }
    return null;
  }

  // Move an early credit from a replaced payment to the payment that replaced
  // it. The account was credited once already and is not credited again; only
  // a difference in amount is settled.
  function supersede(row, next) {
    const owner = depositAddressRow(row.user_id);
    let shortfall = 0;
    sql.transaction(() => {
      const old = db.getLedgerByHash(row.coin_key, 'deposit');
      if (old) db.transitionLedgerStatus(old.id, ['credited', 'settled', 'settled_unseated'], 'expired');
      if (!db.getLedgerByHash(next.key, 'deposit')) {
        db.createDepositRow({ userId: row.user_id, tableId: db.ACCOUNT, amountSats: next.amount, paymentHash: next.key, bolt11: owner?.address || null, seatIndex: null });
      }
      const fresh = db.getLedgerByHash(next.key, 'deposit');
      if (!db.transitionLedgerStatus(fresh.id, ['pending', 'expired'], 'credited', { settledAt: nowSec() })) throw new Error('replacement deposit is already settled');
      const difference = next.amount - row.amount;
      if (difference > 0) db.creditAccount(row.user_id, db.ACCOUNT, 'deposit', difference);
      else if (difference < 0) {
        // The replacement pays less than was credited. Take the difference back
        // if it is still in the account; if not, the books check reports it.
        if (db.getAccountBalance(row.user_id) >= -difference) db.debitAccount(row.user_id, db.ACCOUNT, 'deposit_reversed', -difference);
        else shortfall = -difference;
      }
      sql.prepare('UPDATE xsl_instant_credits SET coin_key=?, txid=?, amount=?, tx_hex=?, inputs_json=?, missing_since=NULL WHERE coin_key=?')
        .run(next.key, next.txid, next.amount, next.rawHex, JSON.stringify(next.inputs), row.coin_key);
    })();
    console.log(`[Scruple] Deposit ${row.coin_key} was replaced by ${next.key} (same coins spent); the one credit of ${row.amount} grains now follows the replacement.`);
    if (shortfall) alert(`A Scruple deposit credited on arrival (${row.amount} grains, player ${String(row.user_id).slice(0, 12)}) was replaced by a payment of only ${next.amount} grains, and ${shortfall} grains of the credit had already left the account.`);
  }

  // An early-credited payment whose coins were spent by something else in a
  // block can never arrive. Whatever of that credit is still in the player's
  // account is taken back, now and on later passes as more of it returns from
  // a table. Once all of it is back the matter is closed. Until then the rest
  // stays marked missing and does not count toward the wallet. Nothing is ever
  // taken from a table or from another player.
  function reclaim(row) {
    return sql.transaction(() => {
      const already = row.reclaimed || 0;
      const take = Math.max(0, Math.min(db.getAccountBalance(row.user_id), row.amount - already));
      if (take > 0) db.debitAccount(row.user_id, db.ACCOUNT, 'deposit_reversed', take);
      if (already + take >= row.amount) {
        const old = db.getLedgerByHash(row.coin_key, 'deposit');
        if (old) db.transitionLedgerStatus(old.id, ['credited', 'settled', 'settled_unseated'], 'expired');
        sql.prepare('DELETE FROM xsl_instant_credits WHERE coin_key=?').run(row.coin_key);
        return { take, complete: true };
      }
      if (take > 0) sql.prepare('UPDATE xsl_instant_credits SET reclaimed=? WHERE coin_key=?').run(already + take, row.coin_key);
      return { take, complete: false };
    })();
  }
  // The payment turned up after all: give back anything that was taken.
  function restore(row) {
    if (!row.reclaimed) return;
    sql.transaction(() => {
      db.creditAccount(row.user_id, db.ACCOUNT, 'deposit', row.reclaimed);
      sql.prepare('UPDATE xsl_instant_credits SET reclaimed=0 WHERE coin_key=?').run(row.coin_key);
    })();
    alert(`A Scruple deposit that had gone missing has arrived after all (${row.coin_key}); the ${row.reclaimed} grains taken back were returned to the player.`);
    row.reclaimed = 0;
  }

  // Follow every deposit that was credited early until its coin is buried, and
  // work out how much of them is still only in the mempool (that part backs
  // players' balances without being a coin yet). Runs before the deposit scan,
  // so a replacement is tied to its original before it could look like a new
  // deposit. Must run inside `exclusive`.
  async function trackInstantCredits(snapshot) {
    const forget = row => sql.prepare('DELETE FROM xsl_instant_credits WHERE coin_key=?').run(row.coin_key);
    const found = row => { restore(row); if (row.missing_since) sql.prepare('UPDATE xsl_instant_credits SET missing_since=NULL WHERE coin_key=?').run(row.coin_key); };
    let pending = 0;
    for (const row of instantRows()) {
      const coin = snapshot.coins.get(row.coin_key);
      if (coin) { // in a block: counted with the wallet's coins from here on
        restore(row);
        if (snapshot.height - coin.height + 1 >= S().depositConfirmations) forget(row); else found(row);
        continue;
      }
      if (snapshot.mempoolIds.has(row.txid)) { pending += row.amount; found(row); continue; }
      let state;
      try { state = await node.getTx(row.txid); }
      catch (_) { pending += row.amount; continue; } // not knowing is not the same as gone
      if (state.status === 'mempool') { pending += row.amount; found(row); continue; }
      if (state.status === 'confirmed') {
        // In a block but not among our coins: either a withdrawal of ours has
        // already spent it, or the block arrived after this snapshot was taken.
        const spent = sql.prepare('SELECT 1 FROM xsl_withdrawal_txs WHERE inputs_json LIKE ?').get(`%"${row.coin_key}"%`);
        if (spent) forget(row); else { pending += row.amount; found(row); }
        continue;
      }
      // Not in the mempool and not in a block. First: was it replaced?
      let next = null;
      try { next = await findSuccessor(row, snapshot); } catch (_) { next = null; }
      if (next) {
        try { supersede(row, next); if (!next.confirmed) pending += next.amount; continue; }
        catch (error) { alertOnce(`supersede:${row.coin_key}`, `A replaced Scruple deposit could not be re-linked (${error.message}); operator review required.`); }
      }
      // Nodes drop waiting payments when they restart, so hand it back to the
      // network before concluding anything.
      let sent = null;
      if (row.tx_hex) {
        try { sent = await node.submitTx(row.tx_hex); }
        catch (_) { pending += row.amount; continue; }
      }
      if (sent?.accepted) { pending += row.amount; found(row); continue; }
      if (sent) {
        // Refused. The node gives the same answer ("already-spent") for a payment
        // that confirmed a moment ago as for one whose coins went elsewhere, so
        // ask once more where it is before calling it gone.
        let again = null;
        try { again = await node.getTx(row.txid); } catch (_) { pending += row.amount; continue; }
        if (again.status !== 'not_found') { pending += row.amount; found(row); continue; }
        // Its coins were spent by another transaction in a block: it is gone for good.
        if (/already-spent|missing/i.test(String(sent.error))) {
          const result = reclaim(row);
          if (result.complete) {
            alert(`A Scruple deposit credited on arrival never arrived (${row.amount} grains, ${row.coin_key}, player ${String(row.user_id).slice(0, 12)}): its coins were spent elsewhere. The whole credit has been taken back from the account. Nothing was lost.`);
            continue;
          }
          if (result.take > 0) alert(`Took back ${result.take} grains of a Scruple deposit that never arrived (${row.coin_key}); ${row.amount - (row.reclaimed || 0) - result.take} grains of it are no longer in the account.`);
        }
      }
      if (!row.missing_since) {
        sql.prepare('UPDATE xsl_instant_credits SET missing_since=? WHERE coin_key=?').run(nowSec(), row.coin_key);
        alert(`A Scruple deposit credited on arrival has disappeared: ${row.amount} grains, ${row.coin_key}, player ${String(row.user_id).slice(0, 12)}${sent ? ` (the network refused it: ${sent.error})` : ''}. The player was already credited. Instant deposits are off until this is resolved.`);
      }
    }
    snapshot.instantPending = pending;
  }

  // Credit small payments that have waited in the mempool long enough.
  // Must run inside `exclusive`, after trackInstantCredits.
  async function creditInstantDeposits(snapshot) {
    if (!S().instantDeposits) return;
    const addresses = new Map(sql.prepare('SELECT user_id, addr_hash, address FROM xsl_deposit_addresses').all().map(r => [r.addr_hash, r]));
    for (const m of snapshot.mempool.values()) {
      const owner = addresses.get(m.addrHash);
      if (!owner || m.addrVersion !== 1 || snapshot.coins.has(m.key)) continue;
      if (!Number.isSafeInteger(m.amount) || m.amount < config.SCRUPLE_DUST_GRAINS) continue;
      const existing = db.getLedgerByHash(m.key, 'deposit');
      if (existing && !['pending', 'expired'].includes(existing.status)) continue; // already credited
      const since = mempoolSeenAt.get(m.key);
      if (since === undefined || now() - since < S().instantDelayMs) continue;
      if (!instantEligible(m.amount)) continue;
      // Look again right now: still waiting, unchallenged, and exactly as seen.
      let fresh;
      try { fresh = await node.getTx(m.txid); } catch (_) { continue; }
      if (fresh.status !== 'mempool') continue; // the confirmed path takes over
      if (fresh.doubleSpendDetected) {
        alertOnce(`ds-deposit:${m.key}`, `A Scruple deposit of ${m.amount} grains (${m.txid}) has a competing transaction. It will be credited only once it confirms.`, 60 * 60 * 1000);
        continue;
      }
      const out = (fresh.outputs || []).find(o => o.index === m.outIndex);
      if (!out || out.addrHash !== m.addrHash || out.addrVersion !== 1 || out.amount !== m.amount || !fresh.rawHex) continue;
      // Without knowing which coins it spends, a later replacement could not be recognised.
      if (!Array.isArray(fresh.inputs) || !fresh.inputs.length) continue;
      if (!instantEligible(m.amount)) continue; // the answer may have changed while we asked
      sql.transaction(() => {
        if (!db.getLedgerByHash(m.key, 'deposit')) {
          db.createDepositRow({ userId: owner.user_id, tableId: db.ACCOUNT, amountSats: m.amount,
            paymentHash: m.key, bolt11: owner.address, seatIndex: null });
        }
        sql.prepare('INSERT OR IGNORE INTO xsl_instant_credits(coin_key,txid,user_id,amount,tx_hex,credited_at,inputs_json) VALUES(?,?,?,?,?,?,?)')
          .run(m.key, m.txid, owner.user_id, m.amount, fresh.rawHex, nowSec(), JSON.stringify(fresh.inputs || []));
      })();
      const res = creditDeposit(m.key, m.amount);
      if (res.row) observe(res.row, 'deposit_instant');
      snapshot.instantPending += m.amount;
    }
  }

  // Everything a pass needs, in order: the view, confirmed deposits, then the
  // early-credited ones. Must run inside `exclusive`.
  async function refresh() {
    const snapshot = await takeSnapshot();
    await trackInstantCredits(snapshot);
    scanDeposits(snapshot);
    await creditInstantDeposits(snapshot);
    return snapshot;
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
      if (coin.addrVersion !== 1) continue; // not spendable with the wallet's keys
      if (playerHashes.has(coin.addrHash) && db.getLedgerByHash(coin.key, 'deposit')?.status !== 'credited') continue;
      total += coin.amount;
      if (coin.mature && snapshot.height - coin.height + 1 >= S().spendConfirmations) spendable.push(coin.key);
    }
    return { spendable, total };
  }
  // What the house holds as ecash (its own notes and the uncollected ones made
  // for players). It backs what players are owed exactly as coins do. Throws
  // until the ecash wallet has been read, so nothing is judged on a guess.
  const ecashGrains = () => (ecash ? ecash.walletGrains() : 0);
  const inputKeysOf = id => { try { return JSON.parse(withdrawalTx(id)?.inputs_json || '[]'); } catch (_) { return []; } };

  // ======================= ACCOUNT <-> TABLE ==============================

  const { buyInFromAccount, returnStackToAccount, topUpFromAccount, settlePendingTopUps } = createTableTransfers({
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
    // Money credited from a payment that has not confirmed yet can be played
    // with at once, but it leaves the site only after the payment is buried.
    if (sql.prepare('SELECT 1 FROM xsl_instant_credits WHERE user_id=?').get(userId)) {
      throw new Error(`Your latest deposit is still confirming. You can withdraw once it has ${S().depositConfirmations} confirmations (about ${S().depositConfirmations * 5} minutes).`);
    }

    let parsed;
    try { parsed = await teller.parse(address.trim()); }
    catch (error) {
      if (error.code === 'BAD_ADDRESS') throw new Error(`That is not a valid Scruple ${S().network} address`);
      throw new Error('The address could not be checked right now. Your balance is unchanged; please try again.');
    }
    if (parsed.version !== 1 && parsed.version !== 2) throw new Error('Unsupported Scruple address type');
    // The short "xsl1:<hex>" form has no checksum and no network in it: one
    // mistyped character would pay an address nobody holds, for good.
    if (parsed.legacy) throw new Error('Use the full address from your Scruple wallet (the long one with a checksum), not the short xsl1: form.');
    let owned;
    // Read in turn with signing, which can add a change address meanwhile.
    try { owned = await exclusive(() => ownedHashes()); }
    catch (_) { throw new Error('The wallet is unavailable right now. Your balance is unchanged; please try again.'); }
    if (owned.has(parsed.addrHash) || sql.prepare('SELECT 1 FROM xsl_deposit_addresses WHERE addr_hash=?').get(parsed.addrHash)) {
      throw new Error('That is one of this site\'s own deposit addresses. Withdraw to your own wallet.');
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
    try { await exclusive(async () => { const snapshot = await refresh(); await advanceWithdrawal(row.id, snapshot, signingAllowed(snapshot)); }); }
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

  // Nothing new is signed unless, on this very view of the chain, CONFIRMED
  // coins cover what is owed and the books balance. Deposits credited early
  // that are still unconfirmed are owed to players but are not coins yet, so
  // they hold withdrawals back until they confirm, unless the operator's float
  // already covers them. Nobody is ever paid out against money that has not
  // arrived. (The breaker needs a second look before it trips; signing does
  // not get the benefit of that doubt.)
  function signingAllowed(snapshot) {
    if (breaker.tripped) return false;
    const solvency = solvencyReport(snapshot);
    try { if (walletView(snapshot).total + ecashGrains() < solvency.owed) return false; }
    catch (_) { return false; }
    try { const books = booksReport(); return Math.max(books.differenceSats, books.unbackedAccountSats, 0) === 0; }
    catch (_) { return false; }
  }

  // Move one withdrawal as far as it can go right now. Must run inside `exclusive`.
  async function advanceWithdrawal(id, snapshot, maySign = false) {
    let row = db.getLedgerById(id);
    if (!row || row.direction !== 'withdrawal') return;
    if (row.status === 'failed') { doRefund(row); notify(id); return; }

    if (row.status === 'reserved') {
      const tx = withdrawalTx(id);
      if (!tx) { alertOnce(`orphan:${id}`, `Scruple withdrawal ${id} has no payment details; operator review required.`); return; }
      if (breaker.tripped || !maySign) return; // nothing new is signed while payments are paused or in doubt
      let prepared;
      try {
        // The player's fee pays the miner. A payment that needs more than that
        // (many small coins) may use the wallet's surplus, never players' money.
        const feeCeiling = tx.fee_charge_grains + Math.max(0, projectedSurplus(snapshot));
        prepared = await teller.prepare({ reference: signingReference(row), to: tx.address, amount: tx.net_grains,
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
    // The node answers "already-spent" both for a payment that confirmed a
    // moment ago and for one whose coins went elsewhere. Only the second needs
    // a person, so look once more before raising the alarm.
    try { if ((await node.getTx(tx.txid)).status !== 'not_found') return; } catch (_) { return; }
    alertOnce(`refused:${id}`, `Scruple withdrawal ${id} (${tx.txid}) was refused by the node: ${sent.error}. It stays in flight; operator review required.`);
  }

  async function advanceWithdrawals(snapshot) {
    const maySign = signingAllowed(snapshot);
    for (const listed of pendingWithdrawalRows()) {
      if (ecash && ecash.owns(listed.id)) continue; // paid as an ecash note, by the ecash service
      try { await advanceWithdrawal(listed.id, snapshot, maySign); }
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
    // Confirmed coins, plus deposits credited early that are still waiting in
    // the mempool (a missing one is not counted, which is the point).
    const wallet = walletView(snapshot).total + (snapshot.instantPending || 0) + ecashGrains();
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

  //   owed  ==  deposits credited − withdrawals paid − rake taken
  // needs no node at all. Grains owed that no deposit explains pause payments.
  let unbackedStreak = 0;
  function booksReport() {
    const received = db.sumDepositsReceived();
    const paidOut = db.sumSucceededWithdrawals();
    // The site's own income: rake and usernames. Nothing from payments.
    const revenue = db.sumIdentifierRevenue() + db.sumRake();
    // Mint fees players paid on cancelled ecash withdrawals. The grains went to
    // the mint, not to the site: they are no longer owed, and they are not income.
    const mintFees = db.sumEcashCancelFees?.() || 0;
    const expectedOwed = received - paidOut - revenue - mintFees;
    const owed = totalOwed();
    const accounts = db.accountHistoryMismatches();
    const unbackedAccountSats = accounts.reduce((sum, a) => sum + Math.max(0, a.diffSats), 0);
    return { received, paidOut, revenue, mintFees, expectedOwed, owed, differenceSats: owed - expectedOwed, unbackedAccountSats,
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
      let snapshot = await refresh();
      await advanceWithdrawals(snapshot);
      // Signing may have added a change address, and time has passed: judge
      // solvency on a fresh snapshot taken after all ledger changes.
      snapshot = await refresh();
      const solvency = solvencyCheck(snapshot);
      const books = booksCheck();
      if (S().hotWalletCapGrains && solvency.owed > S().hotWalletCapGrains) {
        alertOnce('cap', `Scruple exposure ${solvency.owed} grains is above the hot-wallet cap ${S().hotWalletCapGrains}. New deposits are paused.`, 60 * 60 * 1000);
      }
      lastStatus = { ok: solvency.ok && books.ok && !breaker.tripped,
        reason: breaker.reason || (solvency.ok ? null : solvency.reason) || (books.ok ? null : books.reason) || null,
        height: snapshot.height, walletGrains: solvency.wallet, owedGrains: solvency.owed, surplusGrains: solvency.surplus,
        instantPendingGrains: snapshot.instantPending, instantExposureGrains: instantExposure(), instantMissing: instantMissing(),
        rakeGrains: db.sumRake(), checkedAt: now(),
        ...(ecash ? { ecashGrains: ecashGrains() } : {}) };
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
      incoming.push({ txid: d.txid, amountGrains: d.amount, confirmations: d.confirmations, required: S().depositConfirmations,
        // Waiting in the mempool and small enough to be credited in a moment.
        instant: d.confirmations === 0 && instantEligible(d.amount) });
    }
    return { incoming };
  }

  return {
    rail: 'scruple',
    buyInFromAccount, returnStackToAccount, topUpFromAccount, settlePendingTopUps,
    getDepositAddress, depositAddressFor: userId => { const row = depositAddressRow(userId); return row ? row.address : null; },
    requestWithdrawal,
    maintain, status: () => ({ ...lastStatus }),
    playerActivity,
    solvencyReport, booksCheck, booksReport,
    outstandingWithdrawals, outstandingFeeBudgets: () => 0,
    totalOwed,
    metrics: () => db.paymentMetrics(),
    withdrawalsEnabled, depositsEnabled,
    instantExposure,
    tripBreaker, resetBreaker, breakerState,
  };
}

module.exports = { createScruplePayments };
