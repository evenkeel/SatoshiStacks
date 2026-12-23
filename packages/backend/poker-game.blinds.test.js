'use strict';

// Missed blinds. A player who sits out while the big blind passes their seat,
// or who sits down at a running game, is not dealt in for free: they wait for
// the big blind to reach them, or post a big blind to play the next hand.
//
// Blinds are 50/100 throughout.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const PokerGame = require('./poker-game');

let realSetTimeout;
before(() => {
  realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...args) => { const t = realSetTimeout(fn, ms, ...args); if (t && typeof t.unref === 'function') t.unref(); return t; };
});
after(() => { global.setTimeout = realSetTimeout; });

function table(stacks) {
  const g = new PokerGame('blinds-test', { smallBlind: 50, bigBlind: 100 });
  g.saveSnapshot = () => {}; g.saveHandToDatabase = () => {}; g.startActionTimer = () => {}; g.deductTimeBank = () => {};
  g.startSitOutKickTimer = () => {};
  stacks.forEach((s, i) => g.addPlayer('u' + i, 'P' + i, { initialStack: s, preferredSeat: i }));
  quiet(g);
  return g;
}
function quiet(g) { if (g.handStartTimeout) { clearTimeout(g.handStartTimeout); g.handStartTimeout = null; } }
const chips = g => g.players.reduce((sum, p) => sum + (p ? p.stack + p.currentBet : 0), 0) + g.pot;
// Everyone folds to the big blind; the hand ends and nothing else is scheduled.
function foldOut(g) {
  for (let i = 0; g.handInProgress && i < 20; i++) g.processAction(g.players[g.currentPlayerIndex].userId, 'fold');
  assert.equal(g.handInProgress, false, 'the hand ended');
  quiet(g);
}
function deal(g) { g.startNewHand(); assert.equal(g.handInProgress, true); return { bb: g.histBbIdx, sb: g.histSbIdx, dealer: g.dealerSeat }; }
const dealtIn = (g, seat) => g.players[seat].participatedThisHand;
const nextSeat = (g, from) => { for (let i = 1; i <= 6; i++) { const s = (from + i) % 6; if (g.players[s]) return s; } };

test('sitting out through the big blind and returning does not buy free hands: the player waits for the big blind', () => {
  const g = table([10000, 10000, 10000, 10000]);
  const total = chips(g);
  const first = deal(g); foldOut(g);
  const dodger = nextSeat(g, first.bb);            // would post the big blind next
  assert.equal(g.voluntarySitOut(g.players[dodger].userId).success, true);
  const second = deal(g);
  assert.notEqual(second.bb, dodger);
  assert.equal(dealtIn(g, dodger), false);
  assert.equal(g.players[dodger].owesBlind, true, 'the big blind passed their seat');
  foldOut(g);

  const back = g.sitBackIn(g.players[dodger].userId);
  assert.deepEqual([back.success, back.owesBlind], [true, true]);
  const stackBefore = g.players[dodger].stack;
  let hands = 0, cameInAs = null;
  while (cameInAs === null && hands < 8) {
    const h = deal(g); hands++;
    if (dealtIn(g, dodger)) cameInAs = h.bb === dodger ? 'bb' : 'free';
    else {
      assert.equal(g.players[dodger].holeCards.length, 0, 'no cards while waiting');
      assert.equal(g.players[dodger].stack, stackBefore, 'and no chips move');
    }
    foldOut(g);
  }
  assert.equal(cameInAs, 'bb', 'dealt in only when the big blind reached them');
  assert.ok(hands >= 2, 'not on the very next hand');
  assert.equal(g.players[dodger].owesBlind, false);
  assert.equal(chips(g), total, 'every chip is still on the table');
});

test('a player who owes a blind may post a live big blind and play the next hand', () => {
  const g = table([10000, 10000, 10000, 10000]);
  const total = chips(g);
  const first = deal(g); foldOut(g);
  const seat = nextSeat(g, first.bb);
  g.voluntarySitOut(g.players[seat].userId);
  deal(g); foldOut(g);
  g.sitBackIn(g.players[seat].userId);
  assert.deepEqual(g.setPostBlind(g.players[seat].userId, true), { success: true, postBlindNext: true });
  assert.equal(g.getGameState(g.players[seat].userId).players[seat].postBlindNext, true, 'the page can show the choice');

  const h = deal(g);
  assert.equal(dealtIn(g, seat), true);
  assert.notEqual(h.bb, seat);
  assert.equal(g.players[seat].currentBet, 100, 'a full big blind, live');
  assert.equal(g.players[seat].stack, 9900);
  assert.match(g.currentHandLog.join('\n'), new RegExp(`P${seat}: posts big blind 100 \\[returning\\]`));
  assert.deepEqual([g.players[seat].owesBlind, g.players[seat].postBlindNext], [false, false]);
  assert.equal(chips(g), total);
  // The post is live: with no raise, they may check when the action reaches them.
  for (let i = 0; i < 6 && g.currentPlayerIndex !== seat; i++) {
    const p = g.players[g.currentPlayerIndex];
    assert.equal(g.processAction(p.userId, p.currentBet < g.getMaxBet() ? 'call' : 'check').valid, true);
  }
  if (g.phase === 'preflop' && g.currentPlayerIndex === seat) assert.equal(g.processAction(g.players[seat].userId, 'check').valid, true);
  assert.equal(chips(g), total);
  // Someone who owes nothing has nothing to post.
  assert.equal(g.setPostBlind(g.players[h.bb].userId, true).success, false);
});

test('a seat taken at a running game waits for the big blind; one taken at a quiet table does not', () => {
  const quietTable = table([10000]);
  quietTable.addPlayer('late', 'Late', { initialStack: 10000, preferredSeat: 3 }); quiet(quietTable);
  assert.equal(quietTable.players[3].owesBlind, false, 'nobody to be unfair to');

  const g = table([10000, 10000, 10000]);
  deal(g); foldOut(g);
  g.addPlayer('late', 'Late', { initialStack: 10000, preferredSeat: 4 }); quiet(g);
  assert.equal(g.players[4].owesBlind, true);
  let hands = 0, asBb = false;
  while (hands < 8) { const h = deal(g); hands++; if (dealtIn(g, 4)) { asBb = h.bb === 4; foldOut(g); break; } foldOut(g); }
  assert.equal(asBb, true, 'first dealt in as the big blind');
});

test('a waiting player always gets in: heads-up plus one waiter, the big blind reaches them within a round', () => {
  const g = table([10000, 10000]);
  deal(g); foldOut(g);
  g.addPlayer('c', 'C', { initialStack: 10000, preferredSeat: 2 }); quiet(g);
  assert.equal(g.players[2].owesBlind, true);
  let hands = 0, got = null;
  while (got === null && hands < 4) { const h = deal(g); hands++; if (dealtIn(g, 2)) got = h; foldOut(g); }
  assert.ok(got, 'dealt in within four hands');
  assert.equal(got.bb, 2);
  assert.notEqual(got.sb, 2); assert.notEqual(got.dealer, 2);
  assert.equal(new Set([got.dealer, got.sb, got.bb]).size, 3, 'three-handed: button, small blind and big blind are three seats');
});

test('with fewer than two other players the debt is dropped, so a game can always start', () => {
  const g = table([10000, 10000, 10000]);
  deal(g); foldOut(g);
  g.players[0].owesBlind = true; g.players[1].owesBlind = true;   // two of three owe
  deal(g);
  assert.deepEqual([0, 1, 2].map(s => dealtIn(g, s)), [true, true, true]);
  assert.deepEqual([0, 1, 2].map(s => g.players[s].owesBlind), [false, false, false]);
});

test('what a player owes survives a restart', () => {
  const g = table([10000, 10000, 10000, 10000]);
  const first = deal(g); foldOut(g);
  const seat = nextSeat(g, first.bb);
  g.voluntarySitOut(g.players[seat].userId);
  deal(g); foldOut(g);
  g.sitBackIn(g.players[seat].userId);
  g.setPostBlind(g.players[seat].userId, true);
  const restored = PokerGame.deserializeState(JSON.parse(JSON.stringify(g.serializeState())));
  assert.deepEqual([restored.players[seat].owesBlind, restored.players[seat].postBlindNext], [true, true]);
  assert.equal(restored.histBbIdx, g.histBbIdx);
});

test('over many hands nobody plays free: blinds posted track hands played', () => {
  const g = table([100000, 100000, 100000, 100000]);
  const total = chips(g);
  const posted = [0, 0, 0, 0], played = [0, 0, 0, 0];
  for (let hand = 0; hand < 200; hand++) {
    // Seat 0 tries the old dodge: sit out whenever a blind is due, sit back in otherwise.
    const p0 = g.players[0];
    const due = g.histBbIdx === 3 || g.histBbIdx === 0;   // seat 0 would be the big or the small blind next
    if (!p0.sittingOut && due) g.voluntarySitOut(p0.userId);
    else if (p0.sittingOut && !due) g.sitBackIn(p0.userId);
    const before = g.players.map(p => p ? p.stack : 0);
    g.startNewHand();
    if (!g.handInProgress) continue;
    g.players.forEach((p, i) => { if (p && p.participatedThisHand) { played[i]++; posted[i] += before[i] - p.stack; } });
    foldOut(g);
  }
  assert.equal(chips(g), total);
  // Before the fix seat 0 played half the hands and posted nothing. Now, apart
  // from the table's very first hand, every hand it is dealt costs at least the
  // going rate (150 per four hands); refusing ever to post means not playing.
  assert.ok(posted[0] >= (played[0] - 1) * 37, `seat 0 posted ${posted[0]} over ${played[0]} hands`);
  assert.ok(played[0] <= 100, 'far fewer than the hundred free hands the dodge used to give');
  for (const i of [1, 2, 3]) assert.ok(played[i] >= 190, 'the others play on');
});
