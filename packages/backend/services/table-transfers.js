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

  return { buyInFromAccount, returnStackToAccount };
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
