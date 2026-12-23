'use strict';

// Account records remain available before a node is connected and during an
// outage. Only the live payments service can enable external money movement.
//
// The account is held in ONE currency (config.MONEY_CURRENCY: sats over
// Lightning, or grains of Scruple). Fields named *Sats carry that currency;
// `currency` says which, and `tableCurrency` says what the table plays in. A
// table in another currency is a play-money table.
const { npubEncode } = require('nostr-tools/nip19');
const { buyBack } = require('./table-transfers');

// Who the server takes this session to be, in the terms a player knows: their
// Nostr name and npub. Shown wherever money is about to move, so nobody
// deposits to an account they did not mean to be signed in to.
function accountIdentity(db, userId) {
  const player = typeof db.getPlayer === 'function' ? db.getPlayer(userId) : null;
  let npub = player?.npub || null;
  if (!npub && /^[0-9a-f]{64}$/.test(String(userId))) { try { npub = npubEncode(userId); } catch (_) { npub = null; } }
  const claim = typeof db.getNip05Claim === 'function' ? db.getNip05Claim(userId) : null;
  const picture = typeof player?.nostr_picture === 'string' && /^https:\/\//i.test(player.nostr_picture) ? player.nostr_picture : null;
  return { npub, name: player?.nostr_name || null, nip05: claim ? `${claim}@satoshistacks.com` : null, picture, pubkey: userId };
}

function accountState({ db, config, games, payments, accountPayments = payments, ecashPayments = null, userId, tableId, watchOnly = false }) {
  const realMoney = config.isRealMoney(tableId);
  const currency = config.MONEY_CURRENCY || 'sats';
  const rail = currency === 'grains' ? 'scruple' : 'lightning';
  const ledger = db.MONEY_TABLES.ledger;
  const availableSats = db.getAccountBalance(userId);
  const game = realMoney ? games.get(tableId) : null;
  const stack = game?.players.find(player => player && player.userId === userId);
  const depositsEnabled = realMoney && !!payments?.depositsEnabled();
  const withdrawalsEnabled = realMoney && !!payments?.withdrawalsEnabled();
  const lightningStatus = !realMoney ? 'disabled' : !payments ? 'offline' :
    !depositsEnabled && !withdrawalsEnabled ? 'paused' : 'ready';
  const pendingWithdrawalSats = db.db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS total
    FROM ${ledger} WHERE user_id=? AND direction='withdrawal'
    AND status IN ('reserved','in_flight','failed')`).get(userId).total;
  const state = {
    tableId, userId, realMoney, watchOnly, lightningStatus,
    currency, rail, tableCurrency: config.tableCurrency?.(tableId) || 'sats',
    availableSats, creditSats: availableSats, pendingWithdrawalSats,
    tableStackSats: stack?.stack || 0, seated: !!stack,
    canReturnStack: !!stack && !!game.canCashOut(userId).ok,
    canBuyIn: realMoney && !!payments && !payments.breakerState().tripped && !watchOnly,
    // No ratholing: what a return to this table must bring back, and until when.
    buyBackMinSats: realMoney && !stack ? buyBack({ db, config, userId, tableId }).minSats : 0,
    buyBackUntil: realMoney && !stack ? buyBack({ db, config, userId, tableId }).until : 0,
    depositsEnabled, withdrawalsEnabled,
    transfers: db.getAccountHistory(userId),
    account: accountIdentity(db, userId),
  };
  if (rail === 'scruple') {
    const S = config.SCRUPLE;
    // Each withdrawal with where it went, so a player can look it up on chain.
    state.payments = db.db.prepare(`SELECT l.payment_hash, l.amount_sats, l.status, l.created_at, l.settled_at,
        w.address, w.txid, w.net_grains AS netGrains, w.fee_charge_grains AS feeGrains
      FROM ${ledger} l LEFT JOIN xsl_withdrawal_txs w ON w.ledger_id = l.id
      WHERE l.user_id=? AND l.direction='withdrawal'${ecashPayments ? ' AND l.id NOT IN (SELECT ledger_id FROM xsl_ecash_withdrawals)' : ''}
      ORDER BY l.id DESC LIMIT 20`).all(userId);
    state.deposits = [];
    state.scruple = {
      network: S.network,
      // The deposit screen is drawn from this block alone, so it carries the identity too.
      account: state.account,
      // The player's permanent address, once one has been created for them.
      depositAddress: accountPayments?.depositAddressFor(userId) || null,
      depositConfirmations: S.depositConfirmations,
      // Deposits up to this size are credited within seconds of being sent (0 = never).
      // With no limit of its own, that is every deposit the site accepts.
      instantDepositMaxGrains: S.instantDeposits ? (S.instantDepositMaxGrains || S.instantExposureCapGrains || S.hotWalletCapGrains) : 0,
      instantDepositsAll: !!S.instantDeposits && !S.instantDepositMaxGrains,
      minDepositGrains: config.SCRUPLE_DUST_GRAINS,
      // Coins seen on chain that are not credited yet.
      incoming: accountPayments?.playerActivity(userId).incoming || [],
      withdrawalFeeGrains: S.withdrawalFeeGrains,
      minWithdrawalGrains: S.minWithdrawalGrains,
      maxWithdrawalGrains: S.maxWithdrawalGrains,
      withdrawalConfirmations: S.withdrawalConfirmations,
    };
    // Only with SCRUPLE_ECASH_ENABLED: the ecash limits and this player's own
    // withdrawal notes. An uncollected note is listed with the note itself, so
    // a closed tab or a lost clipboard never loses it. `onchain` tells the page
    // whether the on-chain deposit address and withdrawal form exist at all.
    if (ecashPayments) {
      state.scruple.onchain = config.SCRUPLE_ONCHAIN_ENABLED !== false;
      const live = realMoney && !!payments;
      const limits = ecashPayments.limits();
      state.ecash = { ...limits, depositsEnabled: live && limits.depositsEnabled, withdrawalsEnabled: live && limits.withdrawalsEnabled,
        notes: ecashPayments.playerNotes(userId) };
    }
    return state;
  }
  state.payments = db.db.prepare(`SELECT payment_hash,amount_sats,status,created_at,settled_at
    FROM ${ledger} WHERE user_id=? AND direction='withdrawal' ORDER BY id DESC LIMIT 20`).all(userId);
  state.deposits = db.getWalletDeposits(userId, db.ACCOUNT).map(row => ({ ...row,
    expiresAt: row.expires_at || row.created_at + config.LIGHTNING.invoiceExpirySec }));
  return state;
}

module.exports = { accountState, accountIdentity };
