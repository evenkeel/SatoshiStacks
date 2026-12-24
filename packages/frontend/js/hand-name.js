/* What a player is holding right now, in a few words: "Ace high", "Flush, King high".
   Display only. The server decides every pot with its own evaluator. */
(function (root) {
  'use strict';
  const ORDER = '23456789TJQKA';
  const ONE = ['Deuce', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Jack', 'Queen', 'King', 'Ace'];
  const MANY = ['Deuces', 'Threes', 'Fours', 'Fives', 'Sixes', 'Sevens', 'Eights', 'Nines', 'Tens', 'Jacks', 'Queens', 'Kings', 'Aces'];

  // Highest card of the best straight in a set of ranks, or -1. The wheel (A-5) is Five high.
  function straightHigh(ranks) {
    for (let high = 12; high >= 4; high--) {
      let run = true;
      for (let r = high; r > high - 5; r--) if (!ranks.has(r)) { run = false; break; }
      if (run) return high;
    }
    return ranks.has(12) && ranks.has(0) && ranks.has(1) && ranks.has(2) && ranks.has(3) ? 3 : -1;
  }

  // rank: 0 high card … 9 royal flush, the same scale as the server's evaluator.
  function evaluate(holeCards, communityCards) {
    const cards = [...(holeCards || []), ...(communityCards || [])];
    if ((holeCards || []).length !== 2 || cards.length > 7) return null;
    const counts = new Array(13).fill(0), suits = { h: [], d: [], c: [], s: [] }, seen = new Set();
    for (const card of cards) {
      const rank = typeof card === 'string' && card.length === 2 ? ORDER.indexOf(card[0]) : -1;
      if (rank < 0 || !suits[card[1]] || seen.has(card)) return null; // hidden, unknown or repeated card
      seen.add(card);
      counts[rank]++;
      suits[card[1]].push(rank);
    }
    const flush = Object.values(suits).find(list => list.length >= 5);
    if (flush) {
      const high = straightHigh(new Set(flush));
      if (high === 12) return { rank: 9, name: 'Royal flush' };
      if (high >= 0) return { rank: 8, name: `Straight flush, ${ONE[high]} high` };
    }
    // Ranks held four, three and two times, highest first.
    const of = n => counts.map((count, rank) => (count === n ? rank : -1)).filter(rank => rank >= 0).reverse();
    const quads = of(4), trips = of(3), pairs = of(2);
    if (quads.length) return { rank: 7, name: `Four of a kind, ${MANY[quads[0]]}` };
    if (trips.length && (trips.length > 1 || pairs.length)) {
      const under = Math.max(trips.length > 1 ? trips[1] : -1, pairs.length ? pairs[0] : -1);
      return { rank: 6, name: `Full house, ${MANY[trips[0]]} full of ${MANY[under]}` };
    }
    if (flush) return { rank: 5, name: `Flush, ${ONE[Math.max(...flush)]} high` };
    const high = straightHigh(new Set(counts.map((count, rank) => (count ? rank : -1))));
    if (high >= 0) return { rank: 4, name: `Straight, ${ONE[high]} high` };
    if (trips.length) return { rank: 3, name: `Three of a kind, ${MANY[trips[0]]}` };
    if (pairs.length >= 2) return { rank: 2, name: `Two pair, ${MANY[pairs[0]]} and ${MANY[pairs[1]]}` };
    if (pairs.length) return { rank: 1, name: `Pair of ${MANY[pairs[0]]}` };
    // High card. When the top card is on the board, say which of the player's own
    // cards plays behind it ("Queen high, Ten kicker"), if one makes the best five.
    const singles = of(1), top = singles[0];
    const own = Math.max(ORDER.indexOf(holeCards[0][0]), ORDER.indexOf(holeCards[1][0]));
    const plays = own !== top && singles.indexOf(own) < 5;
    return { rank: 0, name: `${ONE[top]} high${plays ? `, ${ONE[own]} kicker` : ''}` };
  }

  const api = { evaluate, name: (holeCards, communityCards) => evaluate(holeCards, communityCards)?.name || '' };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StacksHandName = api;
})(typeof window === 'undefined' ? globalThis : window);
