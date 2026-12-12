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
  function buyInFromAccount({ userId, tableId, amountSats, player = {}, seatIndex }) {
    if (!config.isRealMoney(tableId)) throw new Error('Not a real-money table');
    if (isPaused()) throw new Error('Table wallet is temporarily paused');
    const game = getGame(tableId);
    if (!game) throw new Error('Table is unavailable');
    const tc = config.TABLE_CONFIGS?.[tableId] || game;
    if (!Number.isSafeInteger(amountSats) || amountSats < tc.minBuyin || amountSats > tc.maxBuyin) throw new Error('Amount outside table buy-in limits');
    const existing = game.players.findIndex(p => p && p.userId === userId);
    if (existing !== -1) return existing; // lost response/reconnect must never debit twice
    if (game.players.every(Boolean)) throw new Error('Table is full');
    if (db.getAccountBalance(userId) < amountSats) throw new Error(`Insufficient account balance. ${depositHint}`);
    const before = game.players.slice();
    const previousTimer = game.handStartTimeout;
    try {
      return db.db.transaction(() => {
        db.debitAccount(userId, tableId, 'table_buyin', amountSats);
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
        return { amountSats: funds.stack };
      })();
    } catch (error) { game.players = before; throw error; }
  }

  return { buyInFromAccount, returnStackToAccount };
}

module.exports = { createTableTransfers };
