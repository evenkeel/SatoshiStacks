/**
 * Admin API endpoints — all protected by adminAuth middleware.
 * Ban/unban, player management, abuse logs, table inspection.
 */

const { Router } = require('express');
const crypto = require('crypto');
const config = require('../config');
const db = require('../database');
const { validateBody, schemas } = require('../middleware/validate');
const siteStatus = require('../services/site-status');

const router = Router();

// Per-IP rate limit applied before auth, so failed attempts count toward the
// cap. Caps brute-force speed on ADMIN_TOKEN to maxRequests/windowSec.
const adminRateLimits = new Map(); // ip -> [timestamps]

function isAdminRateLimited(ip) {
  const { maxRequests, windowSec } = config.ADMIN_RATE_LIMIT;
  const now = Date.now();
  const cutoff = now - windowSec * 1000;
  let timestamps = adminRateLimits.get(ip) || [];
  timestamps = timestamps.filter(t => t > cutoff);
  if (timestamps.length >= maxRequests) {
    adminRateLimits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  adminRateLimits.set(ip, timestamps);
  return false;
}

const adminRateCleanup = setInterval(() => {
  const cutoff = Date.now() - 120000;
  for (const [ip, ts] of adminRateLimits) {
    if (ts.every(t => t < cutoff)) adminRateLimits.delete(ip);
  }
}, 300000);
adminRateCleanup.unref();

router.use((req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  if (isAdminRateLimited(ip)) {
    return res.status(429).json({ success: false, error: 'Too many requests' });
  }
  next();
});

// Admin auth middleware — timing-safe token comparison
router.use((req, res, next) => {
  const token = req.headers['x-admin-token'] || '';
  const expected = Buffer.from(config.ADMIN_TOKEN);
  const received = Buffer.from(String(token));
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  next();
});

// Complete audit record; private cards and structured events stay admin-only.
// While a hand is still being played its hole cards and deal record are
// withheld from everyone, the admin token included: nobody can watch live
// cards through this API. The full record is available once the hand is over.
// The deck is never part of any response.
router.get('/hand/:handId', (req, res) => {
  const hand = db.getHand(req.params.handId);
  if (!hand) {
    const pending = db.getAllHandSnapshots().find(row => row.hand_id === req.params.handId);
    if (!pending) return res.status(404).json({success:false,error:'Hand not found'});
    const state = pending.snapshot;
    const live = !!state.handInProgress;
    const players = state.players.filter(Boolean).map(({ holeCards, ...player }) => live ? player : { ...player, holeCards });
    const events = (state.currentHandEvents || []).map(event => live && event.type === 'deal'
      ? { ...event, players: (event.players || []).map(({ cards, ...seat }) => seat) } : event);
    return res.set('Cache-Control','no-store').json({success:true,hand:{hand_id:pending.hand_id, status:live ? 'in_progress' : 'snapshot',
      cardsWithheld:live, hand_history:state.currentHandLog.join('\n'), events, players}});
  }
  res.set('Cache-Control','no-store').json({success:true,hand:{...hand,
    events:JSON.parse(hand.events || '[]'), players:db.getHandPlayers(hand.hand_id)}});
});

/**
 * POST /api/admin/ban — ban a player (optionally also ban their IP)
 */
router.post('/ban', validateBody(schemas.adminBan), (req, res) => {
  try {
    const { userId, reason, banIp: shouldBanIp } = req.body;

    db.banPlayer(userId, reason);

    if (shouldBanIp !== false) {
      const playerIp = db.getPlayerIp(userId);
      if (playerIp) {
        db.banIp(playerIp, reason, 'admin');
        console.log(`[API] Also banned IP ${playerIp} for user ${userId}`);
      }
    }

    res.json({
      success: true,
      message: `Player ${userId} banned` + (shouldBanIp !== false ? ' (including IP)' : '')
    });
  } catch (error) {
    console.error('[API] Error banning player:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/unban — unban a player
 */
router.post('/unban', validateBody(schemas.adminUnban), (req, res) => {
  try {
    const { userId } = req.body;
    db.db.prepare('UPDATE players SET is_banned = 0, ban_reason = NULL WHERE user_id = ?').run(userId);
    res.json({ success: true, message: `Player ${userId} unbanned` });
  } catch (error) {
    console.error('[API] Error unbanning player:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/abuse-log — recent abuse log entries
 */
router.get('/abuse-log', (req, res) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 100, 500));
    const logs = db.db.prepare('SELECT * FROM abuse_log ORDER BY timestamp DESC LIMIT ?').all(limit);
    res.json(logs);
  } catch (error) {
    console.error('[API] Error fetching abuse log:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/players — all players with stats
 */
router.get('/players', (req, res) => {
  try {
    const players = db.db.prepare(`
      SELECT user_id, username, hands_played, hands_won, is_banned as banned, created_at
      FROM players ORDER BY hands_played DESC
    `).all();
    res.json(players);
  } catch (error) {
    console.error('[API] Error fetching players:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/tables — active tables with game state
 * Receives `games` Map via setup function
 */
let gamesRef = null;
router.setGames = (games) => { gamesRef = games; };

router.get('/tables', (req, res) => {
  try {
    const activeTables = [];
    if (gamesRef) {
      for (const [tableId, game] of gamesRef.entries()) {
        activeTables.push({
          id: tableId,
          players: game.players.filter(p => p).map(p => ({
            userId: p.userId,
            username: p.username,
            stack: p.stack,
            sittingOut: p.sittingOut || false
          })),
          handInProgress: game.handInProgress,
          pot: game.pot,
          phase: game.phase,
          name: config.TABLE_CONFIGS[tableId]?.name || tableId,
          realMoney: config.isRealMoney(tableId),
          currency: config.tableCurrency(tableId),
          blinds: [game.smallBlind, game.bigBlind],
        });
      }
    }
    res.json(activeTables);
  } catch (error) {
    console.error('[API] Error fetching active tables:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/wallet — real-money ledger + solvency snapshot (read-only).
 * Operators must be able to see the money: deposits in, withdrawals out, what's
 * outstanding, total owed (live stacks + outstanding), and the breaker state.
 * Side-effect-free (does NOT run a solvency check that could trip the breaker).
 */
let paymentsRef = null;
router.setPayments = (p) => { paymentsRef = p; };
// Only with SCRUPLE_ECASH_ENABLED (services/scruple-ecash-payments.js).
let ecashRef = null;
router.setEcash = (e) => { ecashRef = e; };

router.get('/wallet', (req, res) => {
  try {
    const recent = db.getRecentLedger(req.query.limit);
    const pending = db.getPendingLedger();
    const outstanding = pending
      .filter(r => r.direction === 'withdrawal')
      .reduce((s, r) => s + r.amount_sats, 0);
    const pendingDeposits = pending.filter(r => r.direction === 'deposit').length;

    // Live real-money stacks across all tables.
    let liveStacks = 0;
    if (gamesRef) {
      for (const [tableId, game] of gamesRef.entries()) {
        if (!config.isRealMoney(tableId)) continue;
        for (const p of game.players) if (p) liveStacks += (p.stack || 0) + (p.currentBet || 0);
        liveStacks += game.pot || 0;
      }
    }

    const totals = {
      settledDeposits: db.sumSettledDeposits(),
      succeededWithdrawals: db.sumSucceededWithdrawals(),
      liveStacks,
      outstanding,            // reserved + in_flight withdrawals
      heldDeposits: db.sumHeldDeposits(),
      walletCredits: db.sumWalletCredits(),
      owed: liveStacks + outstanding + db.sumHeldDeposits() + db.sumWalletCredits(),
      pendingDeposits,
    };

    const wallet = {
      metrics:db.paymentMetrics(),
      feePolicy:{baseSats:config.LIGHTNING.withdrawalFeeBaseSats,ratePpm:config.LIGHTNING.withdrawalFeeRatePpm,
        limitSats:config.LIGHTNING.withdrawalFeeLimitSats,reserveSats:config.LIGHTNING.feeReserveSats,
        committedSats:paymentsRef?.outstandingFeeBudgets() || 0,maxPaths:config.LIGHTNING.maxPaymentPaths},
      realMoneyEnabled: config.REALMONEY_ENABLED || config.SCRUPLE_ENABLED,
      // 'sats' (Lightning) or 'grains' (Scruple). Every *Sats figure here is in this unit.
      currency: config.MONEY_CURRENCY || 'sats',
      scruple: config.SCRUPLE_ENABLED ? {
        network: config.SCRUPLE.network,
        depositConfirmations: config.SCRUPLE.depositConfirmations,
        withdrawalFeeGrains: config.SCRUPLE.withdrawalFeeGrains,
        minWithdrawalGrains: config.SCRUPLE.minWithdrawalGrains,
        hotWalletCapGrains: config.SCRUPLE.hotWalletCapGrains,
        // Last full check of the hot wallet against what players are owed.
        status: paymentsRef?.status ? paymentsRef.status() : null,
        depositAddresses: db.db.prepare('SELECT COUNT(*) AS n FROM xsl_deposit_addresses').get().n,
        withdrawals: db.db.prepare(`SELECT ledger_id, address, net_grains, fee_charge_grains, txid, network_fee_grains,
          prepared_at, first_broadcast_at, last_broadcast_at, confirmed_height, last_error
          FROM xsl_withdrawal_txs ORDER BY ledger_id DESC LIMIT 50`).all(),
      } : null,
      withdrawalsEnabled: paymentsRef ? paymentsRef.withdrawalsEnabled() : false,
      breaker: paymentsRef ? paymentsRef.breakerState() : { tripped: false, reason: null },
      // Read-only: owed vs. deposits − withdrawals − purchases. differenceSats must be 0.
      books: paymentsRef ? paymentsRef.booksReport() : null,
      totals,
      recent,
    };
    res.set('Cache-Control','no-store').json(wallet);
  } catch (error) {
    console.error('[API] Error fetching wallet ledger:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// ---- Money view (read-only except for the breaker reset) ----------------------
// Chips each player has on real-money tables right now.
function liveTableStacks() {
  const stacks = new Map(); // userId -> { total, tables: [{ tableId, stack }] }
  if (!gamesRef) return stacks;
  for (const [tableId, game] of gamesRef.entries()) {
    if (!config.isRealMoney(tableId)) continue;
    for (const p of game.players) {
      if (!p) continue;
      const entry = stacks.get(p.userId) || { total: 0, tables: [] };
      const stack = (p.stack || 0) + (p.currentBet || 0);
      entry.total += stack;
      entry.tables.push({ tableId, stack });
      stacks.set(p.userId, entry);
    }
  }
  return stacks;
}

/**
 * GET /api/admin/money — the operator's one-page picture: is the wallet
 * covering what players are owed, do the books balance, what has the house
 * earned, and what is moving in and out.
 */
router.get('/money', (req, res) => {
  try {
    const T = db.MONEY_TABLES;
    const scrupleMode = !!config.SCRUPLE_ENABLED;
    const day = Math.floor(Date.now() / 1000) - 24 * 60 * 60;
    const week = Math.floor(Date.now() / 1000) - 7 * 24 * 60 * 60;
    const one = (sql, ...args) => db.db.prepare(sql).get(...args);
    const all = (sql, ...args) => db.db.prepare(sql).all(...args);
    const rake = scrupleMode ? {
      totalGrains: one('SELECT COALESCE(SUM(amount),0) AS t FROM xsl_rake').t,
      last24hGrains: one('SELECT COALESCE(SUM(amount),0) AS t FROM xsl_rake WHERE created_at>=?', day).t,
      last7dGrains: one('SELECT COALESCE(SUM(amount),0) AS t FROM xsl_rake WHERE created_at>=?', week).t,
      handsRaked: one('SELECT COUNT(*) AS n FROM xsl_rake').n,
      bps: config.SCRUPLE.rakeBps, capGrains: config.SCRUPLE.rakeCapGrains,
      recent: all('SELECT hand_id, table_id, amount, pot_total, created_at FROM xsl_rake ORDER BY created_at DESC, hand_id DESC LIMIT 25'),
    } : null;
    const money = {
      currency: config.MONEY_CURRENCY || 'sats',
      mode: scrupleMode ? 'scruple' : config.REALMONEY_ENABLED ? 'lightning' : 'play',
      cashierOpen: !!paymentsRef,
      depositsEnabled: paymentsRef ? paymentsRef.depositsEnabled() : false,
      withdrawalsEnabled: paymentsRef ? paymentsRef.withdrawalsEnabled() : false,
      breaker: paymentsRef ? paymentsRef.breakerState() : { tripped: false, reason: null },
      status: paymentsRef?.status ? paymentsRef.status() : null,
      books: paymentsRef ? paymentsRef.booksReport() : null,
      rake,
      // Ecash at the cashier: what the house holds as ecash, the notes made for
      // players that nobody has collected yet, and what the mint has charged.
      ...(ecashRef ? { ecash: {
        ...ecashRef.report(),
        onchain: config.SCRUPLE_ONCHAIN_ENABLED !== false,
        mintUrl: config.SCRUPLE_ECASH.mintUrl,
        federationId: config.SCRUPLE_ECASH.federationId,
        recentDeposits: all('SELECT id, user_id, amount, received, fee, state, last_error, created_at, updated_at, substr(note_key,1,12) AS note FROM xsl_ecash_deposits ORDER BY id DESC LIMIT 25'),
        recentWithdrawals: all('SELECT ledger_id AS id, user_id, amount, fee, state, last_error, created_at, issued_at, collected_at FROM xsl_ecash_withdrawals ORDER BY ledger_id DESC LIMIT 25'),
      } } : {}),
      counts: {
        accountsWithBalance: one(`SELECT COUNT(DISTINCT user_id) AS n FROM ${T.credits} WHERE amount_sats>0`).n,
        depositAddresses: scrupleMode ? one('SELECT COUNT(*) AS n FROM xsl_deposit_addresses').n : 0,
        openWithdrawals: one(`SELECT COUNT(*) AS n FROM ${T.ledger} WHERE direction='withdrawal' AND status IN ('reserved','in_flight','failed')`).n,
      },
      settings: scrupleMode ? {
        network: config.SCRUPLE.network,
        depositConfirmations: config.SCRUPLE.depositConfirmations,
        withdrawalConfirmations: config.SCRUPLE.withdrawalConfirmations,
        withdrawalFeeGrains: config.SCRUPLE.withdrawalFeeGrains,
        minWithdrawalGrains: config.SCRUPLE.minWithdrawalGrains,
        maxWithdrawalGrains: config.SCRUPLE.maxWithdrawalGrains,
        hotWalletCapGrains: config.SCRUPLE.hotWalletCapGrains,
        instantDeposits: config.SCRUPLE.instantDeposits,
        // Unset limits fall back to the hot-wallet cap (see config.js).
        // 0 = no limit.
        instantDepositMaxGrains: config.SCRUPLE.instantDepositMaxGrains || config.SCRUPLE.instantExposureCapGrains || config.SCRUPLE.hotWalletCapGrains,
        instantExposureCapGrains: config.SCRUPLE.instantExposureCapGrains || config.SCRUPLE.hotWalletCapGrains,
      } : null,
      // Deposits credited before they confirmed and not yet buried.
      instantCredits: scrupleMode ? all('SELECT coin_key, txid, user_id, amount, credited_at, missing_since, reclaimed FROM xsl_instant_credits ORDER BY credited_at DESC') : [],
      deposits: all(`SELECT id, user_id, amount_sats, payment_hash, status, created_at, settled_at FROM ${T.ledger}
        WHERE direction='deposit' ORDER BY id DESC LIMIT 50`),
      withdrawals: scrupleMode
        ? all(`SELECT l.id, l.user_id, l.amount_sats, l.status, l.created_at, l.settled_at,
            w.address, w.net_grains, w.fee_charge_grains, w.network_fee_grains, w.txid, w.confirmed_height, w.last_error${ecashRef ? ',\n            EXISTS(SELECT 1 FROM xsl_ecash_withdrawals e WHERE e.ledger_id=l.id) AS ecash' : ''}
            FROM ${T.ledger} l LEFT JOIN xsl_withdrawal_txs w ON w.ledger_id=l.id
            WHERE l.direction='withdrawal' ORDER BY l.id DESC LIMIT 50`)
        : all(`SELECT id, user_id, amount_sats, status, created_at, settled_at FROM ${T.ledger} WHERE direction='withdrawal' ORDER BY id DESC LIMIT 50`),
    };
    res.set('Cache-Control', 'no-store').json(money);
  } catch (error) {
    console.error('[API] Error building money view:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/accounts — every player who has ever held money here, with
 * what they hold now and what has gone in and out.
 */
router.get('/accounts', (req, res) => {
  try {
    const T = db.MONEY_TABLES;
    const stacks = liveTableStacks();
    const rows = db.db.prepare(`
      SELECT u.user_id AS userId, p.username, p.is_banned AS banned, p.last_seen AS lastSeen, p.hands_played AS handsPlayed,
        COALESCE(c.balance,0) AS balance, COALESCE(d.total,0) AS deposited, COALESCE(d.n,0) AS deposits,
        COALESCE(w.total,0) AS withdrawn, COALESCE(w.n,0) AS withdrawals, COALESCE(o.total,0) AS pendingWithdrawals, a.address AS depositAddress
      FROM (SELECT user_id FROM ${T.credits} UNION SELECT user_id FROM ${T.ledger} UNION SELECT user_id FROM xsl_deposit_addresses) u
      LEFT JOIN players p ON p.user_id=u.user_id
      LEFT JOIN (SELECT user_id, SUM(amount_sats) AS balance FROM ${T.credits} GROUP BY user_id) c ON c.user_id=u.user_id
      LEFT JOIN (SELECT user_id, SUM(amount_sats) AS total, COUNT(*) AS n FROM ${T.ledger}
        WHERE direction='deposit' AND status IN ('settled','settled_unseated','credited','withdrawn','refund_pending','amount_mismatch') GROUP BY user_id) d ON d.user_id=u.user_id
      LEFT JOIN (SELECT user_id, SUM(amount_sats) AS total, COUNT(*) AS n FROM ${T.ledger}
        WHERE direction='withdrawal' AND status='succeeded' GROUP BY user_id) w ON w.user_id=u.user_id
      LEFT JOIN (SELECT user_id, SUM(amount_sats) AS total FROM ${T.ledger}
        WHERE direction='withdrawal' AND status IN ('reserved','in_flight','failed') GROUP BY user_id) o ON o.user_id=u.user_id
      LEFT JOIN xsl_deposit_addresses a ON a.user_id=u.user_id`).all();
    const seen = new Set(rows.map(r => r.userId));
    // Someone seated with chips but no other record yet still belongs on the list.
    for (const userId of stacks.keys()) if (!seen.has(userId)) rows.push({ userId, username: null, banned: 0, lastSeen: null, handsPlayed: 0,
      balance: 0, deposited: 0, deposits: 0, withdrawn: 0, withdrawals: 0, pendingWithdrawals: 0, depositAddress: null });
    const accounts = rows.map(r => {
      const atTables = stacks.get(r.userId)?.total || 0;
      return { ...r, banned: !!r.banned, atTables, tables: stacks.get(r.userId)?.tables || [],
        // Everything the site owes this player right now.
        owed: r.balance + atTables + r.pendingWithdrawals,
        // What they are up or down: what they hold and took out, less what they put in.
        net: r.balance + atTables + r.pendingWithdrawals + r.withdrawn - r.deposited };
    }).sort((a, b) => b.owed - a.owed || (b.lastSeen || 0) - (a.lastSeen || 0));
    res.set('Cache-Control', 'no-store').json({ currency: config.MONEY_CURRENCY || 'sats', accounts });
  } catch (error) {
    console.error('[API] Error listing accounts:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/accounts/:userId — one player's money history.
 */
router.get('/accounts/:userId', (req, res) => {
  try {
    const userId = String(req.params.userId || '');
    if (!/^[0-9a-f]{64}$/.test(userId)) return res.status(400).json({ success: false, error: 'Invalid player id' });
    const T = db.MONEY_TABLES;
    const scrupleMode = !!config.SCRUPLE_ENABLED;
    res.set('Cache-Control', 'no-store').json({
      userId, currency: config.MONEY_CURRENCY || 'sats',
      player: db.db.prepare('SELECT user_id, username, hands_played, hands_won, is_banned AS banned, first_seen, last_seen FROM players WHERE user_id=?').get(userId) || null,
      balance: db.getAccountBalanceReadOnly ? db.getAccountBalanceReadOnly(userId)
        : db.db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS t FROM ${T.credits} WHERE user_id=?`).get(userId).t,
      tables: liveTableStacks().get(userId)?.tables || [],
      depositAddress: scrupleMode ? (db.db.prepare('SELECT address FROM xsl_deposit_addresses WHERE user_id=?').get(userId)?.address || null) : null,
      transfers: db.db.prepare(`SELECT kind, table_id, amount_sats, created_at FROM ${T.transfers} WHERE user_id=? ORDER BY id DESC LIMIT 200`).all(userId),
      ledger: scrupleMode
        ? db.db.prepare(`SELECT l.id, l.direction, l.amount_sats, l.status, l.payment_hash, l.created_at, l.settled_at, w.address, w.txid, w.net_grains, w.last_error
            FROM ${T.ledger} l LEFT JOIN xsl_withdrawal_txs w ON w.ledger_id=l.id WHERE l.user_id=? ORDER BY l.id DESC LIMIT 200`).all(userId)
        : db.db.prepare(`SELECT id, direction, amount_sats, status, created_at, settled_at FROM ${T.ledger} WHERE user_id=? ORDER BY id DESC LIMIT 200`).all(userId),
    });
  } catch (error) {
    console.error('[API] Error loading account:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/site — is the site open, or behind the construction screen?
 * POST /api/admin/site { closed: true|false } — the owner's switch.
 * POST /api/admin/site { mode: 'open'|'friends'|'closed' } — the same switch
 * with the setting in between: construction screen at the front door, the
 * table addresses working for whoever has the link.
 * Closing is refused while anyone is seated: their chips are at the table.
 */
const seatedPlayers = () => {
  let seated = 0;
  if (gamesRef) for (const game of gamesRef.values()) seated += game.players.filter(Boolean).length;
  return seated;
};
router.get('/site', (req, res) => {
  res.json({ success: true, closed: siteStatus.isClosed(), mode: siteStatus.mode(), since: siteStatus.since(), seatedPlayers: seatedPlayers() });
});
router.post('/site', (req, res) => {
  try {
    const asked = req.body?.mode;
    if (asked !== undefined && !siteStatus.MODES.includes(asked)) return res.status(400).json({ success: false, error: 'mode must be open, friends or closed' });
    if (asked === undefined && typeof req.body?.closed !== 'boolean') return res.status(400).json({ success: false, error: 'closed must be true or false' });
    const mode = asked ?? (req.body.closed ? 'closed' : 'open');
    const closed = mode === 'closed';
    if (closed && seatedPlayers() > 0) return res.status(409).json({ success: false, error: 'Players are seated. Close the site once the table is empty.' });
    const changed = siteStatus.setMode(mode);
    if (changed) console.warn(`[Admin] The site was ${closed ? 'CLOSED for construction' : mode === 'friends' ? 'set to FRIENDS ONLY (front door closed, table addresses open)' : 'REOPENED'} by the operator`);
    res.json({ success: true, closed: siteStatus.isClosed(), mode: siteStatus.mode(), since: siteStatus.since(), changed });
  } catch (error) {
    console.error('[API] Error changing site status:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/breaker/reset — resume payments after the circuit breaker
 * tripped. The operator's decision alone: the server never clears it itself.
 */
router.post('/breaker/reset', (req, res) => {
  try {
    if (!paymentsRef) return res.status(503).json({ success: false, error: 'The cashier is not running' });
    const before = paymentsRef.breakerState();
    paymentsRef.resetBreaker();
    console.warn(`[Admin] Circuit breaker reset by the operator (was: ${before.tripped ? before.reason : 'not tripped'})`);
    res.json({ success: true, was: before, now: paymentsRef.breakerState() });
  } catch (error) {
    console.error('[API] Error resetting breaker:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/house/ecash-withdrawal — the owner takes spare house money
 * out as an ecash note. Never more than the spare, less the fee reserve; the
 * ecash service decides and records it. { amount, requestId } → the note.
 * The note is money: it is returned to the admin page and never logged.
 */
router.post('/house/ecash-withdrawal', async (req, res) => {
  try {
    if (!ecashRef) return res.status(503).json({ success: false, error: 'Ecash is not running on this site' });
    const withdrawal = await ecashRef.requestHouseWithdrawal({ amount: req.body?.amount, requestId: req.body?.requestId });
    res.set('Cache-Control', 'no-store').json({ success: true, withdrawal });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/ecash/cancel-waiting — release an ecash withdrawal that is
 * waiting because the house ecash wallet is short. Nothing was sent for it; the
 * amount goes back to the player's own account. { id } is the withdrawal's number.
 */
router.post('/ecash/cancel-waiting', async (req, res) => {
  try {
    if (!ecashRef) return res.status(503).json({ success: false, error: 'Ecash is not running on this site' });
    const withdrawal = await ecashRef.cancelWaitingWithdrawal(req.body?.id);
    console.warn(`[Admin] Waiting ecash withdrawal ${Number(req.body?.id)} released by the operator: ${withdrawal.amountGrains} grains back to its player`);
    res.json({ success: true, withdrawal: { status: withdrawal.status, amountGrains: withdrawal.amountGrains } });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/house/ecash-note — show an uncollected owner note again.
 */
router.post('/house/ecash-note', (req, res) => {
  try {
    if (!ecashRef) return res.status(503).json({ success: false, error: 'Ecash is not running on this site' });
    res.set('Cache-Control', 'no-store').json({ success: true, withdrawal: ecashRef.houseNote(req.body?.requestId) });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/ban-ip — ban an IP address directly
 */
router.post('/ban-ip', validateBody(schemas.adminBanIp), (req, res) => {
  try {
    const { ipAddress, reason } = req.body;
    db.banIp(ipAddress, reason, 'admin');
    res.json({ success: true, message: `IP ${ipAddress} banned` });
  } catch (error) {
    console.error('[API] Error banning IP:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/unban-ip — unban an IP address
 */
router.post('/unban-ip', validateBody(schemas.adminUnbanIp), (req, res) => {
  try {
    const { ipAddress } = req.body;
    db.unbanIp(ipAddress);
    res.json({ success: true, message: `IP ${ipAddress} unbanned` });
  } catch (error) {
    console.error('[API] Error unbanning IP:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/ip-bans — all banned IPs
 */
router.get('/ip-bans', (req, res) => {
  try {
    const bans = db.getBannedIps();
    res.json(bans);
  } catch (error) {
    console.error('[API] Error fetching IP bans:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

module.exports = router;
