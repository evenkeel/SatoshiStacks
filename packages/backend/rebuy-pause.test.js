'use strict';
// After a player busts, the next deal is held for a short while so they can buy
// back in without missing a hand. It goes ahead the moment they have chips
// again or have left, and in any case when the pause runs out.
process.env.SATOSHISTACKS_DB_PATH = ':memory:';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const PokerGame = require('./poker-game');
console.log = () => {};

// Three players; the hand just played leaves seat 0 with nothing.
function bustedTable(t, { bust = true } = {}) {
  if (!t.timersOn) { t.mock.timers.enable({ apis: ['setTimeout', 'Date'] }); t.timersOn = true; }
  const g = new PokerGame('station100', { smallBlind: 50, bigBlind: 100, minBuyin: 2000, maxBuyin: 10000 });
  g.saveSnapshot = () => {}; g.saveHandToDatabase = () => {};
  g.startActionTimer = () => {}; g.deductTimeBank = () => {};
  g.states = 0; g.onStateChange = () => { g.states++; };
  ['a', 'b', 'c'].forEach((id, i) => g.addPlayer(id, id.toUpperCase(), { initialStack: 5000, preferredSeat: i }));
  clearTimeout(g.handStartTimeout); g.handStartTimeout = null;
  g.startNewHand();
  const a = g.players[0];
  if (bust) { a.stack = 0; a.currentBet = 0; a.folded = true; } // lost everything earlier in the hand
  let guard = 0;
  while (g.handInProgress && guard++ < 20) {
    const p = g.players[g.currentPlayerIndex];
    if (g.getActivePlayers().length > 1) assert.ok(g.processAction(p.userId, 'fold').valid);
  }
  assert.equal(g.handInProgress, false);
  t.after(() => {
    g.clearActionTimer(); clearTimeout(g.handStartTimeout);
    for (const timer of g.sitOutKickTimers.values()) clearTimeout(timer);
  });
  return g;
}
const dealtIn = (g, id) => g.players.find(p => p && p.userId === id)?.participatedThisHand === true;

test('with no bust the next hand starts after the usual three seconds', t => {
  const g = bustedTable(t, { bust: false });
  assert.equal(g.getGameState('b').rebuyPauseUntil, null);
  t.mock.timers.tick(2999);
  assert.equal(g.handInProgress, false);
  t.mock.timers.tick(1);
  assert.equal(g.handInProgress, true);
});

test('the deal waits for a busted player, and a rebuy puts them in the very next hand', t => {
  const g = bustedTable(t);
  assert.equal(g.players[0].busted, true);
  assert.equal(g.getGameState('b').rebuyPauseUntil, Date.now() + 30000, 'the table is told how long it may wait');
  t.mock.timers.tick(12000); // well past the usual gap: two players are ready, yet no hand
  assert.equal(g.handInProgress, false);
  assert.equal(g.awaitingRebuy(), true);
  assert.ok(g.rebuy('a', 5000).success);
  t.mock.timers.tick(1000);
  assert.equal(g.handInProgress, true);
  assert.equal(dealtIn(g, 'a'), true, 'no hand missed');
  assert.equal(g.getGameState('b').rebuyPauseUntil, null);
});

test('a rebuy made at once does not shorten the usual pause between hands', t => {
  const g = bustedTable(t);
  assert.ok(g.rebuy('a', 5000).success);
  t.mock.timers.tick(4999);
  assert.equal(g.handInProgress, false);
  t.mock.timers.tick(1);
  assert.equal(g.handInProgress, true);
  assert.equal(dealtIn(g, 'a'), true);
});

test('the others are not held for ever: the hand goes ahead when the pause runs out', t => {
  const g = bustedTable(t);
  t.mock.timers.tick(29900);
  assert.equal(g.handInProgress, false);
  t.mock.timers.tick(1100);
  assert.equal(g.handInProgress, true);
  assert.equal(dealtIn(g, 'a'), false);
  assert.equal(dealtIn(g, 'b'), true);
  assert.equal(g.players[0].busted, true, 'their seat is still theirs until the usual bust timer');
});

test('the wait ends when the busted player leaves or drops their connection', t => {
  const left = bustedTable(t);
  t.mock.timers.tick(8000);
  left.removePlayer('a');
  t.mock.timers.tick(1000);
  assert.equal(left.handInProgress, true);

  const gone = bustedTable(t);
  t.mock.timers.tick(8000);
  gone.players[0].disconnected = true;
  t.mock.timers.tick(1000);
  assert.equal(gone.handInProgress, true);
});

test('heads-up, the player left alone is dealt in as soon as the other buys back in', t => {
  const g = bustedTable(t);
  g.removePlayer('c');
  t.mock.timers.tick(20000);
  assert.equal(g.handInProgress, false);
  assert.ok(g.rebuy('a', 5000).success);
  t.mock.timers.tick(1000);
  assert.equal(g.handInProgress, true);
  assert.equal(dealtIn(g, 'a') && dealtIn(g, 'b'), true);
});

test('a player who left during the hand is not kept waiting for their chips by the pause', t => {
  const g = bustedTable(t);
  const paid = [];
  g.onPlayerLeaving = (userId, stack) => paid.push([userId, stack]);
  g.players[2]._pendingRemoval = true; // left mid-hand: the seat is freed before the next deal
  const stack = g.players[2].stack;
  t.mock.timers.tick(5000);
  assert.deepEqual(paid, [['c', stack]]);
  assert.equal(g.players[2], null);
  assert.equal(g.handInProgress, false, 'still holding for the rebuy');
});
