'use strict';

// The grains ledger is chosen when the database loads, so the switch is set
// before anything is required. Each test file runs in its own process.
Object.assign(process.env, {
  SATOSHISTACKS_DB_PATH: ':memory:',
  SCRUPLE_ENABLED: 'true',
  REALMONEY_ENABLED: 'false',
  SCRUPLE_NETWORK: 'devnet',
  SCRUPLE_COOKIE_FILE: '/nonexistent/.cookie',
  SCRUPLE_WALLET_PATH: '/nonexistent/wallet.json',
  SCRUPLE_TELLER_PATH: '/nonexistent/scruple-teller',
  SCRUPLE_HOT_WALLET_CAP_GRAINS: '10000000',
  SCRUPLE_MAX_WITHDRAWAL_GRAINS: '10000000',
  CORS_ORIGIN: 'http://localhost:3001',
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'test-admin-token',
});

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const db = require('../database');
const baseConfig = require('../config');
const PokerGame = require('../poker-game');
const { createScruplePayments } = require('./scruple-payments');

const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const fail = (code, message = code) => Object.assign(new Error(message), { code });
const PLAYER_WALLET = 'dxsl1pplayerwallet0001';
let requestCounter = 0;
const rid = () => `request-${String(++requestCounter).padStart(6, '0')}`;

beforeEach(() => {
  db.db.exec(`DELETE FROM xsl_withdrawal_txs; DELETE FROM xsl_deposit_addresses; DELETE FROM xsl_payment_events;
    DELETE FROM xsl_ledger_entries; DELETE FROM xsl_wallet_credits; DELETE FROM xsl_account_transfers; DELETE FROM hand_snapshots;`);
});

// A pretend Scruple chain plus a pretend hot wallet. Coins are keyed like the
// real service keys them: "<txid>:<output index>".
function world() {
  const w = {
    height: 100, fork: 0, network: 'devnet', txindex: true, peers: 1, syncing: false, nodeDown: false,
    coins: new Map(), mempool: new Map(), confirmed: new Map(), txs: new Map(),
    keys: [], locked: new Set(), refs: new Map(),
    prepares: [], submits: [],
    failPrepare: null, crashAfterSign: false, submitMode: null, seq: 1,
  };
  w.fund = (addrHash, amount, { confirmations = 1, mature = true } = {}) => {
    const txid = sha(`funding-${w.seq++}`);
    const key = `${txid}:0`;
    const height = w.height - confirmations + 1;
    w.coins.set(key, { key, txid, outIndex: 0, height, txIndex: 1, addrHash, amount, mature, coinbase: false });
    w.confirmed.set(txid, height);
    return key;
  };
  w.mine = (blocks = 1) => {
    for (let i = 0; i < blocks; i++) {
      w.height++;
      for (const tx of w.mempool.values()) {
        for (const key of tx.inputs) { w.coins.delete(key); w.locked.delete(key); }
        tx.outputs.forEach((o, index) => w.coins.set(`${tx.txid}:${index}`,
          { key: `${tx.txid}:${index}`, txid: tx.txid, outIndex: index, height: w.height, txIndex: 1, addrHash: o.addrHash, amount: o.amount, mature: true, coinbase: false }));
        w.confirmed.set(tx.txid, w.height);
      }
      w.mempool.clear();
    }
  };
  w.newKey = (change = false) => {
    const address = `dxsl1p${change ? 'change' : 'receive'}${String(w.keys.length).padStart(4, '0')}`;
    const key = { index: w.keys.length, change, addrHash: sha(address), address };
    w.keys.push(key);
    return key;
  };
  w.walletTotal = () => {
    const owned = new Set(w.keys.map(k => k.addrHash));
    return [...w.coins.values()].filter(c => owned.has(c.addrHash)).reduce((sum, c) => sum + c.amount, 0);
  };
  w.node = {
    async info() {
      if (w.nodeDown) throw new Error('connect ECONNREFUSED');
      return { network: w.network, height: w.height, headerHeight: w.height + (w.syncing ? 5 : 0),
        tipHash: `tip-${w.height}-${w.fork}`, txindex: w.txindex, connectedPeers: w.peers };
    },
    async utxos(hashes) {
      const wanted = new Set(hashes);
      return new Map([...w.coins].filter(([, c]) => wanted.has(c.addrHash)).map(([k, c]) => [k, { ...c }]));
    },
    async getTx(txid) {
      if (w.nodeDown) throw new Error('connect ECONNREFUSED');
      if (w.confirmed.has(txid)) {
        const height = w.confirmed.get(txid);
        return { status: 'confirmed', confirmations: w.height - height + 1, blockHeight: height, fee: null, doubleSpendDetected: false };
      }
      if (w.mempool.has(txid)) return { status: 'mempool', confirmations: 0, blockHeight: null, fee: null, doubleSpendDetected: false };
      return { status: 'not_found' };
    },
    async submitTx(hex) {
      w.submits.push(hex);
      if (w.submitMode === 'transport') throw new Error('socket hang up');
      if (w.submitMode) return { accepted: false, error: w.submitMode };
      const tx = w.txs.get(hex);
      w.mempool.set(tx.txid, tx);
      return { accepted: true, txid: tx.txid };
    },
  };
  w.teller = {
    async address() { return { ...w.newKey(false) }; },
    async addresses() { return w.keys.map(k => ({ ...k })); },
    async parse(address) {
      if (!/^dxsl1[a-z0-9]{8,}$/.test(address)) throw fail('BAD_ADDRESS', 'not a devnet address');
      return { version: 1, addrHash: sha(address), address, legacy: false };
    },
    async prepare(req) {
      w.prepares.push(req);
      if (w.failPrepare) { const error = w.failPrepare(req); if (error) throw error; }
      let tx = w.refs.get(req.reference);
      let reused = !!tx;
      if (!tx) {
        const owned = new Set(w.keys.map(k => k.addrHash));
        const allowed = new Set(req.allowed);
        const candidates = [...w.coins.values()]
          .filter(c => owned.has(c.addrHash) && c.mature && allowed.has(c.key) && !w.locked.has(c.key))
          .sort((a, b) => b.amount - a.amount);
        const feeFor = inputs => 75 + 265 * inputs;
        const picked = [];
        let total = 0;
        for (const coin of candidates) {
          picked.push(coin); total += coin.amount;
          if (total >= req.amount + feeFor(picked.length)) break;
        }
        if (!picked.length || total < req.amount + feeFor(picked.length)) throw fail('INSUFFICIENT_FUNDS', 'insufficient funds');
        let fee = feeFor(picked.length);
        let change = total - req.amount - fee;
        if (change < 5000) { fee += change; change = 0; if (fee > req.feeCeiling) throw fail('DUST_CHANGE'); }
        else if (fee > req.feeCeiling) throw fail('FEE_TOO_HIGH');
        const txid = sha(`payment-${w.seq++}`);
        const outputs = [{ addrHash: sha(req.to), amount: req.amount }];
        if (change) outputs.push({ addrHash: w.newKey(true).addrHash, amount: change });
        tx = { txid, hex: `aa${txid}`, fee, amount: req.amount, inputs: picked.map(c => c.key), outputs };
        picked.forEach(c => w.locked.add(c.key));
        w.refs.set(req.reference, tx);
        w.txs.set(tx.hex, tx);
      }
      // The helper signed and saved, but its reply never arrived.
      if (w.crashAfterSign) { w.crashAfterSign = false; throw fail('UNKNOWN', 'scruple-teller prepare gave no usable reply'); }
      return { reused, txid: tx.txid, txHex: tx.hex, fee: tx.fee, sendAmount: tx.amount, walletStatus: 'pending', inputKeys: tx.inputs };
    },
  };
  return w;
}

function setup({ scruple = {}, cfg = {}, stacks = [] } = {}) {
  const w = world();
  const config = { ...baseConfig, WITHDRAWALS_ENABLED: true, DEPOSITS_ENABLED: true, ...cfg,
    SCRUPLE: { ...baseConfig.SCRUPLE, ...scruple } };
  const game = new PokerGame('scruple1000', { smallBlind: 500, bigBlind: 1000, minBuyin: 20000, maxBuyin: 100000, realMoney: true });
  game.saveSnapshot = () => {}; game.saveHandToDatabase = () => {};
  game.startActionTimer = () => {}; game.deductTimeBank = () => {};
  stacks.forEach((s, i) => game.addPlayer('seated' + i, 'S' + i, { initialStack: s, preferredSeat: i }));
  if (game.handStartTimeout) { clearTimeout(game.handStartTimeout); game.handStartTimeout = null; }
  const alerts = [], deposits = [], refunds = [], updates = [];
  let clock = Date.now();
  const payments = createScruplePayments({
    node: w.node, teller: w.teller, db, config,
    getGame: id => (id === 'scruple1000' ? game : null),
    liveStacksTotal: () => game.players.reduce((sum, p) => sum + (p ? p.stack + (p.currentBet || 0) : 0), 0) + (game.pot || 0),
    onDeposit: row => deposits.push(row),
    onRefund: row => refunds.push(row),
    onWithdrawalUpdate: (userId, status) => updates.push({ userId, ...status }),
    alert: m => alerts.push(m),
    now: () => clock,
  });
  return { w, config, game, payments, alerts, deposits, refunds, updates, tick: ms => { clock += ms; } };
}

// Gives `userId` a credited balance through the real deposit path.
async function deposit(ctx, userId, amount) {
  const { address } = await ctx.payments.getDepositAddress({ userId });
  const key = ctx.w.fund(sha(address), amount, { confirmations: ctx.config.SCRUPLE.depositConfirmations });
  await ctx.payments.maintain();
  return key;
}
const withdrawalRow = requestId => db.getLedgerByHash(requestId, 'withdrawal');
const txRow = requestId => db.db.prepare('SELECT * FROM xsl_withdrawal_txs WHERE ledger_id=?').get(withdrawalRow(requestId).id);

// ============================== setup ====================================

test('the Scruple table is 500/1000 with a 20,000 to 100,000 grain sit-down, and is the real-money table', () => {
  const t = baseConfig.TABLE_CONFIGS.scruple1000;
  assert.deepEqual([t.smallBlind, t.bigBlind, t.minBuyin, t.maxBuyin, t.currency, t.route],
    [500, 1000, 20000, 100000, 'grains', '/scruple']);
  assert.equal(baseConfig.MONEY_CURRENCY, 'grains');
  assert.equal(baseConfig.isRealMoney('scruple1000'), true);
  assert.equal(baseConfig.isRealMoney('station100'), false, 'the bitcoin table is play money on a Scruple site');
  assert.equal(baseConfig.DEFAULT_TABLE, 'scruple1000');
  assert.equal(db.MONEY_PREFIX, 'xsl_');
});

// ============================== deposits ==================================

test('each player gets one permanent deposit address', async () => {
  const ctx = setup();
  const [a1, a2] = await Promise.all([ctx.payments.getDepositAddress({ userId: 'alice' }), ctx.payments.getDepositAddress({ userId: 'alice' })]);
  const again = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const bob = await ctx.payments.getDepositAddress({ userId: 'bob' });
  assert.equal(a1.address, a2.address);
  assert.equal(a1.address, again.address);
  assert.notEqual(a1.address, bob.address);
  assert.equal(ctx.w.keys.length, 2, 'no address is derived twice for one player');
  assert.equal(a1.confirmations, 2);
  assert.equal(ctx.payments.depositAddressFor('alice'), a1.address);
  assert.equal(ctx.payments.depositAddressFor('nobody'), null);
  await assert.rejects(() => ctx.payments.getDepositAddress({ userId: '' }), /Sign in/);
});

test('a deposit is credited once, only after it is buried deep enough', async () => {
  const ctx = setup();
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const key = ctx.w.fund(sha(address), 50000, { confirmations: 1 });

  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0, 'one confirmation is not enough');
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'pending');
  assert.deepEqual(ctx.payments.playerActivity('alice').incoming.map(i => [i.amountGrains, i.confirmations, i.required]), [[50000, 1, 2]]);
  assert.equal(ctx.deposits.length, 0);

  ctx.w.mine();
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 50000);
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'credited');
  assert.deepEqual(ctx.payments.playerActivity('alice').incoming, []);
  assert.equal(ctx.deposits.length, 1);

  ctx.w.mine(3);
  await ctx.payments.maintain();
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 50000, 'seeing the same coin again never credits again');
  assert.equal(ctx.deposits.length, 1);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM xsl_ledger_entries WHERE direction='deposit'").get().n, 1);
});

test('two coins to the same address are two separate deposits', async () => {
  const ctx = setup();
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.fund(sha(address), 30000, { confirmations: 2 });
  ctx.w.fund(sha(address), 45000, { confirmations: 2 });
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 75000);
  assert.equal(ctx.deposits.length, 2);
});

test('a deposit that a chain reorganization removes is never credited, and is credited if it returns', async () => {
  const ctx = setup();
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const key = ctx.w.fund(sha(address), 50000, { confirmations: 1 });
  await ctx.payments.maintain();
  const coin = ctx.w.coins.get(key);

  ctx.w.coins.delete(key); ctx.w.fork++;
  await ctx.payments.maintain();
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'expired');
  assert.equal(db.getAccountBalance('alice'), 0);
  assert.ok(ctx.alerts.some(m => /left the chain/.test(m)));

  // It is mined again, in a later block.
  ctx.w.coins.set(key, { ...coin, height: ctx.w.height });
  await ctx.payments.maintain();
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'pending');
  assert.equal(db.getAccountBalance('alice'), 0);
  ctx.w.mine();
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 50000);
  assert.equal(ctx.deposits.length, 1);
});

test('nothing is credited while the node is on the wrong network, unindexed, syncing or alone', async () => {
  for (const [breakIt, pattern] of [
    [w => { w.network = 'mainnet'; }, /expected devnet/],
    [w => { w.txindex = false; }, /--txindex/],
    [w => { w.syncing = true; }, /synchronizing/],
    [w => { w.nodeDown = true; }, /ECONNREFUSED/],
  ]) {
    const ctx = setup();
    const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
    ctx.w.fund(sha(address), 50000, { confirmations: 5 });
    breakIt(ctx.w);
    await assert.rejects(() => ctx.payments.maintain(), pattern);
    assert.equal(db.getAccountBalance('alice'), 0);
    db.db.exec('DELETE FROM xsl_deposit_addresses');
  }
  // A mainnet node with no peers may be on a stale chain.
  const ctx = setup({ scruple: { network: 'mainnet' } });
  ctx.w.network = 'mainnet'; ctx.w.peers = 0;
  await assert.rejects(() => ctx.payments.maintain(), /no peers/);
});

test('new deposits pause at the cap, but a coin that arrives anyway is still credited', async () => {
  const ctx = setup({ scruple: { hotWalletCapGrains: 60000 } });
  assert.equal(ctx.payments.depositsEnabled(), true);
  const key = await deposit(ctx, 'alice', 60000);
  assert.equal(ctx.payments.depositsEnabled(), false);
  await assert.rejects(() => ctx.payments.getDepositAddress({ userId: 'carol' }), /paused/);
  // Alice already has an address; it keeps working.
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.fund(sha(address), 20000, { confirmations: 2 });
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 80000);
  assert.ok(key);
});

// ============================== table ====================================

test('buy-in and stack return move grains between the account and the Scruple table', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'scruple1000', amountSats: 19999 }), /buy-in limits/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'scruple1000', amountSats: 100001 }), /buy-in limits/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'station100', amountSats: 5000 }), /Not a real-money table/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'bob', tableId: 'scruple1000', amountSats: 20000 }), /Deposit Scruple first/);

  const seat = ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'scruple1000', amountSats: 60000 });
  assert.equal(ctx.game.players[seat].stack, 60000);
  assert.equal(db.getAccountBalance('alice'), 40000);
  assert.equal(ctx.payments.totalOwed(), 100000, 'grains at the table are still owed');
  // A repeated request (lost reply) never charges twice.
  assert.equal(ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'scruple1000', amountSats: 40000 }), seat);
  assert.equal(db.getAccountBalance('alice'), 40000);

  assert.deepEqual(ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'scruple1000' }), { amountSats: 60000 });
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.equal(ctx.game.players[seat], null);
  const status = await ctx.payments.maintain();
  assert.equal(status.ok, true);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n, 0, 'the bitcoin ledger is never touched');
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM wallet_credits').get().n, 0);
});

// ============================== withdrawals ===============================

test('a withdrawal is debited at once, signed once, sent, and final after two confirmations', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const requestId = rid();
  const reserved = [];
  const result = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId, onReserved: s => reserved.push(s) });

  assert.equal(result.status, 'in_flight');
  assert.equal(result.netGrains, 39000, 'the flat 1,000 grain fee comes out of the amount');
  assert.match(result.txid, /^[0-9a-f]{64}$/);
  assert.equal(reserved.length, 1);
  assert.equal(db.getAccountBalance('alice'), 60000);
  assert.equal(ctx.w.prepares.length, 1);
  assert.deepEqual([ctx.w.prepares[0].reference, ctx.w.prepares[0].amount, ctx.w.prepares[0].maxFee], [`w${withdrawalRow(requestId).id}`, 39000, 1000]);
  assert.equal(ctx.w.submits.length, 1);
  assert.equal(ctx.w.mempool.size, 1);
  assert.equal(txRow(requestId).tx_hex, ctx.w.submits[0], 'the signed transaction is stored');

  await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'in_flight');
  assert.equal(ctx.w.submits.length, 1, 'a transaction waiting in the mempool is not sent again');

  ctx.w.mine();
  let status = await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'in_flight', 'one confirmation is not final');
  assert.equal(status.ok, true, 'a paid-but-not-final withdrawal is not counted as still owed');

  ctx.w.mine();
  status = await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'succeeded');
  assert.equal(txRow(requestId).confirmed_height, 101);
  assert.equal(status.ok, true);
  assert.equal(status.owedGrains, 60000);
  assert.equal(status.walletGrains, 100000 - 39000 - 340);
  assert.equal(status.surplusGrains, 660, 'the fee collected covers the miner fee and the rest stays in the wallet');
  assert.ok(ctx.updates.some(u => u.userId === 'alice' && u.status === 'succeeded'));
  const paid = [...ctx.w.coins.values()].find(c => c.addrHash === sha(PLAYER_WALLET));
  assert.equal(paid.amount, 39000);
  assert.equal(ctx.payments.booksReport().differenceSats, 0);
});

test('the same request id never withdraws twice', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const requestId = rid();
  const first = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 30000, requestId });
  const second = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 30000, requestId });
  assert.equal(second.txid, first.txid);
  assert.equal(db.getAccountBalance('alice'), 70000);
  assert.equal(ctx.w.prepares.length, 1);
  assert.equal(ctx.w.submits.length, 1);
  await assert.rejects(() => ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 31000, requestId }), /already submitted/);
  await assert.rejects(() => ctx.payments.requestWithdrawal({ userId: 'mallory', address: PLAYER_WALLET, amount: 30000, requestId }), /already submitted/);
});

test('withdrawal requests are validated before any money moves', async () => {
  const ctx = setup({ scruple: { maxWithdrawalGrains: 90000 } });
  await deposit(ctx, 'alice', 100000);
  const base = { userId: 'alice', address: PLAYER_WALLET, amount: 30000 };
  const { address: own } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const { address: bobs } = await ctx.payments.getDepositAddress({ userId: 'bob' });
  for (const [request, pattern] of [
    [{ ...base, requestId: 'short' }, /Invalid withdrawal request/],
    [{ ...base, requestId: undefined }, /Invalid withdrawal request/],
    [{ ...base, requestId: rid(), address: '' }, /Enter a Scruple address/],
    [{ ...base, requestId: rid(), address: 'bc1qnotscruple' }, /not a valid Scruple devnet address/],
    [{ ...base, requestId: rid(), amount: 9999 }, /Minimum withdrawal is 10000/],
    [{ ...base, requestId: rid(), amount: 90001 }, /Maximum withdrawal is 90000/],
    [{ ...base, requestId: rid(), amount: 100001 }, /Maximum withdrawal|exceeds available/],
    [{ ...base, requestId: rid(), amount: 30000.5 }, /whole number/],
    [{ ...base, requestId: rid(), amount: -5 }, /whole number/],
    [{ ...base, requestId: rid(), amount: '30000abc' }, /whole number/],
    [{ ...base, requestId: rid(), address: own }, /SatoshiStacks deposit address/],
    [{ ...base, requestId: rid(), address: bobs }, /SatoshiStacks deposit address/],
    [{ ...base, requestId: rid(), userId: 'pauper' }, /exceeds available/],
  ]) await assert.rejects(() => ctx.payments.requestWithdrawal(request), pattern);
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.equal(ctx.w.prepares.length, 0);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM xsl_ledger_entries WHERE direction='withdrawal'").get().n, 0);
});

test('a withdrawal can only spend credited, well-confirmed coins', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const { address } = await ctx.payments.getDepositAddress({ userId: 'bob' });
  const uncredited = ctx.w.fund(sha(address), 500000, { confirmations: 1 });
  const float = ctx.w.newKey(false);
  const shallow = ctx.w.fund(float.addrHash, 700000, { confirmations: 1 });
  ctx.tick(6 * 60 * 1000); // the operator's new address is picked up on the periodic re-read
  await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId: rid() });
  const allowed = ctx.w.prepares[0].allowed;
  assert.equal(allowed.length, 1);
  assert.ok(!allowed.includes(uncredited), "another player's uncredited deposit must never pay a withdrawal");
  assert.ok(!allowed.includes(shallow), 'a coin with one confirmation is not spent yet');
  assert.equal(db.getAccountBalance('bob'), 0);
});

test('a lost reply from the signing helper never produces a second payment', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const requestId = rid();
  ctx.w.crashAfterSign = true;
  const result = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId });
  assert.equal(result.status, 'in_flight', 'the player sees a pending payment');
  assert.equal(withdrawalRow(requestId).status, 'reserved');
  assert.equal(db.getAccountBalance('alice'), 60000, 'an unknown outcome is never refunded');
  assert.equal(ctx.w.submits.length, 0);

  await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'in_flight');
  assert.equal(ctx.w.refs.size, 1, 'the helper signed exactly one transaction');
  assert.equal(ctx.w.prepares[1].reference, ctx.w.prepares[0].reference);
  assert.equal(ctx.w.submits.length, 1);
  ctx.w.mine(2);
  await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'succeeded');
  assert.equal(db.getAccountBalance('alice'), 60000);
  assert.equal(ctx.refunds.length, 0);
});

test('a broadcast that fails or is refused is retried with the same transaction and never refunded', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const requestId = rid();
  ctx.w.submitMode = 'transport';
  await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId });
  assert.equal(withdrawalRow(requestId).status, 'in_flight');
  const signed = txRow(requestId).tx_hex;

  ctx.w.submitMode = 'invalid transaction: fee too low';
  await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'in_flight');
  assert.match(txRow(requestId).last_error, /fee too low/);
  assert.ok(ctx.alerts.some(m => /refused by the node/.test(m)));
  assert.equal(db.getAccountBalance('alice'), 60000);

  ctx.w.submitMode = null;
  await ctx.payments.maintain();
  assert.equal(ctx.w.mempool.size, 1);
  assert.ok(ctx.w.submits.length >= 3);
  assert.ok(ctx.w.submits.every(hex => hex === signed), 'only ever the one signed transaction');
  assert.equal(ctx.w.prepares.length, 1, 'nothing is signed again');

  // The network forgets it: it is sent again.
  ctx.w.mempool.clear();
  const before = ctx.w.submits.length;
  await ctx.payments.maintain();
  assert.equal(ctx.w.submits.length, before + 1);
  ctx.w.mine(2);
  await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'succeeded');
  assert.equal(ctx.refunds.length, 0);
});

test('a refusal before signing that can never succeed refunds the player exactly once', async () => {
  for (const code of ['BAD_ADDRESS', 'BELOW_DUST']) {
    const ctx = setup();
    await deposit(ctx, 'alice', 100000);
    const requestId = rid();
    ctx.w.failPrepare = () => fail(code);
    const result = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId });
    assert.equal(result.status, 'failed');
    assert.equal(withdrawalRow(requestId).status, 'refunded');
    assert.equal(db.getAccountBalance('alice'), 100000);
    assert.equal(ctx.refunds.length, 1);
    ctx.w.failPrepare = null;
    await ctx.payments.maintain();
    await ctx.payments.maintain();
    assert.equal(db.getAccountBalance('alice'), 100000, 'never refunded twice');
    assert.equal(ctx.w.submits.length, 0);
    assert.equal(ctx.payments.booksReport().differenceSats, 0);
    db.db.exec('DELETE FROM xsl_withdrawal_txs; DELETE FROM xsl_deposit_addresses; DELETE FROM xsl_payment_events; DELETE FROM xsl_ledger_entries; DELETE FROM xsl_wallet_credits; DELETE FROM xsl_account_transfers;');
  }
});

test('a withdrawal the wallet cannot pay yet waits in line and goes out later', async () => {
  for (const code of ['INSUFFICIENT_FUNDS', 'DUST_CHANGE', 'FEE_TOO_HIGH', 'RPC', 'WALLET_LOCKED', 'UNKNOWN']) {
    const ctx = setup();
    await deposit(ctx, 'alice', 100000);
    const requestId = rid();
    ctx.w.failPrepare = () => fail(code);
    const result = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId });
    assert.equal(result.status, 'in_flight');
    assert.equal(withdrawalRow(requestId).status, 'reserved', code);
    assert.equal(db.getAccountBalance('alice'), 60000);
    assert.equal(ctx.refunds.length, 0);
    assert.ok(ctx.alerts.length >= 1, 'the operator is told');
    const status = await ctx.payments.maintain();
    assert.equal(status.ok, true, 'a queued withdrawal is still fully backed');
    ctx.w.failPrepare = null;
    await ctx.payments.maintain();
    ctx.w.mine(2);
    await ctx.payments.maintain();
    assert.equal(withdrawalRow(requestId).status, 'succeeded', code);
    db.db.exec('DELETE FROM xsl_withdrawal_txs; DELETE FROM xsl_deposit_addresses; DELETE FROM xsl_payment_events; DELETE FROM xsl_ledger_entries; DELETE FROM xsl_wallet_credits; DELETE FROM xsl_account_transfers;');
  }
});

test('a withdrawal may use the wallet surplus for fees, never players\' money', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId: rid() });
  assert.equal(ctx.w.prepares[0].feeCeiling, 1000, 'with no surplus the limit is the fee the player paid');

  const float = ctx.w.newKey(false);
  ctx.w.fund(float.addrHash, 7000, { confirmations: 3 });
  ctx.tick(6 * 60 * 1000);
  ctx.w.mine(2);
  await ctx.payments.maintain();
  await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 20000, requestId: rid() });
  // Surplus now: the 7,000 float plus the 660 left over from the first fee.
  assert.equal(ctx.w.prepares.at(-1).feeCeiling, 1000 + 7000 + 660);
});

test('a full-balance withdrawal leaves nothing owed and nothing lost', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 50000);
  const requestId = rid();
  await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 50000, requestId });
  ctx.w.mine(2);
  const status = await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'succeeded');
  assert.equal(db.getAccountBalance('alice'), 0);
  assert.equal(status.ok, true);
  assert.equal(status.owedGrains, 0);
  assert.ok(status.surplusGrains >= 0);
});

test('withdrawals stop when the switch is off', async () => {
  const ctx = setup({ cfg: { WITHDRAWALS_ENABLED: false } });
  await deposit(ctx, 'alice', 100000);
  await assert.rejects(() => ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId: rid() }), /paused/);
  assert.equal(db.getAccountBalance('alice'), 100000);
});

// ============================== safety checks =============================

test('a wallet that holds less than players are owed pauses payments after a second look', async () => {
  const ctx = setup();
  const key = await deposit(ctx, 'alice', 100000);
  ctx.w.coins.delete(key); // the coin is gone and nobody was paid
  ctx.w.fork++;
  let status = await ctx.payments.maintain();
  assert.equal(status.ok, false);
  assert.equal(ctx.payments.breakerState().tripped, false, 'one reading alone does not pause the site');
  status = await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, true);
  assert.match(ctx.payments.breakerState().reason, /Solvency violation/);
  assert.equal(ctx.payments.withdrawalsEnabled(), false);
  assert.equal(ctx.payments.depositsEnabled(), false);
  await assert.rejects(() => ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId: rid() }), /paused/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'scruple1000', amountSats: 20000 }), /paused/);
  assert.equal(db.getAccountBalance('alice'), 100000, 'balances stay recorded');
});

test('a player can always take their stack off the table, even while payments are paused', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'scruple1000', amountSats: 50000 });
  ctx.payments.tripBreaker('test');
  assert.deepEqual(ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'scruple1000' }), { amountSats: 50000 });
  assert.equal(db.getAccountBalance('alice'), 100000);
});

test('a queued withdrawal is not signed while payments are paused', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const requestId = rid();
  ctx.w.failPrepare = () => fail('RPC');
  await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 40000, requestId });
  ctx.w.failPrepare = null;
  ctx.payments.tripBreaker('test');
  const calls = ctx.w.prepares.length;
  await ctx.payments.maintain();
  assert.equal(ctx.w.prepares.length, calls);
  assert.equal(withdrawalRow(requestId).status, 'reserved');
  ctx.payments.resetBreaker();
  await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'in_flight');
});

test('grains that no deposit explains pause payments', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const float = ctx.w.newKey(false);
  ctx.w.fund(float.addrHash, 900000, { confirmations: 3 }); // even with a wallet that could cover it
  ctx.tick(6 * 60 * 1000);
  db.addWalletCredit('mallory', db.ACCOUNT, 5000); // a balance with no deposit behind it
  await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, false);
  await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, true);
  assert.match(ctx.payments.breakerState().reason, /Books do not balance/);
});

test('the operator float counts toward the wallet but is credited to nobody', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 50000);
  const float = ctx.w.newKey(false);
  ctx.w.fund(float.addrHash, 250000, { confirmations: 3 });
  ctx.tick(6 * 60 * 1000);
  const status = await ctx.payments.maintain();
  assert.equal(status.ok, true);
  assert.equal(status.walletGrains, 300000);
  assert.equal(status.owedGrains, 50000);
  assert.equal(status.surplusGrains, 250000);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM xsl_ledger_entries WHERE direction='deposit'").get().n, 1);
});

test('an uncredited deposit is neither owed nor counted as wallet money', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 50000);
  const { address } = await ctx.payments.getDepositAddress({ userId: 'bob' });
  ctx.w.fund(sha(address), 80000, { confirmations: 1 });
  const status = await ctx.payments.maintain();
  assert.equal(status.walletGrains, 50000);
  assert.equal(status.owedGrains, 50000);
  assert.equal(status.ok, true);
});
