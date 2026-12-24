'use strict';
/**
 * Moving funds between a player's account balance and a table stack. These are
 * internal transfers: no external payment happens here, whichever currency the
 * active ledger holds (sats over Lightning, or grains of Scruple).
 *
 * Shared by services/payments.js and services/scruple-payments.js so both money
 * rails seat and unseat players through exactly the same code.
 */
function createTableTransfers({ db, config, getGame, isPaused = () => false, depositHint = 'Deposit first.' }) {
  const ratholeWindowMs = () => config.RATHOLE_WINDOW_MS || 2 * 60 * 60 * 1000;
  const buyBackMinimum = ({ userId, tableId }) => buyBack({ db, config, userId, tableId }).minSats;

  function buyInFromAccount({ userId, tableId, amountSats, player = {}, seatIndex }) {
    if (!config.isRealMoney(tableId)) throw new Error('Not a real-money table');
    if (isPaused()) throw new Error('Table wallet is temporarily paused');
    const game = getGame(tableId);
    if (!game) throw new Error('Table is unavailable');
    const tc = config.TABLE_CONFIGS?.[tableId] || game;
    if (!Number.isSafeInteger(amountSats)) throw new Error('Amount outside table buy-in limits');
    // No ratholing: within the window after leaving, a player comes back with
    // at least the stack they took away (even above the usual maximum).
    const existing = game.players.findIndex(p => p && p.userId === userId);
    const owed = existing === -1 ? buyBackMinimum({ userId, tableId }) : 0;
    const min = Math.max(tc.minBuyin, owed), max = Math.max(tc.maxBuyin, owed);
    if (owed > amountSats) throw new Error(`You left this table with ${owed.toLocaleString('en-US')} less than ${Math.round(ratholeWindowMs() / 3600000)} hours ago. Buy back in with at least that much, or wait.`);
    if (amountSats < min || amountSats > max) throw new Error('Amount outside table buy-in limits');
    if (existing !== -1) {
      const seated = game.players[existing];
      // A seat that still has chips is being resumed: a lost response or a
      // reconnect must never debit twice.
      if (seated.stack > 0 || typeof game.addChips !== 'function') return existing;
      // A busted player buying back in: the same debit, into the same seat.
      if (db.getAccountBalance(userId) < amountSats) throw new Error(`Insufficient account balance. ${depositHint}`);
      const kept = { stack: seated.stack, busted: seated.busted, sittingOut: seated.sittingOut, sittingOutNextHand: seated.sittingOutNextHand, sitOutTime: seated.sitOutTime };
      const timer = game.handStartTimeout;
      try {
        return db.db.transaction(() => {
          db.debitAccount(userId, tableId, 'table_buyin', amountSats);
          const added = game.addChips(userId, amountSats);
          if (!added.success) throw new Error(added.error);
          return existing;
        })();
      } catch (error) {
        if (game.handStartTimeout !== timer) clearTimeout(game.handStartTimeout);
        game.handStartTimeout = timer;
        Object.assign(seated, kept);
        throw error;
      }
    }
    if (game.players.every(Boolean)) throw new Error('Table is full');
    if (db.getAccountBalance(userId) < amountSats) throw new Error(`Insufficient account balance. ${depositHint}`);
    const before = game.players.slice();
    const previousTimer = game.handStartTimeout;
    try {
      return db.db.transaction(() => {
        db.debitAccount(userId, tableId, 'table_buyin', amountSats);
        db.clearTableDeparture?.(userId, tableId); // back with the stack they owed: the slate is clean
        return game.addPlayer(userId, player.nostr_name || player.username || userId.slice(0, 8), {
          initialStack: amountSats, preferredSeat: seatIndex,
          nostrName: player.nostr_name, nostrPicture: player.nostr_picture,
        });
      })();
    } catch (error) {
      if (game.handStartTimeout !== previousTimer) clearTimeout(game.handStartTimeout);
      game.handStartTimeout = previousTimer;
      game.players = before;
      throw error;
    }
  }

  // Topping up a stack that is still in play, to a total the player chooses, never
  // above the table maximum. A player in the current hand is topped up when it
  // ends (settlePendingTopUps), with whatever then brings the stack to that total:
  // nothing moves until then, so a hand is never played with chips added mid-way,
  // and winning the hand cannot leave anyone bought in for more than the maximum.
  function topUpFromAccount({ userId, tableId, targetStack }) {
    if (!config.isRealMoney(tableId)) throw new Error('Not a real-money table');
    if (isPaused()) throw new Error('Table wallet is temporarily paused');
    const game = getGame(tableId);
    const seated = game?.players.find(p => p && p.userId === userId);
    if (!seated || seated._pendingRemoval) throw new Error('Take a seat before adding chips');
    if (typeof game.topUpChips !== 'function') throw new Error('Adding chips is unavailable at this table');
    const tc = config.TABLE_CONFIGS?.[tableId] || game;
    if (!Number.isSafeInteger(targetStack) || targetStack < tc.minBuyin || targetStack > tc.maxBuyin) throw new Error('Amount outside table buy-in limits');
    if (game.persistenceFailed) throw new Error('Table paused: persistence needs operator attention');
    if (targetStack <= seated.stack) throw new Error(seated.stack >= tc.maxBuyin ? 'Your stack is already at the table maximum.' : 'Choose more than you have at the table.');
    const inHand = game.handInProgress && seated.participatedThisHand;
    // An empty stack between hands is a buy-back (buyInFromAccount). All in during a hand, it can still be asked for.
    if (seated.busted || (seated.stack <= 0 && !inHand)) throw new Error('Buy back in from your seat to add chips');
    if (inHand) {
      if (db.getAccountBalance(userId) < targetStack - seated.stack) throw new Error(`Insufficient account balance. ${depositHint}`);
      seated.pendingTopUp = targetStack;
      return { status: 'pending', targetStack };
    }
    delete seated.pendingTopUp;
    return applyTopUp({ game, seated, tableId, targetStack });
  }
  function applyTopUp({ game, seated, tableId, targetStack }) {
    const amountSats = targetStack - seated.stack;
    if (amountSats <= 0) return { status: 'none', amountSats: 0, stack: seated.stack };
    if (db.getAccountBalance(seated.userId) < amountSats) throw new Error(`Insufficient account balance. ${depositHint}`);
    const before = seated.stack;
    try {
      db.db.transaction(() => {
        db.debitAccount(seated.userId, tableId, 'table_buyin', amountSats);
        const added = game.topUpChips(seated.userId, amountSats);
        if (!added.success) throw new Error(added.error);
        game.saveSnapshot(); // the chips and the debit commit together
      })();
    } catch (error) { seated.stack = before; throw error; }
    return { status: 'added', amountSats, stack: seated.stack };
  }
  // Called once a hand is over: every top-up asked for during it is made now.
  // One that cannot be made (the balance was spent, the wallet is paused) is
  // dropped and reported; it never holds up the table.
  function settlePendingTopUps(tableId) {
    const game = getGame(tableId);
    if (!game || game.handInProgress) return [];
    const results = [];
    for (const seated of game.players) {
      if (!seated || !seated.pendingTopUp) continue;
      const targetStack = seated.pendingTopUp;
      delete seated.pendingTopUp;
      if (seated._pendingRemoval) continue;
      try {
        if (isPaused()) throw new Error('Table wallet is temporarily paused');
        results.push({ userId: seated.userId, ...applyTopUp({ game, seated, tableId, targetStack }) });
      } catch (error) { results.push({ userId: seated.userId, status: 'failed', error: error.message }); }
    }
    return results;
  }

  function returnStackToAccount({ userId, tableId }) {
    if (!config.isRealMoney(tableId)) throw new Error('Not a real-money table');
    const game = getGame(tableId);
    if (!game?.players.some(p => p && p.userId === userId)) return { amountSats: 0 };
    const funds = game.canCashOut(userId);
    if (!funds.ok) throw new Error(funds.error);
    const before = game.players.slice();
    try {
      return db.db.transaction(() => {
        game.removePlayer(userId, { payoutReserved: true });
        db.creditAccount(userId, tableId, 'table_cashout', funds.stack);
        db.recordTableDeparture?.(userId, tableId, funds.stack);
        return { amountSats: funds.stack };
      })();
    } catch (error) { game.players = before; throw error; }
  }

  return { buyInFromAccount, returnStackToAccount, topUpFromAccount, settlePendingTopUps };
}

// What a returning player must bring back to a table: the stack they left it
// with, while the anti-ratholing window is open and that stack is more than the
// table's minimum buy-in. { minSats: 0 } when nothing is owed.
function buyBack({ db, config, userId, tableId, now = Date.now() }) {
  const left = typeof db.getTableDeparture === 'function' ? db.getTableDeparture(userId, tableId) : null;
  const until = left ? left.left_at * 1000 + (config.RATHOLE_WINDOW_MS || 2 * 60 * 60 * 1000) : 0;
  const min = config.TABLE_CONFIGS?.[tableId]?.minBuyin || 0;
  if (!left || now >= until || !(left.stack > min)) return { minSats: 0, until: 0 };
  return { minSats: left.stack, until };
}

module.exports = { createTableTransfers, buyBack };
