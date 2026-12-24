'use strict';
// The house rake: a small share of each pot that sees a flop, capped, taken
// before the pot is shared out and recorded with the hand. The invariant
// throughout: players' chips + rake taken = chips that started the hand.
Object.assign(process.env, {
  SATOSHISTACKS_DB_PATH: ':memory:',
  SCRUPLE_ENABLED: 'true', REALMONEY_ENABLED: 'false', SCRUPLE_NETWORK: 'devnet',
  SCRUPLE_COOKIE_FILE: '/nonexistent/.cookie', SCRUPLE_WALLET_PATH: '/nonexistent/wallet.json', SCRUPLE_TELLER_PATH: '/nonexistent/scruple-teller',
  SCRUPLE_HOT_WALLET_CAP_GRAINS: '10000000', SCRUPLE_MAX_WITHDRAWAL_GRAINS: '10000000',
  CORS_ORIGIN: 'http://localhost:3001', ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'test-admin-token',
});
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('./database');
const config = require('./config');
const PokerGame = require('./poker-game');
console.log = () => {};

const games = [];
function game(stacks, { rakeBps = 100, rakeCap = 3000, rakeMinPlayers = 0, realMoney = false, persist = false, tableId = 'silo1m' } = {}) {
  const g = new PokerGame(tableId, { smallBlind: 500, bigBlind: 1000, minBuyin: 20000, maxBuyin: 100000, realMoney, rakeBps, rakeCap, rakeMinPlayers });
  if (!persist) { g.saveSnapshot = () => {}; g.saveHandToDatabase = () => {}; }
  g.startActionTimer = () => {}; g.deductTimeBank = () => {};
  g.dramaticRunOut = function () {
    this.phase = 'showdown'; this.currentPlayerIndex = -1;
    while (this.communityCards.length < 5) { this.deck.pop(); this.communityCards.push(this.deck.pop()); }
    this.endHand();
  };
  stacks.forEach((stack, i) => g.addPlayer(`u${i}`, `Player${i}`, { initialStack: stack, preferredSeat: i }));
  clearTimeout(g.handStartTimeout); g.handStartTimeout = null;
  games.push(g);
  return g;
}
afterEach(() => {
  for (const g of games.splice(0)) {
    g.clearActionTimer(); g.clearRunoutTimeouts(); clearTimeout(g.handStartTimeout);
    for (const timer of g.sitOutKickTimers.values()) clearTimeout(timer);
  }
});
const sumStacks = g => g.players.reduce((s, p) => (p ? s + p.stack : s), 0);
const current = g => g.players[g.currentPlayerIndex];
function play(g, strategy) {
  g.startNewHand();
  let guard = 0;
  while (g.handInProgress && g.currentPlayerIndex >= 0 && guard++ < 500) {
    const p = current(g);
    const move = strategy(g, p);
    let res = g.processAction(p.userId, move.action, move.amount || 0);
    if (!res.valid && move.action === 'check') res = g.processAction(p.userId, 'call');
    assert.ok(res.valid, `${move.action} rejected: ${res.error}`);
  }
  assert.equal(g.handInProgress, false);
  assert.equal(g.pot, 0);
}
const passive = () => ({ action: 'check' });

test('the table takes 1% of a pot that sees a flop', () => {
  const g = game([100000, 100000]);
  play(g, passive); // both put in 1,000 and check it down: a 2,000 pot
  assert.equal(g.handRake, 20);
  assert.equal(sumStacks(g), 200000 - 20);
  assert.match(g.currentHandLog.join('\n'), /Total pot 2000 \| Rake 20/);
  assert.ok(g.currentHandEvents.some(e => e.type === 'rake' && e.amount === 20));
});

test('no flop, no rake', () => {
  const g = game([100000, 100000]);
  play(g, () => ({ action: 'fold' }));
  assert.equal(g.communityCards.length, 0);
  assert.equal(g.handRake, 0);
  assert.equal(sumStacks(g), 200000);
  assert.doesNotMatch(g.currentHandLog.join('\n'), /Rake/);
});

test('a pot won by a bet after the flop is raked, and the bet nobody called is not', () => {
  const g = game([100000, 100000]);
  let bet = false;
  play(g, (game, p) => {
    if (game.phase === 'preflop') return { action: 'check' };
    if (!bet) { bet = true; return { action: 'raise', amount: 10000 }; }
    return { action: 'fold' };
  });
  assert.equal(g.communityCards.length, 3);
  assert.equal(g.handRake, 20, 'only the 2,000 that was matched is raked; the 10,000 bet comes back');
  assert.equal(sumStacks(g), 200000 - 20);
});

test('the rake never exceeds its cap', () => {
  const g = game([100000, 100000], { rakeCap: 300 });
  let shoved = false;
  play(g, (game, p) => {
    if (game.phase === 'preflop') return { action: 'check' };
    if (!shoved) { shoved = true; return { action: 'raise', amount: p.stack + p.currentBet }; }
    return { action: 'call' };
  });
  assert.equal(g.handRake, 300, '1% of 200,000 would be 2,000');
  assert.equal(sumStacks(g), 200000 - 300);
  const uncapped = game([100000, 100000], { rakeCap: 0 });
  shoved = false;
  play(uncapped, (game, p) => {
    if (game.phase === 'preflop') return { action: 'check' };
    if (!shoved) { shoved = true; return { action: 'raise', amount: p.stack + p.currentBet }; }
    return { action: 'call' };
  });
  assert.equal(uncapped.handRake, 2000, 'a cap of 0 means no cap');
});

test('a rake of zero leaves the game exactly as it was', () => {
  const g = game([100000, 100000], { rakeBps: 0 });
  play(g, passive);
  assert.equal(g.handRake, 0);
  assert.equal(sumStacks(g), 200000);
});

test('side pots and split pots: every chip is either a player\'s or the house\'s', () => {
  // Three stacks of different sizes all-in before the flop: a main pot and a side pot.
  const g = game([20000, 50000, 100000]);
  let n = 0;
  play(g, (game, p) => (n++ === 0 ? { action: 'raise', amount: p.stack + p.currentBet } : { action: 'call' }));
  const pot = 20000 * 3 + 30000 * 2; // 120,000 matched; the big stack's extra comes back
  assert.equal(g.handRake, Math.min(3000, Math.floor(pot / 100)));
  assert.equal(sumStacks(g), 170000 - g.handRake);

  // A forced tie: the board plays, so the pot is split after the rake.
  const tie = game([100000, 100000]);
  tie.startNewHand();
  tie.players[0].holeCards = ['2c', '3d']; tie.players[1].holeCards = ['2d', '3c'];
  tie.deck = tie.deck.filter(c => !['As', 'Ks', 'Qs', 'Js', 'Ts', '2c', '3d', '2d', '3c'].includes(c));
  tie.deck.push('Ts', 'x', 'Js', 'x', 'Qs', 'Ks', 'As', 'x'); // dealt from the end, with burns
  let guard = 0;
  while (tie.handInProgress && tie.currentPlayerIndex >= 0 && guard++ < 50) {
    const p = current(tie);
    if (!tie.processAction(p.userId, 'check').valid) assert.ok(tie.processAction(p.userId, 'call').valid);
  }
  assert.equal(tie.handRake, 20);
  assert.equal(sumStacks(tie), 200000 - 20);
  assert.deepEqual(tie.players.filter(Boolean).map(p => p.stack), [99990, 99990]);
});

test('over many random hands, chips are only ever moved between players or taken as rake', () => {
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const g = game([100000, 60000, 80000, 100000, 20000, 45000]);
  const start = sumStacks(g);
  let taken = 0;
  for (let hand = 0; hand < 150; hand++) {
    if (g.players.filter(p => p && p.stack > 0 && !p.sittingOut).length < 2) break;
    g.players.forEach(p => { if (p && p.stack <= 0) { p.stack = 0; p.sittingOut = true; } });
    g.startNewHand();
    let guard = 0;
    while (g.handInProgress && g.currentPlayerIndex >= 0 && guard++ < 500) {
      const p = current(g);
      const roll = random();
      let res = { valid: false };
      if (roll < 0.15) res = g.processAction(p.userId, 'fold');
      else if (roll < 0.30) res = g.processAction(p.userId, 'raise', Math.min(p.stack + p.currentBet, g.getMaxBet() + g.bigBlind * (1 + Math.floor(random() * 20))));
      else if (roll < 0.34) res = g.processAction(p.userId, 'raise', p.stack + p.currentBet);
      if (!res.valid) res = g.processAction(p.userId, 'check');
      if (!res.valid) res = g.processAction(p.userId, 'call');
      assert.ok(res.valid, res.error);
    }
    assert.equal(g.handInProgress, false);
    clearTimeout(g.handStartTimeout); g.handStartTimeout = null;
    taken += g.handRake;
    assert.ok(g.handRake <= 3000);
    if (g.communityCards.length < 3) assert.equal(g.handRake, 0);
    assert.equal(sumStacks(g) + taken, start, `hand ${hand + 1}`);
  }
  assert.ok(taken > 0, 'some hands were raked');
});

test('a raked hand at a real-Scruple table records the rake with the hand, once', () => {
  db.db.exec('DELETE FROM xsl_rake; DELETE FROM hand_snapshots;');
  const g = game([100000, 100000], { realMoney: true, persist: true });
  play(g, passive);
  assert.equal(g.handRake, 20);
  const rows = db.db.prepare('SELECT * FROM xsl_rake').all();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].hand_id, rows[0].table_id, rows[0].amount, rows[0].pot_total], [g.getHandId(), 'silo1m', 20, 2000]);
  assert.equal(db.sumRake(), 20);
  assert.equal(db.db.prepare('SELECT rake FROM hands WHERE hand_id=?').get(g.getHandId()).rake, 20);
  // The table snapshot saved in the same transaction already has the rake taken out.
  const snapshot = JSON.parse(db.db.prepare('SELECT snapshot FROM hand_snapshots WHERE table_id=?').get('silo1m').snapshot);
  assert.equal(snapshot.players.filter(Boolean).reduce((s, p) => s + p.stack, 0), 200000 - 20);
  // A hand that folds before the flop writes no rake row.
  clearTimeout(g.handStartTimeout); g.handStartTimeout = null;
  play(g, () => ({ action: 'fold' }));
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM xsl_rake').get().n, 1);
});

test('a play-money table records no rake income, and the setting survives a snapshot round trip', () => {
  db.db.exec('DELETE FROM xsl_rake;');
  const g = game([100000, 100000], { realMoney: false, persist: true, tableId: 'station100' });
  play(g, passive);
  assert.equal(db.sumRake(), 0);
  const copy = PokerGame.deserializeState(g.serializeState());
  assert.deepEqual([copy.rakeBps, copy.rakeCap], [100, 3000]);
});

test('only the real Scruple table is configured with a rake', () => {
  assert.deepEqual(config.tableRake('silo1m'), { bps: 250, cap: 20000, minPlayers: 3 });
  // What that means at Silo 1M (blinds 5,000/10,000): 2.5% of a pot that sees a
  // flop, never more than two big blinds, and nothing when there is no flop.
  const table = config.TABLE_CONFIGS.silo1m;
  assert.equal(config.tableRake('silo1m').cap, 2 * table.bigBlind);
  const g = new PokerGame('silo1m', { smallBlind: table.smallBlind, bigBlind: table.bigBlind, minBuyin: table.minBuyin, maxBuyin: table.maxBuyin, rakeBps: 250, rakeCap: 20000 });
  g.communityCards = ['As', 'Kd', '7c'];
  assert.deepEqual([20000, 100000, 400000, 800000, 2000000].map(pot => g.computeRake(pot)), [500, 2500, 10000, 20000, 20000]);
  g.communityCards = [];
  assert.equal(g.computeRake(2000000), 0, 'no flop, no rake');
  assert.deepEqual(config.tableRake('station100'), { bps: 0, cap: 0, minPlayers: 0 });
  assert.deepEqual(config.tableRake('nope'), { bps: 0, cap: 0, minPlayers: 0 });
});

test('a heads-up hand is free; the same table rakes again once a third player is dealt in', () => {
  const headsUp = game([100000, 100000], { rakeMinPlayers: 3 });
  play(headsUp, passive);
  assert.equal(headsUp.communityCards.length, 5);
  assert.equal(headsUp.handRake, 0);
  assert.equal(sumStacks(headsUp), 200000);
  assert.doesNotMatch(headsUp.currentHandLog.join('\n'), /Rake/);

  const three = game([100000, 100000, 100000], { rakeMinPlayers: 3 });
  play(three, passive); // three put in 1,000: a 3,000 pot
  assert.equal(three.handRake, 30);
  assert.equal(sumStacks(three), 300000 - 30);

  // What counts is who was dealt in: three-handed stays raked when one folds before the flop.
  const folded = game([100000, 100000, 100000], { rakeMinPlayers: 3 });
  let first = true;
  play(folded, () => { if (first) { first = false; return { action: 'fold' }; } return { action: 'check' }; });
  assert.equal(folded.communityCards.length, 5);
  assert.ok(folded.handRake > 0);

  // A seated player who sits the hand out is not in it: the two who play are heads-up.
  const sitting = game([100000, 100000, 100000], { rakeMinPlayers: 3 });
  sitting.players[2].sittingOut = true;
  play(sitting, passive);
  assert.equal(sitting.handRake, 0);

  // The setting survives a restart with the table.
  assert.equal(PokerGame.deserializeState(headsUp.serializeState()).rakeMinPlayers, 3);
});
