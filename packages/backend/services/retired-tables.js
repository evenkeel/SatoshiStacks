'use strict';
/**
 * What happens to the saved state of a table that is no longer configured.
 *
 * A table's chips live in its saved state (hand_snapshots), not in the ledger:
 * a buy-in moves grains from the account to the seat, and only standing up
 * moves them back. So when a table is retired, its saved state may still hold
 * players' money. This returns every stack to its owner's account and removes
 * the saved state, in one transaction. It refuses anything it cannot settle
 * exactly, so the server does not start and the previous release (which knows
 * the table) can be put back.
 */
function settleRetiredSnapshot({ db, config, tableId, snapshot }) {
  const retired = Object.hasOwn(config.RETIRED_TABLES || {}, tableId) ? config.RETIRED_TABLES[tableId] : null;
  if (!retired) throw new Error(`Table ${tableId} has saved state but is neither configured nor listed as retired`);
  if (!snapshot || !Array.isArray(snapshot.players)) throw new Error(`Saved state of retired table ${tableId} is unreadable`);
  if (snapshot.handInProgress) throw new Error(`Retired table ${tableId} was saved in the middle of a hand; run the release that knows it and let the hand finish`);
  const seated = snapshot.players.filter(Boolean);
  for (const p of seated) {
    if (typeof p.userId !== 'string' || !p.userId || !Number.isSafeInteger(p.stack) || p.stack < 0) throw new Error(`Saved state of retired table ${tableId} has a seat that cannot be settled`);
  }
  const funded = snapshot.realMoney ? seated.filter(p => p.stack > 0) : [];
  if (funded.length && retired.currency !== config.MONEY_CURRENCY) {
    throw new Error(`Retired table ${tableId} holds ${retired.currency}, but the ledger in use holds ${config.MONEY_CURRENCY || 'nothing'}`);
  }
  db.db.transaction(() => {
    for (const p of funded) db.creditAccount(p.userId, tableId, 'table_cashout', p.stack);
    db.deleteHandSnapshot(tableId);
  })();
  return funded.map(p => ({ userId: p.userId, amount: p.stack }));
}

module.exports = { settleRetiredSnapshot };
