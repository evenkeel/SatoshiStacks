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
    DELETE FROM xsl_instant_credits; DELETE FROM xsl_rake; DELETE FROM xsl_state;
    DELETE FROM xsl_ledger_entries; DELETE FROM xsl_wallet_credits; DELETE FROM xsl_account_transfers; DELETE FROM hand_snapshots; DELETE FROM table_departures;`);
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
    flagged: new Set(), byId: new Map(), chainSpent: new Set(),
  };
  w.fund = (addrHash, amount, { confirmations = 1, mature = true, addrVersion = 1 } = {}) => {
    const txid = sha(`funding-${w.seq++}`);
    const key = `${txid}:0`;
    const height = w.height - confirmations + 1;
    w.coins.set(key, { key, txid, outIndex: 0, height, txIndex: 1, addrHash, addrVersion, amount, mature, coinbase: false });
    w.confirmed.set(txid, height);
    return key;
  };
  // An outside wallet pays an address: the payment waits in the mempool.
  // `ext` are the outside coins the payment spends, as the chain names them.
  w.pay = (addrHash, amount, { addrVersion = 1, ext } = {}) => {
    const txid = sha(`payment-in-${w.seq++}`);
    const tx = { txid, hex: `bb${txid}`, fee: 340, inputs: [], ext: ext || [`${w.height}:${w.seq}:0`], outputs: [{ addrHash, addrVersion, amount }] };
    w.mempool.set(txid, tx); w.txs.set(tx.hex, tx); w.byId.set(txid, tx);
    return `${txid}:0`;
  };
  // The sender bumps the fee: a new transaction spending the same coins replaces
  // the old one in every mempool. The recipient's output is kept (or raised).
  w.bump = (key, { amount } = {}) => {
    const old = w.byId.get(key.split(':')[0]);
    w.mempool.delete(old.txid);
    const txid = sha(`bump-${w.seq++}`);
    const tx = { txid, hex: `bb${txid}`, fee: old.fee + 340, inputs: [], ext: [...old.ext], outputs: [{ ...old.outputs[0], amount: amount ?? old.outputs[0].amount }] };
    w.mempool.set(txid, tx); w.txs.set(tx.hex, tx); w.byId.set(txid, tx);
    return `${txid}:0`;
  };
  // The node restarts and forgets everything that was waiting.
  w.forgetMempool = () => { w.mempool.clear(); };
  // A miner puts a conflicting payment in a block: this one can never confirm.
  w.doubleSpend = (key) => { const tx = w.byId.get(key.split(':')[0]); w.mempool.delete(tx.txid); tx.ext.forEach(e => w.chainSpent.add(e)); w.height++; };
  w.mine = (blocks = 1) => {
    for (let i = 0; i < blocks; i++) {
      w.height++;
      for (const tx of w.mempool.values()) {
        (tx.ext || []).forEach(e => w.chainSpent.add(e));
        for (const key of tx.inputs) { w.coins.delete(key); w.locked.delete(key); }
        tx.outputs.forEach((o, index) => w.coins.set(`${tx.txid}:${index}`,
          { key: `${tx.txid}:${index}`, txid: tx.txid, outIndex: index, height: w.height, txIndex: 1, addrHash: o.addrHash, addrVersion: o.addrVersion ?? 1, amount: o.amount, mature: true, coinbase: false }));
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
        const known = w.byId.get(txid);
        return { status: 'confirmed', confirmations: w.height - height + 1, blockHeight: height, fee: null, doubleSpendDetected: false,
          inputs: known?.ext || [], outputs: (known?.outputs || []).map((o, index) => ({ index, addrHash: o.addrHash, addrVersion: o.addrVersion ?? 1, amount: o.amount })) };
      }
      if (w.mempool.has(txid)) {
        const tx = w.mempool.get(txid);
        return { status: 'mempool', confirmations: 0, blockHeight: null, fee: null, doubleSpendDetected: w.flagged.has(txid), rawHex: tx.hex, inputs: tx.ext || [],
          outputs: tx.outputs.map((o, index) => ({ index, addrHash: o.addrHash, addrVersion: o.addrVersion ?? 1, amount: o.amount })) };
      }
      return { status: 'not_found' };
    },
    async mempool() {
      if (w.nodeDown) throw new Error('connect ECONNREFUSED');
      return [...w.mempool.keys()];
    },
    async submitTx(hex) {
      w.submits.push(hex);
      if (w.submitMode === 'transport') throw new Error('socket hang up');
      if (w.submitMode) return { accepted: false, error: w.submitMode };
      const tx = w.txs.get(hex);
      if (w.confirmed.has(tx.txid)) return { accepted: false, error: 'invalid tx: missing or already-spent UTXO' };
      if (tx.ext) {
        if (tx.ext.some(e => w.chainSpent.has(e))) return { accepted: false, error: 'invalid tx: missing or already-spent UTXO' };
        if ([...w.mempool.values()].some(m => m.txid !== tx.txid && m.ext && m.ext.some(e => tx.ext.includes(e)))) return { accepted: false, error: 'invalid tx: double-spend conflict in mempool' };
      }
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

const FIXTURE_TABLE = { id: 'testsilo', route: '/testsilo', name: 'Test Silo', smallBlind: 500, bigBlind: 1000, minBuyin: 20000, maxBuyin: 100000,
  mode: 'open', minPlayersToStart: 2, realMoney: true, currency: 'grains' };
function setup({ scruple = {}, cfg = {}, stacks = [] } = {}) {
  const w = world();
  // These tests are about how grains move, not about stakes: they play at a
  // small fixture table, so their amounts stay easy to follow.
  const config = { ...baseConfig, WITHDRAWALS_ENABLED: true, DEPOSITS_ENABLED: true,
    TABLE_CONFIGS: Object.assign(Object.create(null), baseConfig.TABLE_CONFIGS, { testsilo: FIXTURE_TABLE }), ...cfg,
    SCRUPLE: { ...baseConfig.SCRUPLE, instantDeposits: false, ...scruple } };
  const game = new PokerGame('testsilo', { smallBlind: FIXTURE_TABLE.smallBlind, bigBlind: FIXTURE_TABLE.bigBlind, minBuyin: FIXTURE_TABLE.minBuyin, maxBuyin: FIXTURE_TABLE.maxBuyin, realMoney: true });
  game.saveSnapshot = () => {}; game.saveHandToDatabase = () => {};
  game.startActionTimer = () => {}; game.deductTimeBank = () => {};
  stacks.forEach((s, i) => game.addPlayer('seated' + i, 'S' + i, { initialStack: s, preferredSeat: i }));
  if (game.handStartTimeout) { clearTimeout(game.handStartTimeout); game.handStartTimeout = null; }
  const alerts = [], deposits = [], refunds = [], updates = [];
  let clock = Date.now();
  const payments = createScruplePayments({
    node: w.node, teller: w.teller, db, config,
    getGame: id => (id === 'testsilo' ? game : null),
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

test('the Scruple table is Silo 1M: 5,000/10,000 with a 200,000 to 1,000,000 grain sit-down, and is the real-money table', () => {
  const t = baseConfig.TABLE_CONFIGS.silo1m;
  assert.deepEqual([t.id, t.name, t.smallBlind, t.bigBlind, t.minBuyin, t.maxBuyin, t.currency, t.route],
    ['silo1m', 'Silo 1M', 5000, 10000, 200000, 1000000, 'grains', '/silo1m']);
  assert.equal(baseConfig.MONEY_CURRENCY, 'grains');
  assert.equal(baseConfig.isRealMoney('silo1m'), true);
  // The table it replaced is gone, and its address leads to the new one.
  assert.equal(Object.hasOwn(baseConfig.TABLE_CONFIGS, 'silo1000'), false);
  assert.equal(baseConfig.isRealMoney('silo1000'), false);
  assert.deepEqual({ ...baseConfig.RETIRED_TABLES.silo1000 }, { route: '/silo1000', currency: 'grains', successor: 'silo1m' });
  assert.equal(baseConfig.isRealMoney('station100'), false, 'the bitcoin table is play money on a Scruple site');
  assert.equal(baseConfig.DEFAULT_TABLE, 'silo1m');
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
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 19999 }), /buy-in limits/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 100001 }), /buy-in limits/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'station100', amountSats: 5000 }), /Not a real-money table/);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'bob', tableId: 'testsilo', amountSats: 20000 }), /Deposit Scruple first/);

  const seat = ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 60000 });
  assert.equal(ctx.game.players[seat].stack, 60000);
  assert.equal(db.getAccountBalance('alice'), 40000);
  assert.equal(ctx.payments.totalOwed(), 100000, 'grains at the table are still owed');
  // A repeated request (lost reply) never charges twice.
  assert.equal(ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 40000 }), seat);
  assert.equal(db.getAccountBalance('alice'), 40000);

  assert.deepEqual(ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'testsilo' }), { amountSats: 60000 });
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.equal(ctx.game.players[seat], null);
  const status = await ctx.payments.maintain();
  assert.equal(status.ok, true);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n, 0, 'the bitcoin ledger is never touched');
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM wallet_credits').get().n, 0);
});

test('a seated player tops up from the account: at once between hands, after the hand when in one, never past the table maximum', async () => {
  const ctx = setup();
  const { game, payments } = ctx;
  const stop = () => { clearTimeout(game.handStartTimeout); game.handStartTimeout = null; };
  const stackOf = id => game.players.find(p => p && p.userId === id).stack;
  const topUp = (userId, targetStack) => payments.topUpFromAccount({ userId, tableId: 'testsilo', targetStack });
  await deposit(ctx, 'alice', 300000);
  await deposit(ctx, 'bob', 100000);
  payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 60000 });
  payments.buyInFromAccount({ userId: 'bob', tableId: 'testsilo', amountSats: 100000 });
  stop();
  const owed = payments.totalOwed();

  // Refused before anything moves.
  assert.throws(() => topUp('alice', 100001), /buy-in limits/);
  assert.throws(() => topUp('alice', 60000), /Choose more/);
  assert.throws(() => topUp('carol', 80000), /Take a seat/);
  assert.throws(() => topUp('bob', 100000), /already at the table maximum/);
  assert.throws(() => payments.topUpFromAccount({ userId: 'alice', tableId: 'station100', targetStack: 9000 }), /Not a real-money table/);
  assert.equal(db.getAccountBalance('alice'), 240000);

  // Between hands: the chips are there at once, and the account paid exactly the difference.
  assert.deepEqual(topUp('alice', 90000), { status: 'added', amountSats: 30000, stack: 90000 });
  assert.equal(stackOf('alice'), 90000);
  assert.equal(db.getAccountBalance('alice'), 210000);
  assert.equal(payments.totalOwed(), owed, 'grains moved to the table are still owed, no more and no less');
  assert.deepEqual(topUp('alice', 100000), { status: 'added', amountSats: 10000, stack: 100000 });
  assert.throws(() => topUp('alice', 100000), /already at the table maximum/);
  assert.equal(db.getAccountBalance('alice'), 200000);

  // In a hand: nothing moves until it is over.
  game.startNewHand();
  const before = stackOf('alice');
  assert.ok(before < 100000, 'alice has posted a blind');
  assert.deepEqual(topUp('alice', 100000), { status: 'pending', targetStack: 100000 });
  assert.equal(stackOf('alice'), before);
  assert.equal(db.getAccountBalance('alice'), 200000);
  assert.deepEqual(payments.settlePendingTopUps('testsilo'), [], 'not while the hand is being played');
  assert.equal(game.topUpChips('alice', 1).success, false, 'the engine itself refuses chips mid-hand');
  // Alice gives the hand up: she is topped up by exactly what it cost her.
  let guard = 0;
  while (game.handInProgress && guard++ < 20) {
    const p = game.players[game.currentPlayerIndex];
    if (p.userId === 'alice') assert.ok(game.processAction('alice', 'fold').valid);
    else if (!game.processAction(p.userId, 'check').valid) assert.ok(game.processAction(p.userId, 'call').valid);
  }
  stop();
  const lost = 100000 - stackOf('alice');
  assert.ok(lost > 0);
  assert.deepEqual(payments.settlePendingTopUps('testsilo'), [{ userId: 'alice', status: 'added', amountSats: lost, stack: 100000 }]);
  assert.equal(stackOf('alice'), 100000);
  assert.equal(db.getAccountBalance('alice'), 200000 - lost);
  assert.deepEqual(payments.settlePendingTopUps('testsilo'), [], 'a top-up is made once');
  assert.equal(payments.totalOwed(), owed);

  // Asked for during a hand she then wins: she is already at the maximum, so nothing is added.
  game.startNewHand();
  assert.equal(topUp('alice', 100000).status, 'pending');
  guard = 0;
  while (game.handInProgress && guard++ < 20) {
    const p = game.players[game.currentPlayerIndex];
    if (p.userId === 'bob') assert.ok(game.processAction('bob', 'fold').valid);
    else if (!game.processAction(p.userId, 'check').valid) assert.ok(game.processAction(p.userId, 'call').valid);
  }
  stop();
  const won = stackOf('alice');
  assert.ok(won > 100000);
  const balance = db.getAccountBalance('alice');
  assert.deepEqual(payments.settlePendingTopUps('testsilo'), [{ userId: 'alice', status: 'none', amountSats: 0, stack: won }]);
  assert.equal(stackOf('alice'), won);
  assert.equal(db.getAccountBalance('alice'), balance);
  assert.equal(payments.totalOwed(), owed);

  // All in with nothing behind, she can still ask; winning the pot means nothing is added.
  game.startNewHand();
  guard = 0;
  while (game.players[game.currentPlayerIndex].userId !== 'alice' && guard++ < 5) {
    const p = game.players[game.currentPlayerIndex];
    if (!game.processAction(p.userId, 'check').valid) assert.ok(game.processAction(p.userId, 'call').valid);
  }
  const alice = game.players.find(p => p && p.userId === 'alice');
  assert.ok(game.processAction('alice', 'raise', alice.stack + alice.currentBet).valid);
  assert.equal(alice.stack, 0);
  assert.deepEqual(topUp('alice', 100000), { status: 'pending', targetStack: 100000 });
  assert.ok(game.processAction('bob', 'fold').valid);
  stop();
  assert.equal(payments.settlePendingTopUps('testsilo')[0].status, 'none');
  assert.equal(db.getAccountBalance('alice'), balance);

  // A table paused because its state could not be saved takes no chips.
  game.persistenceFailed = true;
  assert.equal(game.topUpChips('bob', 1000).success, false);
  assert.throws(() => topUp('bob', 100000), /Table paused/);
  game.persistenceFailed = false;
  // The engine's own limits, whatever the caller checked.
  assert.equal(game.topUpChips('bob', 100000).success, false, 'never past the table maximum');
  assert.equal(game.topUpChips('bob', 0).success, false);
  assert.equal(game.topUpChips('nobody', 1000).success, false);
  assert.equal(payments.totalOwed(), owed);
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
  assert.match(ctx.w.prepares[0].reference, new RegExp(`^w${withdrawalRow(requestId).id}-[0-9a-f]{16}$`), 'the reference names the ledger row and the request');
  assert.deepEqual([ctx.w.prepares[0].amount, ctx.w.prepares[0].maxFee], [39000, 1000]);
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
    [{ ...base, requestId: rid(), address: own }, /own deposit addresses/],
    [{ ...base, requestId: rid(), address: bobs }, /own deposit addresses/],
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
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 20000 }), /paused/);
  assert.equal(db.getAccountBalance('alice'), 100000, 'balances stay recorded');
});

test('a player can always take their stack off the table, even while payments are paused', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 50000 });
  ctx.payments.tripBreaker('test');
  assert.deepEqual(ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'testsilo' }), { amountSats: 50000 });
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

// ============================== review fixes ==============================

test('a coin the hot wallet cannot spend is never credited and never counted', async () => {
  const ctx = setup();
  const { address } = await ctx.payments.getDepositAddress({ userId: 'mallory' });
  // Same address hash, but sent as a multisig-type output: no key of ours spends it.
  const dead = ctx.w.fund(sha(address), 80000, { confirmations: 5, addrVersion: 2 });
  await ctx.payments.maintain();
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('mallory'), 0);
  assert.equal(db.getLedgerByHash(dead, 'deposit'), undefined);
  assert.equal(ctx.payments.status().walletGrains, 0);
  assert.ok(ctx.alerts.some(a => /cannot spend/.test(a)));
  // The same trick aimed at the float address must not inflate the wallet either.
  const float = ctx.w.newKey(false);
  ctx.w.fund(float.addrHash, 70000, { confirmations: 5, addrVersion: 2 });
  await ctx.payments.maintain();
  assert.equal(ctx.payments.status().walletGrains, 0);
});

test('a tripped breaker survives a restart, and only the operator clears it', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  ctx.payments.tripBreaker('test reason');
  // A new process over the same database.
  const again = createScruplePayments({ node: ctx.w.node, teller: ctx.w.teller, db, config: ctx.config, getGame: () => null, alert: () => {} });
  assert.deepEqual([again.breakerState().tripped, again.breakerState().reason], [true, 'test reason']);
  assert.equal(again.withdrawalsEnabled(), false);
  again.resetBreaker();
  const third = createScruplePayments({ node: ctx.w.node, teller: ctx.w.teller, db, config: ctx.config, getGame: () => null, alert: () => {} });
  assert.equal(third.breakerState().tripped, false);
});

test('nothing is signed on a view of the chain where the wallet is short, even before the breaker trips', async () => {
  const ctx = setup();
  const key = await deposit(ctx, 'alice', 100000);
  await deposit(ctx, 'bob', 100000);
  const requestId = rid();
  ctx.w.failPrepare = () => fail('RPC');
  await ctx.payments.requestWithdrawal({ userId: 'bob', address: PLAYER_WALLET, amount: 40000, requestId });
  ctx.w.failPrepare = null;
  ctx.w.coins.delete(key); ctx.w.fork++; // alice's coin vanishes: the wallet no longer covers what is owed
  const calls = ctx.w.prepares.length;
  await ctx.payments.maintain(); // first look: not tripped yet
  assert.equal(ctx.payments.breakerState().tripped, false);
  assert.equal(ctx.w.prepares.length, calls, 'no signing on the first bad reading');
  assert.equal(withdrawalRow(requestId).status, 'reserved');
});

test('a helper failure never shows the player server details', async () => {
  const ctx = setup();
  ctx.w.teller.address = async () => { throw fail('UNKNOWN', 'wallet file /var/lib/secret/hot.json does not exist'); };
  await assert.rejects(() => ctx.payments.getDepositAddress({ userId: 'alice' }), error => {
    assert.doesNotMatch(error.message, /var\/lib|hot\.json/);
    assert.match(error.message, /could not be created right now/);
    return true;
  });
  assert.ok(ctx.alerts.some(a => /hot\.json/.test(a)), 'the operator still gets the detail');
});

test('an address without a checksum is refused for withdrawals', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  const parse = ctx.w.teller.parse;
  ctx.w.teller.parse = async address => ({ ...(await parse('dxsl1plegacyform0001')), legacy: true });
  await assert.rejects(() => ctx.payments.requestWithdrawal({ userId: 'alice', address: 'xsl1:' + 'ab'.repeat(32), amount: 40000, requestId: rid() }), /full address/);
  assert.equal(db.getAccountBalance('alice'), 100000);
});

// ============================== instant deposits ==========================

const INSTANT = { instantDeposits: true, instantDepositMaxGrains: 200000, instantExposureCapGrains: 300000, instantDelayMs: 10000 };

test('a small deposit is credited from the mempool after a short wait, exactly once', async () => {
  const ctx = setup({ scruple: INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const key = ctx.w.pay(sha(address), 100000);

  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0, 'not on first sight');
  assert.deepEqual(ctx.payments.playerActivity('alice').incoming.map(i => [i.amountGrains, i.confirmations, i.instant]), [[100000, 0, true]]);
  ctx.tick(9000);
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0, 'not before the wait is over');

  ctx.tick(2000);
  let status = await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'credited');
  assert.equal(ctx.deposits.length, 1);
  assert.deepEqual([status.ok, status.walletGrains, status.owedGrains, status.instantPendingGrains, status.instantExposureGrains], [true, 100000, 100000, 100000, 100000]);
  assert.deepEqual(ctx.payments.playerActivity('alice').incoming, []);

  // It confirms: still one credit, now backed by a coin; the exposure ends once buried.
  ctx.w.mine();
  status = await ctx.payments.maintain();
  assert.deepEqual([status.ok, status.walletGrains, status.instantPendingGrains, status.instantExposureGrains], [true, 100000, 0, 100000]);
  ctx.w.mine();
  status = await ctx.payments.maintain();
  assert.deepEqual([status.ok, status.walletGrains, status.instantPendingGrains, status.instantExposureGrains], [true, 100000, 0, 0]);
  ctx.w.mine(3);
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.equal(ctx.deposits.length, 1);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM xsl_ledger_entries WHERE direction='deposit'").get().n, 1);
  assert.equal(ctx.payments.breakerState().tripped, false);
});

test('a deposit above the instant limit waits for confirmations', async () => {
  const ctx = setup({ scruple: INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.pay(sha(address), 200001);
  await ctx.payments.maintain(); ctx.tick(60000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0);
  assert.deepEqual(ctx.payments.playerActivity('alice').incoming.map(i => [i.confirmations, i.instant]), [[0, false]]);
  ctx.w.mine(); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0);
  ctx.w.mine(); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 200001);
});

test('unburied instant credits are capped in total; the rest wait their turn', async () => {
  const ctx = setup({ scruple: INSTANT }); // cap 300,000
  const a = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const b = await ctx.payments.getDepositAddress({ userId: 'bob' });
  ctx.w.pay(sha(a.address), 200000);
  ctx.w.pay(sha(b.address), 150000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.deepEqual([db.getAccountBalance('alice'), db.getAccountBalance('bob')], [200000, 0], 'the second would take the unburied total over the cap');
  ctx.w.mine(2); // both confirm twice
  await ctx.payments.maintain();
  assert.deepEqual([db.getAccountBalance('alice'), db.getAccountBalance('bob')], [200000, 150000]);
  assert.equal(ctx.payments.instantExposure(), 0);
});

test('a challenged payment, or one in a form the wallet cannot spend, is not credited early', async () => {
  const ctx = setup({ scruple: INSTANT });
  const a = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const b = await ctx.payments.getDepositAddress({ userId: 'bob' });
  const challenged = ctx.w.pay(sha(a.address), 50000);
  ctx.w.pay(sha(b.address), 50000, { addrVersion: 2 });
  await ctx.payments.maintain(); ctx.tick(11000);
  ctx.w.flagged.add(challenged.split(':')[0]);
  await ctx.payments.maintain();
  assert.deepEqual([db.getAccountBalance('alice'), db.getAccountBalance('bob')], [0, 0]);
  assert.ok(ctx.alerts.some(m => /competing transaction/.test(m)));
  assert.deepEqual(ctx.payments.playerActivity('bob').incoming, []);
});

test('a node restart that forgets the mempool does not look like theft: the payment is handed back', async () => {
  const ctx = setup({ scruple: INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const key = ctx.w.pay(sha(address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);
  ctx.w.forgetMempool();
  const status = await ctx.payments.maintain();
  assert.equal(status.ok, true);
  assert.equal(status.instantPendingGrains, 100000);
  assert.ok(ctx.w.mempool.has(key.split(':')[0]), 're-submitted from the stored copy');
  assert.equal(ctx.payments.breakerState().tripped, false);
});

test('an instant deposit that a miner double-spends is taken back when the credit is still in the account', async () => {
  const ctx = setup({ scruple: INSTANT });
  const a = await ctx.payments.getDepositAddress({ userId: 'mallory' });
  const b = await ctx.payments.getDepositAddress({ userId: 'bob' });
  const key = ctx.w.pay(sha(a.address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('mallory'), 100000);

  ctx.w.doubleSpend(key); // the coins went elsewhere, in a block
  let status = await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('mallory'), 0, 'the credit for a payment that never arrived is reversed');
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'expired');
  assert.deepEqual([status.ok, status.instantMissing, status.instantExposureGrains, status.owedGrains], [true, 0, 0, 0]);
  assert.ok(ctx.alerts.some(m => /never arrived.*taken back/.test(m)));
  await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, false, 'nothing was lost, so nothing pauses');
  const books = ctx.payments.booksReport();
  assert.deepEqual([books.received, books.owed, books.differenceSats, books.accounts.length], [0, 0, 0, 0]);
  // Instant deposits carry on for everyone else.
  ctx.w.pay(sha(b.address), 50000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('bob'), 50000);
});

test('an instant deposit that is double-spent after its chips have moved is a loss: flagged, and payments pause', async () => {
  const ctx = setup({ scruple: INSTANT });
  const a = await ctx.payments.getDepositAddress({ userId: 'mallory' });
  const b = await ctx.payments.getDepositAddress({ userId: 'bob' });
  const key = ctx.w.pay(sha(a.address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  ctx.payments.buyInFromAccount({ userId: 'mallory', tableId: 'testsilo', amountSats: 100000 }); // the chips are at the table now
  if (ctx.game.handStartTimeout) { clearTimeout(ctx.game.handStartTimeout); ctx.game.handStartTimeout = null; }

  ctx.w.doubleSpend(key);
  let status = await ctx.payments.maintain();
  assert.equal(status.ok, false, 'the wallet no longer covers what is owed');
  assert.equal(status.instantMissing, 1);
  assert.equal(db.getAccountBalance('mallory'), 0, 'nothing is taken from a table or from other money');
  assert.ok(ctx.alerts.some(m => /credited on arrival has disappeared/.test(m)));
  assert.equal(ctx.payments.breakerState().tripped, false);
  status = await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, true);

  // No further early credits while one is missing, breaker or not.
  ctx.payments.resetBreaker();
  ctx.w.pay(sha(b.address), 50000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('bob'), 0);
});

test('money from a deposit that has not confirmed cannot be withdrawn yet', async () => {
  const ctx = setup({ scruple: INSTANT });
  await deposit(ctx, 'bob', 100000); // other players' confirmed coins are in the wallet
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.pay(sha(address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);
  await assert.rejects(() => ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 50000, requestId: rid() }), /still confirming/);
  assert.equal(db.getAccountBalance('alice'), 100000);
  ctx.w.mine(2);
  await ctx.payments.maintain();
  const out = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 50000, requestId: rid() });
  assert.equal(out.status, 'in_flight');
});

test('instant deposits can be switched off entirely', async () => {
  const ctx = setup({ scruple: { ...INSTANT, instantDeposits: false } });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.pay(sha(address), 50000);
  await ctx.payments.maintain(); ctx.tick(60000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0);
  assert.deepEqual(ctx.payments.playerActivity('alice').incoming, []);
});

// ============================== rake =======================================

test('rake taken from a pot is the house\'s: the books balance and the wallet shows it as surplus', async () => {
  const ctx = setup();
  await deposit(ctx, 'alice', 100000);
  await deposit(ctx, 'bob', 100000);
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 100000 });
  ctx.payments.buyInFromAccount({ userId: 'bob', tableId: 'testsilo', amountSats: 100000 });
  if (ctx.game.handStartTimeout) { clearTimeout(ctx.game.handStartTimeout); ctx.game.handStartTimeout = null; }
  // A raked hand: 20 grains leave the players' stacks and are recorded for the house.
  ctx.game.players.find(p => p && p.userId === 'alice').stack -= 20;
  db.db.prepare('INSERT INTO xsl_rake(hand_id,table_id,amount,pot_total) VALUES(?,?,?,?)').run('SS-test-hand', 'testsilo', 20, 2000);
  const status = await ctx.payments.maintain();
  const books = ctx.payments.booksReport();
  assert.deepEqual([books.received, books.paidOut, books.revenue, books.owed, books.differenceSats], [200000, 0, 20, 199980, 0]);
  assert.deepEqual([status.ok, status.walletGrains, status.owedGrains, status.surplusGrains, status.rakeGrains], [true, 200000, 199980, 20, 20]);
  // Stacks that drop with no rake recorded are not income; chips that appear from nowhere pause payments.
  ctx.game.players.find(p => p && p.userId === 'bob').stack += 500;
  await ctx.payments.maintain(); await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, true);
});

// ============================== every deposit instant ======================

// Production defaults: no per-deposit limit; the only bound is the hot-wallet cap.
const ALL_INSTANT = { instantDeposits: true, instantDepositMaxGrains: 0, instantExposureCapGrains: 0, instantDelayMs: 10000 };

test('with the default limits a large deposit is credited on arrival; only the hot-wallet cap bounds it', async () => {
  const ctx = setup({ scruple: ALL_INSTANT }); // hot-wallet cap 10,000,000
  const a = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const b = await ctx.payments.getDepositAddress({ userId: 'bob' });
  ctx.w.pay(sha(a.address), 6000000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 6000000);
  // A second one that would take the unburied total past the cap waits for confirmations.
  ctx.w.pay(sha(b.address), 5000000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('bob'), 0);
  ctx.w.mine(2); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('bob'), 5000000);
  assert.equal(ctx.payments.breakerState().tripped, false);
});

test('a fee-bumped deposit is the same deposit: credited once, whatever its transaction id becomes', async () => {
  const ctx = setup({ scruple: ALL_INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const first = ctx.w.pay(sha(address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);

  const bumped = ctx.w.bump(first); // new transaction id, same coins, same output
  let status = await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000, 'no second credit');
  assert.deepEqual([status.ok, status.instantMissing, status.instantPendingGrains, status.instantExposureGrains, status.owedGrains], [true, 0, 100000, 100000, 100000]);
  assert.equal(db.getLedgerByHash(first, 'deposit').status, 'expired');
  assert.equal(db.getLedgerByHash(bumped, 'deposit').status, 'credited');
  ctx.tick(60000); await ctx.payments.maintain(); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000, 'still no second credit after the usual wait');

  ctx.w.mine(2); status = await ctx.payments.maintain();
  ctx.w.mine(3); await ctx.payments.maintain(); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.deepEqual([status.ok, status.walletGrains, status.owedGrains, status.instantExposureGrains], [true, 100000, 100000, 0]);
  const books = ctx.payments.booksReport();
  assert.deepEqual([books.received, books.owed, books.differenceSats, books.accounts.length], [100000, 100000, 0, 0]);
  assert.equal(ctx.payments.breakerState().tripped, false);
  assert.equal(ctx.deposits.length, 1, 'the player is told about one deposit');
  assert.equal(ctx.alerts.filter(m => /disappeared|never arrived/.test(m)).length, 0);
});

test('a replacement that confirms before it is ever seen waiting is still the same deposit', async () => {
  const ctx = setup({ scruple: ALL_INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const first = ctx.w.pay(sha(address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  const bumped = ctx.w.bump(first);
  ctx.w.mine(3); // the server was not looking while it was replaced and buried
  await ctx.payments.maintain(); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 100000);
  assert.equal(db.getLedgerByHash(bumped, 'deposit').status, 'credited');
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM xsl_ledger_entries WHERE direction='deposit' AND status='credited'").get().n, 1);
  assert.equal(ctx.payments.status().ok, true);
  assert.equal(ctx.payments.booksReport().differenceSats, 0);
  assert.equal(ctx.payments.breakerState().tripped, false);
});

test('a replacement that pays more credits only the difference; a separate deposit is still its own', async () => {
  const ctx = setup({ scruple: ALL_INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const first = ctx.w.pay(sha(address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  ctx.w.bump(first, { amount: 130000 });
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 130000);
  // An unrelated second payment (different coins) to the same address is a second deposit.
  ctx.w.pay(sha(address), 40000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 170000);
  ctx.w.mine(2); await ctx.payments.maintain();
  const books = ctx.payments.booksReport();
  assert.deepEqual([books.received, books.owed, books.differenceSats], [170000, 170000, 0]);
});

test('nobody is paid out against money that has not arrived: withdrawals wait for it to confirm, unless the float covers it', async () => {
  const ctx = setup({ scruple: ALL_INSTANT });
  await deposit(ctx, 'bob', 100000);                       // confirmed coins of an honest player
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.pay(sha(address), 80000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 80000);       // credited, still unconfirmed

  const requestId = rid();
  const out = await ctx.payments.requestWithdrawal({ userId: 'bob', address: PLAYER_WALLET, amount: 50000, requestId });
  assert.equal(out.status, 'in_flight');
  assert.equal(out.txid, null, 'accepted and debited, but not signed yet');
  await ctx.payments.maintain();
  assert.equal(ctx.w.submits.length, 0);
  ctx.w.mine(); // Alice's payment gets its first confirmation
  await ctx.payments.maintain();
  assert.equal(ctx.w.submits.length, 1, 'now confirmed coins cover everything owed');
  assert.match(txRow(requestId).txid, /^[0-9a-f]{64}$/);
});

test('with a float as large as the unconfirmed deposits, nobody waits for a withdrawal', async () => {
  const second = setup({ scruple: ALL_INSTANT });
  second.w.fund(second.w.newKey(false).addrHash, 80000, { confirmations: 5 });
  await deposit(second, 'bob', 100000);
  const other = await second.payments.getDepositAddress({ userId: 'alice' });
  second.w.pay(sha(other.address), 80000);
  await second.payments.maintain(); second.tick(11000); await second.payments.maintain();
  const paid = await second.payments.requestWithdrawal({ userId: 'bob', address: PLAYER_WALLET, amount: 50000, requestId: rid() });
  assert.match(paid.txid, /^[0-9a-f]{64}$/);
});

test('a player who loses every chip before the deposit confirms has no claim; the coin backs whoever won', async () => {
  const ctx = setup({ scruple: ALL_INSTANT });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const key = ctx.w.pay(sha(address), 100000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 100000 });
  await deposit(ctx, 'bob', 100000);
  ctx.payments.buyInFromAccount({ userId: 'bob', tableId: 'testsilo', amountSats: 100000 });
  if (ctx.game.handStartTimeout) { clearTimeout(ctx.game.handStartTimeout); ctx.game.handStartTimeout = null; }
  // Alice loses all of it to Bob at the table (the engine moved the chips).
  const seat = id => ctx.game.players.find(p => p && p.userId === id);
  seat('bob').stack += seat('alice').stack; seat('alice').stack = 0;
  ctx.payments.returnStackToAccount({ userId: 'bob', tableId: 'testsilo' });
  assert.deepEqual([db.getAccountBalance('alice'), db.getAccountBalance('bob')], [0, 200000]);

  // Bob cannot be paid Alice's part until her payment is real.
  const requestId = rid();
  await ctx.payments.requestWithdrawal({ userId: 'bob', address: PLAYER_WALLET, amount: 200000, requestId });
  assert.equal(txRow(requestId).txid, null);

  ctx.w.mine(2); // the deposit confirms: the coin lands in the site's wallet
  let status = await ctx.payments.maintain();
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'credited');
  assert.equal(db.getAccountBalance('alice'), 0, 'the deposit confirming gives the loser nothing back');
  assert.match(txRow(requestId).txid, /^[0-9a-f]{64}$/, 'the winner is paid once the money is there');
  ctx.w.mine(2); status = await ctx.payments.maintain();
  assert.equal(withdrawalRow(requestId).status, 'succeeded');
  const books = ctx.payments.booksReport();
  assert.deepEqual([books.received, books.paidOut, books.owed, books.differenceSats], [200000, 200000, 0, 0]);
  assert.equal(status.ok, true);
  assert.equal(ctx.payments.breakerState().tripped, false);
});

// ============================== no cap on balances =========================

const NO_CAP = { ...ALL_INSTANT, hotWalletCapGrains: 0, maxWithdrawalGrains: 0 };

test('with no cap a player can deposit, hold and withdraw whole Scruples', async () => {
  const ctx = setup({ scruple: NO_CAP });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  ctx.w.pay(sha(address), 300000000); // 3 XSL
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 300000000, 'credited on arrival, whatever the size');
  assert.equal(ctx.payments.depositsEnabled(), true, 'holding a lot does not pause deposits');
  const bob = await ctx.payments.getDepositAddress({ userId: 'bob' });
  assert.match(bob.address, /^dxsl1/);
  ctx.w.mine(2); await ctx.payments.maintain();
  const out = await ctx.payments.requestWithdrawal({ userId: 'alice', address: PLAYER_WALLET, amount: 250000000, requestId: rid() });
  assert.equal(out.netGrains, 249999000);
  assert.match(out.txid, /^[0-9a-f]{64}$/);
  ctx.w.mine(2); const status = await ctx.payments.maintain();
  assert.deepEqual([status.ok, status.owedGrains], [true, 50000000]);
  assert.equal(ctx.alerts.filter(m => /cap/.test(m)).length, 0);
});

test('a deposit that never arrives is taken back from the account as far as it goes, and the rest when it returns from the table', async () => {
  const ctx = setup({ scruple: NO_CAP });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'mallory' });
  const key = ctx.w.pay(sha(address), 300000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  ctx.payments.buyInFromAccount({ userId: 'mallory', tableId: 'testsilo', amountSats: 100000 }); // 200,000 stays in the account
  if (ctx.game.handStartTimeout) { clearTimeout(ctx.game.handStartTimeout); ctx.game.handStartTimeout = null; }

  ctx.w.doubleSpend(key);
  let status = await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('mallory'), 0, 'what was still in the account is taken back at once');
  assert.deepEqual([status.instantMissing, status.instantExposureGrains, status.owedGrains, status.walletGrains], [1, 100000, 100000, 0]);
  assert.ok(ctx.alerts.some(m => /Took back 200000 grains/.test(m)));
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'credited', 'not closed while part of it is still out');
  await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, true, 'the 100,000 at the table is backed by nothing');

  // The chips come back from the table: the rest is taken back and the matter closes.
  ctx.payments.returnStackToAccount({ userId: 'mallory', tableId: 'testsilo' });
  ctx.payments.resetBreaker();
  status = await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('mallory'), 0);
  assert.equal(db.getLedgerByHash(key, 'deposit').status, 'expired');
  assert.deepEqual([status.ok, status.instantMissing, status.instantExposureGrains, status.owedGrains], [true, 0, 0, 0]);
  const books = ctx.payments.booksReport();
  assert.deepEqual([books.received, books.owed, books.differenceSats, books.accounts.length], [0, 0, 0, 0]);
  await ctx.payments.maintain();
  assert.equal(ctx.payments.breakerState().tripped, false);
});

test('if a deposit that was taken back arrives after all, the player gets it back in full', async () => {
  const ctx = setup({ scruple: NO_CAP });
  const { address } = await ctx.payments.getDepositAddress({ userId: 'alice' });
  const key = ctx.w.pay(sha(address), 300000);
  await ctx.payments.maintain(); ctx.tick(11000); await ctx.payments.maintain();
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: 100000 });
  if (ctx.game.handStartTimeout) { clearTimeout(ctx.game.handStartTimeout); ctx.game.handStartTimeout = null; }
  ctx.w.doubleSpend(key);
  await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 0);
  // A reorganisation brings the payment back, confirmed.
  const tx = ctx.w.byId.get(key.split(':')[0]);
  tx.ext.forEach(e => ctx.w.chainSpent.delete(e));
  ctx.w.mempool.set(tx.txid, tx); ctx.w.mine(2);
  ctx.payments.resetBreaker();
  const status = await ctx.payments.maintain();
  assert.equal(db.getAccountBalance('alice'), 200000, 'what was taken is returned');
  assert.deepEqual([status.ok, status.instantMissing, status.walletGrains, status.owedGrains], [true, 0, 300000, 300000]);
  assert.equal(ctx.payments.booksReport().differenceSats, 0);
});

// ------------------------------------------------- leaving and coming back

test('no ratholing: for two hours a return to the table brings back at least the stack that left', async () => {
  const ctx = setup();
  const { minBuyin, maxBuyin } = FIXTURE_TABLE;
  const big = maxBuyin + minBuyin;                       // left with more than the usual maximum
  await deposit(ctx, 'alice', big + maxBuyin);
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: maxBuyin });
  ctx.game.players.find(p => p?.userId === 'alice').stack = big;   // she won a pot
  assert.deepEqual(ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'testsilo' }), { amountSats: big });
  const before = db.getAccountBalance('alice');
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin }),
    new RegExp(`left this table with ${big.toLocaleString('en-US')} less than 2 hours ago`));
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: maxBuyin }), /left this table/);
  assert.equal(db.getAccountBalance('alice'), before, 'a refused buy-in moves nothing');
  assert.equal(ctx.game.players.some(p => p?.userId === 'alice'), false);
  // Someone else is not held to her stack, and she is not held to it at another time.
  const { buyBack } = require('./table-transfers');
  assert.equal(buyBack({ db, config: ctx.config, userId: 'alice', tableId: 'testsilo' }).minSats, big);
  assert.equal(buyBack({ db, config: ctx.config, userId: 'bob', tableId: 'testsilo' }).minSats, 0);
  assert.equal(buyBack({ db, config: ctx.config, userId: 'alice', tableId: 'testsilo', now: Date.now() + 2 * 60 * 60 * 1000 + 1000 }).minSats, 0, 'the window is two hours');
  // Coming back with the full stack is allowed, above the table maximum, and clears the slate.
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: big });
  assert.equal(ctx.game.players.find(p => p?.userId === 'alice').stack, big);
  assert.equal(db.getTableDeparture('alice', 'testsilo'), null);
});

test('leaving with no more than the minimum buy-in, or after two hours, leaves the usual limits', async () => {
  const ctx = setup();
  const { minBuyin, maxBuyin } = FIXTURE_TABLE;
  await deposit(ctx, 'alice', maxBuyin * 2);
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin });
  ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'testsilo' });
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin });
  ctx.payments.returnStackToAccount({ userId: 'alice', tableId: 'testsilo' });
  // An old departure with a big stack no longer binds.
  db.db.prepare('UPDATE table_departures SET stack=?, left_at=? WHERE user_id=?').run(maxBuyin, Math.floor(Date.now() / 1000) - 2 * 60 * 60 - 5, 'alice');
  ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin });
  assert.equal(ctx.game.players.find(p => p?.userId === 'alice').stack, minBuyin);
});

test('a busted player buys back into the same seat from the account: one debit, chips on the table', async () => {
  const ctx = setup({ stacks: [FIXTURE_TABLE.maxBuyin] });
  const { minBuyin, maxBuyin } = FIXTURE_TABLE;
  await deposit(ctx, 'alice', maxBuyin * 2);
  const seat = ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin });
  const player = ctx.game.players[seat];
  // She loses it all to the other seat (the chips stay on the table).
  ctx.game.players[0].stack += player.stack; player.stack = 0; player.busted = true; player.sittingOut = true;
  const balance = db.getAccountBalance('alice');
  assert.equal(ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: maxBuyin }), seat, 'the same seat');
  assert.deepEqual([player.stack, player.busted, player.sittingOut], [maxBuyin, false, false]);
  assert.equal(db.getAccountBalance('alice'), balance - maxBuyin);
  // A repeated request (lost reply, second tab) finds chips there and debits nothing.
  assert.equal(ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: maxBuyin }), seat);
  assert.equal(db.getAccountBalance('alice'), balance - maxBuyin);
  assert.equal(player.stack, maxBuyin);
  // Too little in the account: nothing changes.
  player.stack = 0; ctx.game.players[0].stack += maxBuyin;
  db.debitAccount('alice', db.ACCOUNT, 'withdrawal_reserved', db.getAccountBalance('alice') - 1);
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin }), /Insufficient/);
  assert.equal(player.stack, 0);
  // Not while she is in a hand.
  db.creditAccount('alice', db.ACCOUNT, 'withdrawal_refunded', maxBuyin);
  ctx.game.handInProgress = true; player.participatedThisHand = true;
  assert.throws(() => ctx.payments.buyInFromAccount({ userId: 'alice', tableId: 'testsilo', amountSats: minBuyin }), /Wait for the hand to end/);
  assert.deepEqual([player.stack, db.getAccountBalance('alice')], [0, maxBuyin + 1]);
  ctx.game.handInProgress = false;
  clearTimeout(ctx.game.handStartTimeout);
});
