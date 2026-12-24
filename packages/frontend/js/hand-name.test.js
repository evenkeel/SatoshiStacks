'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const handName = require('./hand-name.js');
const { createDeck, evaluateHand } = require('../../shared');

test('names what the player holds on every street', () => {
  const cases = [
    [['As', 'Kd'], [], 'Ace high'],
    [['9s', '9d'], [], 'Pair of Nines'],
    [['As', 'Kd'], ['2c', '7h', '9s'], 'Ace high'],
    [['Ts', '3c'], ['Qs', '6h', '4d'], 'Queen high, Ten kicker'],
    [['Ts', 'Qc'], ['3s', '6h', '4d'], 'Queen high'],
    [['3s', '2c'], ['Qs', 'Jh', '9d', '7c', '5h'], 'Queen high'], // neither card makes the best five
    [['8s', '2c'], ['Qs', 'Jh', '9d', '7c', '4h'], 'Queen high, Eight kicker'],
    [['As', 'Kd'], ['Ac', '7h', '9s'], 'Pair of Aces'],
    [['As', 'Kd'], ['Ac', 'Kh', '9s', '9d'], 'Two pair, Aces and Kings'],
    [['7s', '7d'], ['7c', 'Kh', '2s'], 'Three of a kind, Sevens'],
    [['5s', '4d'], ['Ac', '2h', '3s'], 'Straight, Five high'],
    [['Ts', 'Jd'], ['Qc', 'Kh', 'As', '2d', '3d'], 'Straight, Ace high'],
    [['As', '3s'], ['Ks', '7s', '9s', '9d'], 'Flush, Ace high'],
    [['Ks', 'Kd'], ['Kc', '7h', '7s', '2d', '2c'], 'Full house, Kings full of Sevens'],
    [['Ks', 'Kd'], ['Kc', '7h', '7s', '7d'], 'Full house, Kings full of Sevens'],
    [['2s', '2d'], ['2c', '2h', 'As'], 'Four of a kind, Deuces'],
    [['8h', '9h'], ['5h', '6h', '7h', 'Kh'], 'Straight flush, Nine high'],
    [['Ah', 'Kh'], ['Qh', 'Jh', 'Th'], 'Royal flush'],
  ];
  for (const [hole, board, expected] of cases) assert.equal(handName.name(hole, board), expected, `${hole} on ${board}`);
});

test('says nothing for hidden, missing or impossible cards', () => {
  assert.equal(handName.name(['??', '??'], []), '');
  assert.equal(handName.name([], ['2c', '7h', '9s']), '');
  assert.equal(handName.name(null, null), '');
  assert.equal(handName.name(['As', 'As'], []), '');
});

test('agrees with the server evaluator on the kind of hand, over many random deals', () => {
  let seed = 20261224;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 4000; i++) {
    const deck = createDeck();
    for (let j = deck.length - 1; j > 0; j--) { const k = Math.floor(random() * (j + 1)); [deck[j], deck[k]] = [deck[k], deck[j]]; }
    for (const size of [5, 6, 7]) {
      const cards = deck.slice(0, size);
      assert.equal(handName.evaluate(cards.slice(0, 2), cards.slice(2)).rank, evaluateHand(cards).rank, cards.join(' '));
    }
  }
});
