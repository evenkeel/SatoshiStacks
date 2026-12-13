'use strict';
// A hermetic in-memory database in Scruple mode, as the other Scruple tests use.
Object.assign(process.env, {
  SATOSHISTACKS_DB_PATH: ':memory:',
  SCRUPLE_ENABLED: 'true', REALMONEY_ENABLED: 'false', SCRUPLE_NETWORK: 'devnet',
  SCRUPLE_COOKIE_FILE: '/nonexistent/.cookie', SCRUPLE_WALLET_PATH: '/nonexistent/wallet.json', SCRUPLE_TELLER_PATH: '/nonexistent/scruple-teller',
  CORS_ORIGIN: 'http://localhost:3001', ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'test-admin-token',
});
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const db = require('./database');
const config = require('./config');
const PokerGame = require('./poker-game');
const { settleRetiredSnapshot } = require('./services/retired-tables');

const savedState = (tableId, stacks, extra = {}) => {
  const game = new PokerGame(tableId, { smallBlind: 500, bigBlind: 1000, minBuyin: 20000, maxBuyin: 100000, realMoney: true });
  stacks.forEach(([userId, stack], seat) => game.addPlayer(userId, userId, { initialStack: stack, preferredSeat: seat }));
  if (game.handStartTimeout) { clearTimeout(game.handStartTimeout); game.handStartTimeout = null; }
  return { ...JSON.parse(JSON.stringify(game.serializeState())), ...extra };
};
const snapshotRows = id => db.db.prepare('SELECT COUNT(*) n FROM hand_snapshots WHERE table_id=?').get(id).n;

test('the old table is retired and its address leads to the new one', () => {
  assert.equal(Object.hasOwn(config.TABLE_CONFIGS, 'silo1000'), false);
  assert.equal(config.RETIRED_TABLES.silo1000.successor, 'silo1m');
  assert.equal(config.TABLE_CONFIGS[config.RETIRED_TABLES.silo1000.successor].route, '/silo1m');
  const server = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  assert.match(server, /app\.get\(retired\.route, \(req, res\) => res\.redirect\(302, config\.TABLE_CONFIGS\[retired\.successor\]\.route\)\)/);
  assert.match(server, /if \(!Object\.hasOwn\(config\.TABLE_CONFIGS, table_id\)\) \{\s+const returned = settleRetiredSnapshot\(/);
});

test('an empty saved state of a retired table is simply removed', () => {
  db.saveHandSnapshot('silo1000', 'h0', savedState('silo1000', []));
  assert.deepEqual(settleRetiredSnapshot({ db, config, tableId: 'silo1000', snapshot: db.getHandSnapshot('silo1000').snapshot }), []);
  assert.equal(snapshotRows('silo1000'), 0);
});

test('stacks left at a retired table go back to their owners\' accounts, exactly once', () => {
  const snapshot = savedState('silo1000', [['alice', 60000], ['bob', 35000], ['carol', 0]]);
  db.saveHandSnapshot('silo1000', 'h1', snapshot);
  const before = { alice: db.getAccountBalance('alice'), bob: db.getAccountBalance('bob'), carol: db.getAccountBalance('carol') };
  const returned = settleRetiredSnapshot({ db, config, tableId: 'silo1000', snapshot });
  assert.deepEqual(returned, [{ userId: 'alice', amount: 60000 }, { userId: 'bob', amount: 35000 }]);
  assert.equal(db.getAccountBalance('alice') - before.alice, 60000);
  assert.equal(db.getAccountBalance('bob') - before.bob, 35000);
  assert.equal(db.getAccountBalance('carol') - before.carol, 0);
  assert.equal(snapshotRows('silo1000'), 0, 'the saved state is gone, so a second start has nothing to return');
  const rows = db.db.prepare("SELECT user_id, kind, amount_sats FROM xsl_account_transfers WHERE table_id='silo1000' ORDER BY id").all();
  assert.deepEqual(rows.map(r => [r.user_id, r.kind, r.amount_sats]), [['alice', 'table_cashout', 60000], ['bob', 'table_cashout', 35000]]);
});

test('anything that cannot be settled exactly is refused, and nothing is changed', () => {
  const alice = db.getAccountBalance('alice');
  // A hand in progress: the pot is not anybody's yet.
  const midHand = savedState('silo1000', [['alice', 50000], ['bob', 50000]], { handInProgress: true, pot: 3000 });
  db.saveHandSnapshot('silo1000', 'h2', midHand);
  assert.throws(() => settleRetiredSnapshot({ db, config, tableId: 'silo1000', snapshot: midHand }), /middle of a hand/);
  // A table nobody retired.
  assert.throws(() => settleRetiredSnapshot({ db, config, tableId: 'mystery', snapshot: savedState('mystery', [['alice', 50000]]) }), /neither configured nor listed as retired/);
  // A table that held another currency than the ledger in use.
  const sats = { ...config, RETIRED_TABLES: { silo1000: { route: '/silo1000', currency: 'sats', successor: 'silo1m' } } };
  assert.throws(() => settleRetiredSnapshot({ db, config: sats, tableId: 'silo1000', snapshot: savedState('silo1000', [['alice', 50000]]) }), /holds sats, but the ledger in use holds grains/);
  // A seat whose stack is not a whole, non-negative number.
  const broken = savedState('silo1000', [['alice', 50000]]); broken.players[0].stack = 12.5;
  assert.throws(() => settleRetiredSnapshot({ db, config, tableId: 'silo1000', snapshot: broken }), /cannot be settled/);
  assert.equal(db.getAccountBalance('alice'), alice);
  assert.equal(snapshotRows('silo1000'), 1, 'the saved state is kept as evidence');
  db.deleteHandSnapshot('silo1000');
});
