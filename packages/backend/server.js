/**
 * SatoshiStacks Poker — Main Server
 * Slim orchestrator: sets up Express, Socket.IO, mounts routes & socket handlers.
 */

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const helmet = require('helmet');
const { Server } = require('socket.io');

const config = require('./config');
const db = require('./database');
const nostr = require('./services/nostr');
const PokerGame = require('./poker-game');
const apiRoutes = require('./routes/api');
const { createHandShareRoutes } = require('./routes/hand-share');
const adminRoutes = require('./routes/admin');
const authRoutes = require('./routes/auth');
const { createProfileRoutes, nip05Lookup } = require('./routes/profile');
const {createLightningAddressHandler} = require('./services/lightning-address');
const socketHandlers = require('./socket-handlers');
const { createLightning } = require('./services/lightning');
const { createPayments } = require('./services/payments');
const { createScrupleNode } = require('./services/scruple-node');
const { settleRetiredSnapshot } = require('./services/retired-tables');
const siteStatus = require('./services/site-status');
const { createScrupleTeller } = require('./services/scruple-teller');
const { createScruplePayments } = require('./services/scruple-payments');
const { createNoChain } = require('./services/scruple-no-chain');
const { createScrupleEcash } = require('./services/scruple-ecash');
const { createScrupleEcashPayments } = require('./services/scruple-ecash-payments');
const { createAlerts, createReadinessWatch, channelsFromConfig } = require('./services/alerts');
const { authenticatedSocketId } = require('./socket-session');

// ==================== EXPRESS & SOCKET.IO SETUP ====================

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: config.CORS_ORIGIN === '*' ? '*' : config.CORS_ORIGIN.split(','),
    methods: ['GET', 'POST']
  }
});

// ==================== SHARED STATE ====================

const games = new Map();              // tableId -> PokerGame
const userSockets = new Map();        // userId -> socket.id
const socketUsers = new Map();        // socket.id -> { userId, tableId, seatIndex }
const observerSockets = new Map();    // socket.id -> { observerName, tableId }
const waitlists = new Map();          // tableId -> [{ socketId, userId, observerName, offeredAt }]

// ==================== BROADCAST HELPER ====================

function broadcastGameState(tableId) {
  const game = games.get(tableId);
  if (!game) return;

  // Count observers for this table
  let observerCount = 0;
  for (const [, obs] of observerSockets) {
    if (obs.tableId === tableId) observerCount++;
  }

  // Waitlist info
  const waitlist = waitlists.get(tableId) || [];
  const waitlistCount = waitlist.length;

  // Pre-fetch badges for all seated players
  const badgeMap = new Map();
  for (const p of game.players) {
    if (p) {
      const badges = db.getPlayerBadges(p.userId);
      badgeMap.set(p.userId, badges.map(b => b.badge_id));
    }
  }

  function addBadgesToState(state) {
    for (const p of state.players) {
      if (p) {
        p.badges = badgeMap.get(p.userId) || [];
      }
    }
    state.observerCount = observerCount;
    state.waitlistCount = waitlistCount;
    return state;
  }

  // Send personalized state to each seated player
  game.players.forEach((player) => {
    if (!player) return;
    const socketId = authenticatedSocketId(io, userSockets, player.userId);
    if (!socketId) return;
    io.to(socketId).emit('game-state', addBadgesToState(game.getGameState(player.userId)));
  });

  // Send observer/spectator state (personalized with waitlist position)
  const baseObserverState = addBadgesToState(game.getGameState(null));
  for (const [socketId, obs] of observerSockets) {
    if (obs.tableId === tableId) {
      const wlIdx = waitlist.findIndex(w => w.socketId === socketId);
      if (wlIdx >= 0) {
        // Clone and add personal waitlist position
        const personalState = { ...baseObserverState, waitlistPosition: wlIdx + 1 };
        io.to(socketId).emit('game-state', personalState);
      } else {
        io.to(socketId).emit('game-state', baseObserverState);
      }
    }
  }
}

// ==================== MIDDLEWARE & ROUTES ====================

// NIP-05 identifier (must be before static middleware)
app.get('/.well-known/nostr.json', nip05Lookup);
app.get('/.well-known/lnurlp/:name', createLightningAddressHandler());

// Security headers (helmet) — required dependency
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // Every script, style and font is served from this site: no CDN can
      // change the code that handles sessions, keys and withdrawals.
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      connectSrc: ["'self'", "wss:", "ws:"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
    }
  }
}));
console.log('[Server] Helmet security headers enabled');

// Static files & JSON parsing
const frontendDir = path.join(__dirname, '../../packages/frontend');
// While the owner has the site closed, every page address shows the
// "under construction" screen instead of a table. The admin page, the health
// check, Nostr name lookups and the files the screen needs stay reachable.
const constructionPage = fs.readFileSync(path.join(frontendDir, 'under-construction.html'), 'utf8');
const pageAddresses = new Set(['/', '/index.html',
  ...Object.values(config.TABLE_CONFIGS).map(t => t.route), ...Object.values(config.RETIRED_TABLES).map(t => t.route)]);
// "Friends" setting: only the front door keeps the screen; the table addresses
// below work for whoever has been given the link.
app.get(['/', '/index.html'], (req, res, next) => {
  if (!siteStatus.frontDoorClosed()) return next();
  res.set('Cache-Control', 'no-store');
  res.type('html').send(constructionPage);
});
app.get([...pageAddresses], (req, res, next) => {
  if (!siteStatus.isClosed()) return next();
  res.set('Cache-Control', 'no-store');
  res.type('html').send(constructionPage);
});
// Pages that are open when the site closes are told at once: an idle one
// reloads itself onto the construction screen (see handleServerVersion in app.js).
siteStatus.onChange(() => io.emit('server-version', { version: siteStatus.pageVersion(config.RELEASE_VERSION) }));
// The construction screen asks this now and then, and leaves when the site is open again.
app.get('/api/site-status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ open: !siteStatus.isClosed(), frontDoorOpen: !siteStatus.frontDoorClosed() });
});
// On the Scruple site the front door is the Scruple table.
if (config.SCRUPLE_ENABLED) {
  app.get('/', (req, res) => res.redirect(302, config.TABLE_CONFIGS[config.DEFAULT_TABLE].route));
}
app.use(express.static(frontendDir));
app.use(express.json({ limit: '16kb' }));

// The address of a retired table goes to the table that replaced it.
for (const retired of Object.values(config.RETIRED_TABLES)) {
  app.get(retired.route, (req, res) => res.redirect(302, config.TABLE_CONFIGS[retired.successor].route));
}

// Table routes — all serve the same SPA, JS reads URL to determine table
const TABLE_ROUTES = Object.values(config.TABLE_CONFIGS).map(t => t.route);
// On a Scruple site the page is served with the old name crossed out: the
// slashed logo and a body class the stylesheet and script key off. The file on
// disk, and the page in Lightning or play-money mode, stay as they were. The
// browser tab is left alone: its icon and title stay the original Satoshi Stacks.
// Every table page carries the version of the code that served it, and is
// never reused from a browser's cache without asking the server first.
const stampedPage = fs.readFileSync(path.join(frontendDir, 'index.html'), 'utf8')
  .replace('</head>', `<meta name="app-version" content="${config.RELEASE_VERSION}">\n</head>`);
const scruplePage = config.SCRUPLE_ENABLED ? stampedPage
  .replace('<body class="poker-app">', '<body class="poker-app brand-scruple">')
  .replaceAll('/img/table-wordmark.svg?v=7', '/img/scruple-wordmark.svg?v=2')
  .replaceAll('alt="Satoshi Stacks"', 'alt="Scruple Stacks, formerly Satoshi Stacks"')
  .replace('aria-label="Satoshi Stacks home"', 'aria-label="Scruple Stacks home"')
  .replace('aria-label="Satoshi Stacks table artwork"', 'aria-label="Scruple Stacks table artwork"') : null;
TABLE_ROUTES.forEach(route => {
  app.get(route, (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.type('html').send(scruplePage || stampedPage);
  });
});

// Health check
app.get('/health', (req, res) => {
  const ready = !(config.REALMONEY_ENABLED || config.SCRUPLE_ENABLED) || walletReady;
  res.status(ready ? 200 : 503).json({ ok: ready, uptime: process.uptime(), tables: games.size, walletReady });
});

// Live table status API
app.get('/api/tables', (req, res) => {
  const tables = Object.values(config.TABLE_CONFIGS).map(tc => {
    const game = games.get(tc.id);
    let observerCount = 0;
    for (const [, obs] of observerSockets) {
      if (obs.tableId === tc.id) observerCount++;
    }
    return {
      ...tc,
      realMoney: config.isRealMoney(tc.id),
      depositsEnabled: config.isRealMoney(tc.id) && !!payments?.depositsEnabled(),
      playerCount: game ? game.players.filter(p => p !== null).length : 0,
      observerCount,
      handInProgress: game ? game.handInProgress : false,
    };
  });
  res.json({ success: true, tables });
});

// Mount route modules
// A player posting one of their own hands to Nostr (never automatic).
app.use('/api/my/hands', createHandShareRoutes());
app.use('/api', apiRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/profile', createProfileRoutes({
  // A username is paid for from the account balance, in the site's own money:
  // sats on the bitcoin site, grains (deposited as ecash) on the Scruple site.
  canPurchase: () => (config.REALMONEY_ENABLED || config.SCRUPLE_ENABLED) && walletReady && !!payments && !payments.breakerState().tripped,
  purchasesOffered: () => true,
  onUpdate(pubkey, profile) {
  const name = profile.display_name || profile.name || pubkey.slice(0,12);
  for (const [tableId, game] of games) {
    const player = game.players.find(p => p?.userId === pubkey);
    if (player) {
      Object.assign(player, {username:name,nostrName:name,nostrPicture:profile.picture || null,lud16:profile.lud16 || null});
      broadcastGameState(tableId);
    }
  }
  for (const [socketId, observer] of observerSockets) {
    if (observer.userId === pubkey) {
      Object.assign(observer,{observerName:name,nostrName:name,nostrPicture:profile.picture || null});
      io.to(socketId).emit('profile-updated',{name,picture:profile.picture || null,lud16:profile.lud16 || null});
    }
  }
  for (const entries of waitlists.values()) for (const entry of entries) if (entry.userId === pubkey) entry.observerName = name;
  const socketId = userSockets.get(pubkey);
  if (socketId) io.to(socketId).emit('profile-updated',{name,picture:profile.picture || null,lud16:profile.lud16 || null});
} }));

// Admin dashboard HTML
// The page itself holds no data: everything it shows comes from /api/admin,
// which answers only to the admin token. It is not linked from the site and
// asks search engines to stay away.
app.get('/admin', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow').set('Cache-Control', 'no-store');
  res.sendFile(__dirname + '/admin.html');
});
// The dashboard script is a separate file: the CSP forbids inline scripts.
app.get('/admin.js', (req, res) => {
  res.type('application/javascript').sendFile(__dirname + '/admin-dashboard.js');
});

// Global error handler — prevents leaking stack traces to clients
app.use((err, req, res, _next) => {
  console.error('[Server] Unhandled route error:', err);
  res.status(500).json({ success: false, error: 'Internal server error' });
});

// Give route modules access to shared state
adminRoutes.setGames(games);
const sharedContext = { games, userSockets, io, broadcastGameState };
authRoutes.setContext(sharedContext);

// ==================== CRASH RECOVERY ====================
// Restore in-progress hands from snapshots (survives server restart)

function recoverInProgressHands() {
  try {
    const snapshots = db.getAllHandSnapshots();
    if (snapshots.length === 0) {
      console.log('[Recovery] No in-progress hands to recover');
      return;
    }

    let restored = 0;
    for (const { table_id, hand_id, snapshot } of snapshots) {
      try {
        // A table that has been retired is not brought back: whatever its
        // saved state holds for players is returned to their accounts.
        if (!Object.hasOwn(config.TABLE_CONFIGS, table_id)) {
          const returned = settleRetiredSnapshot({ db, config, tableId: table_id, snapshot });
          console.log(`[Recovery] Table ${table_id} is retired: ${returned.length} stack(s) returned to accounts${returned.map(r => ` (${r.userId.slice(0, 8)}… ${r.amount})`).join('')}; saved state removed`);
          continue;
        }
        const game = PokerGame.deserializeState(snapshot, { expectedRealMoney: config.isRealMoney(table_id) });
        // The rake is a setting, not part of a hand: the current one applies.
        game.rakeBps = config.tableRake(table_id).bps;
        game.rakeCap = config.tableRake(table_id).cap;
        walletHandlers.wireGame(table_id, game);
        for (const player of game.players) {
          if (!player) continue;
          player.disconnected = true;
          player.sittingOutNextHand = true;
          if (!game.handInProgress) player.sittingOut = true;
          // Reconnecting into a seat that is not sitting out cancels this clock
          // (see setDisconnected); seats nobody returns to are still released.
          game.startSitOutKickTimer(player.userId);
        }
        games.set(table_id, game);
        restored++;

        // Resume interrupted timers. The snapshot doesn't serialize the
        // timeouts themselves — just the game-state that tells us which one
        // was running.
        if (game.handInProgress) {
          if (game.phase === 'showdown') {
            // Dramatic runout was mid-flight. Either resume dealing remaining
            // streets or finish the hand if all cards are already out.
            if (game.communityCards.length < 5) {
              console.log(`[Recovery] Resuming dramatic runout on ${table_id} (${game.communityCards.length}/5 community cards dealt)`);
              game.dramaticRunOut();
            } else {
              console.log(`[Recovery] Finishing stalled showdown on ${table_id}`);
              setTimeout(() => { try { game.endHand(); } catch (e) { console.error('[Recovery] endHand failed:', e.message); } }, 500);
            }
          } else if (game.currentPlayerIndex >= 0) {
            game.startActionTimer();
          }
        }

        console.log(`[Recovery] Restored hand ${hand_id} on table ${table_id} (phase: ${game.phase}, players: ${game.players.filter(p => p).length})`);
      } catch (e) {
        console.error(`[Recovery] Failed to restore hand on table ${table_id}:`, e.message);
        // Preserve evidence and liabilities. Never discard a funded snapshot.
        throw e;
      }
    }

    console.log(`[Recovery] Restored ${restored} table(s) from saved state`);
  } catch (e) {
    console.error('[Recovery] Crash recovery failed:', e.message);
    process.exit(1);
  }
}

// ==================== SEED TABLE CONFIGS ====================
// Ensure all configured tables exist in the database
for (const [id, tc] of Object.entries(config.TABLE_CONFIGS)) {
  db.upsertTable(id, tc.name, tc.smallBlind, tc.bigBlind);
}
console.log(`[Server] Seeded ${Object.keys(config.TABLE_CONFIGS).length} table configs`);

// ==================== WEBSOCKET HANDLERS ====================

// Lightning real-money services. `payments` stays null on a play-money node, so
// socket handlers reach it lazily via the getter (it's set below only when the
// REALMONEY_ENABLED master switch is on).
let lightning = null;
let payments = null;
let accountPayments = null;
let walletReady = false;
// Scruple ecash at the cashier. Stays null unless SCRUPLE_ECASH_ENABLED.
let ecashPayments = null;
// Resolved once the server may start taking connections (see START below).
let mayStart = Promise.resolve();

const walletHandlers = socketHandlers.setup(
  io, games, userSockets, socketUsers, observerSockets, broadcastGameState, waitlists,
  () => payments,
  () => accountPayments,
  () => ecashPayments,
);
recoverInProgressHands();

// ==================== LIGHTNING REAL-MONEY WIRING ====================
// Total sats currently represented as real-money stacks/pots across all tables.
function liveStacksTotal() {
  let total = 0;
  for (const [tableId, game] of games) {
    if (!config.isRealMoney(tableId)) continue;
    for (const p of game.players) {
      if (p) total += (p.stack || 0) + (p.currentBet || 0);
    }
    total += game.pot || 0;
  }
  return total;
}

if (!config.SCRUPLE_ENABLED && db.MONEY_PREFIX) {
  console.error('FATAL: the database opened the Scruple ledger but SCRUPLE_ENABLED is not true.');
  process.exit(1);
}
if (config.REALMONEY_ENABLED) {
  const alerts = createAlerts({ channels: channelsFromConfig(config) });
  if (alerts.channelNames().length === 0) {
    console.error('[Alerts] WARNING: real-money mode is on but no alert channel is configured. Set ALERT_NTFY_URL or ALERT_NOSTR_NPUB so wallet problems reach the operator.');
  } else {
    console.log(`[Alerts] Wallet alerts go to: ${alerts.channelNames().join(', ')}`);
  }
  const reportWalletReady = createReadinessWatch({ send: alerts.send });
  lightning = createLightning(config.LIGHTNING);
  const connectedPayments = createPayments({
    lnd: lightning,
    db,
    config,
    getGame: (id) => games.get(id),
    liveStacksTotal,
    onDeposit: (row) => walletHandlers.accountDepositConfirmed(row),
    onRefund: (row) => walletHandlers.refundToPlayer(row),
    alert: (m) => { alerts.send(m); },
  });
  accountPayments = connectedPayments;
  let subscription = null;
  let maintenanceRunning = false;
  async function maintainWallet() {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    try {
      await lightning.connect();
      if (!subscription) {
        const stream = lightning.subscribeInvoices(s => connectedPayments.creditDeposit(s.paymentHash, s.amountSats));
        subscription = stream;
        stream.on('error', error => {
          if (subscription !== stream) return;
          console.error('[Wallet] Invoice stream failed:', error.message);
          stream.removeAllListeners('invoice_updated');
          subscription = null;
          stream.cancel?.();
          walletReady = false;
          payments = null;
        });
      }
      await connectedPayments.reconcilePending();
      const solvency = await connectedPayments.solvencyCheck();
      const books = connectedPayments.booksCheck();
      walletReady = solvency.ok && books.ok;
      payments = walletReady ? connectedPayments : null;
      adminRoutes.setPayments(connectedPayments);
      if (walletReady) connectedPayments.releaseUnseatedDeposits();
      reportWalletReady(walletReady, solvency.reason || (books.ok ? null : books.reason) || connectedPayments.breakerState().reason);
    } catch (error) {
      walletReady = false;
      payments = null;
      console.error('[Wallet] Not ready:', error.message);
      reportWalletReady(false, error.message);
    } finally { maintenanceRunning = false; }
  }
  maintainWallet();
  setInterval(maintainWallet, 15000).unref();
}

// ==================== SCRUPLE REAL-MONEY WIRING ====================
// Same roles as above, over the Scruple chain: `accountPayments` always exists
// (balances, returning a stack), `payments` only while the node, the hot wallet
// and the books all check out.
if (config.SCRUPLE_ENABLED) {
  // The database chose its ledger when it loaded. It must be the grains one.
  if (db.MONEY_PREFIX !== 'xsl_') {
    console.error('FATAL: SCRUPLE_ENABLED=true but the database opened the Lightning ledger. Load config before the database.');
    process.exit(1);
  }
  const alerts = createAlerts({ channels: channelsFromConfig(config) });
  if (alerts.channelNames().length === 0) {
    console.error('[Alerts] WARNING: Scruple real-money mode is on but no alert channel is configured. Set ALERT_NTFY_URL or ALERT_NOSTR_NPUB so wallet problems reach the operator.');
  } else {
    console.log(`[Alerts] Wallet alerts go to: ${alerts.channelNames().join(', ')}`);
  }
  const reportWalletReady = createReadinessWatch({ send: alerts.send });
  const S = config.SCRUPLE;
  // With the on-chain rail switched off there is no node and no hot wallet:
  // the payments service is shown an empty chain and ecash is the only rail.
  const chain = config.SCRUPLE_ONCHAIN_ENABLED ? {
    node: createScrupleNode({ rpc: S.rpc, cookieFile: S.cookieFile, timeoutMs: S.rpcTimeoutMs }),
    teller: createScrupleTeller({ tellerPath: S.tellerPath, walletPath: S.walletPath, rpc: S.rpc,
      cookieFile: S.cookieFile, network: S.network, timeoutMs: S.tellerTimeoutMs }),
  } : createNoChain({ network: S.network });
  if (!config.SCRUPLE_ONCHAIN_ENABLED) console.log('[Scruple] On-chain deposits and withdrawals are switched off on this instance (SCRUPLE_ONCHAIN_ENABLED=false).');
  const scruplePayments = createScruplePayments({
    node: chain.node,
    teller: chain.teller,
    // The house ecash wallet backs players' balances beside the hot wallet.
    ...(config.SCRUPLE_ECASH_ENABLED ? { ecash: { walletGrains: () => ecashPayments.walletGrains(), owns: (id) => ecashPayments.owns(id) } } : {}),
    db,
    config,
    getGame: (id) => games.get(id),
    liveStacksTotal,
    onDeposit: (row) => walletHandlers.accountDepositConfirmed(row),
    onRefund: (row) => walletHandlers.refundToPlayer(row),
    onWithdrawalUpdate: (userId, status) => walletHandlers.withdrawalUpdated(userId, status),
    alert: (m) => { alerts.send(m); },
  });
  accountPayments = scruplePayments;
  adminRoutes.setPayments(scruplePayments);
  if (config.SCRUPLE_ECASH_ENABLED) {
    const C = config.SCRUPLE_ECASH;
    ecashPayments = createScrupleEcashPayments({
      ecash: createScrupleEcash({ tellerPath: C.tellerPath, walletDir: C.walletDir, mintUrl: C.mintUrl,
        federationId: C.federationId, network: S.network, timeoutMs: C.tellerTimeoutMs }),
      db,
      config,
      base: scruplePayments,
      onDeposit: (row) => walletHandlers.accountDepositConfirmed(row),
      onRefund: (row) => walletHandlers.refundToPlayer(row),
      onWithdrawalUpdate: (userId, status) => walletHandlers.ecashUpdated(userId, status),
      alert: (m) => { alerts.send(m); },
    });
    adminRoutes.setEcash(ecashPayments);
    // Start-up guard: ecash from another network or another mint must never be credited here.
    // The mint itself is asked what it is, and the server does not start taking
    // connections unless its network and federation are the ones configured.
    mayStart = ecashPayments.verifyMint().then((info) => {
      console.log(`[Ecash] Mint verified: ${info.network}, federation ${info.federationId.slice(0, 12)}…, ${info.threshold} of ${info.guardiansTotal} guardians, swap fee ${info.swapFeeGrains} grain(s).`);
    }, (error) => {
      console.error(`FATAL: SCRUPLE_ECASH_ENABLED=true but the mint could not be verified: ${error.message}. Refusing to start.`);
      process.exit(1);
    });
  }
  let maintenanceRunning = false;
  let failedPasses = 0;
  let lastEcashPass = 0;
  async function maintainScrupleWallet() {
    if (maintenanceRunning) return;
    maintenanceRunning = true;
    try {
      // Ecash first: the books below count the house ecash wallet as read here.
      // Each ecash pass asks the mint several questions, so it runs on its own,
      // slower clock; in between, the books use the balance as last read.
      if (ecashPayments && Date.now() - lastEcashPass >= config.SCRUPLE_ECASH.pollMs) {
        await ecashPayments.maintain();
        lastEcashPass = Date.now();
      }
      const status = await scruplePayments.maintain();
      failedPasses = 0;
      walletReady = status.ok;
      payments = walletReady ? scruplePayments : null;
      reportWalletReady(walletReady, status.reason);
    } catch (error) {
      // One missed pass (a slow reply from the node) does not close the
      // cashier; a second in a row does. Nothing is paid without the node.
      failedPasses++;
      if (failedPasses >= 2 || !walletReady) {
        walletReady = false;
        payments = null;
      }
      console.error('[Scruple] Not ready:', error.message);
      reportWalletReady(false, error.message);
    } finally { maintenanceRunning = false; }
  }
  mayStart.then(() => {
    maintainScrupleWallet();
    setInterval(maintainScrupleWallet, S.pollMs).unref();
  });
}

// ==================== START ====================

// Reached through nginx only: listening on the loopback address means nobody
// can connect straight to the port and forge the X-Forwarded-For the rate
// limits and bans rely on. Set HOST=0.0.0.0 only behind another trusted proxy.
mayStart.then(() => server.listen(config.PORT, config.HOST, () => {
  console.log(`🃏 SatoshiStacks server running on port ${config.PORT}`);
  console.log(`WebSocket ready for connections`);
  nostr.publishStartupEvents();
}));

// ==================== SHUTDOWN ====================

let isShuttingDown = false;

function flushSnapshots(label) {
  let flushed = 0;
  for (const [tableId, game] of games) {
    try {
      if (game.handInProgress || game.realMoney) {
        game.saveSnapshot();
        flushed++;
      }
    } catch (err) {
      console.error(`[${label}] Snapshot failed for ${tableId}: ${err.message}`);
    }
  }
  if (flushed > 0) console.log(`[${label}] Flushed ${flushed} snapshot(s)`);
}

function shutdown(reason, exitCode) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Shutdown] ${reason}`);

  flushSnapshots('Shutdown');

  try { io.disconnectSockets(true); } catch (e) { /* noop */ }

  const forceExit = setTimeout(() => {
    console.error('[Shutdown] Forced exit after 10s timeout');
    process.exit(exitCode || 1);
  }, 10000);
  forceExit.unref();

  server.close(() => {
    console.log('[Shutdown] HTTP server closed');
    process.exit(exitCode);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM received', 0));
process.on('SIGINT', () => shutdown('SIGINT received', 0));

// Unhandled promise rejection — log but keep running (NOSTR relay failures etc.)
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled promise rejection:', reason);
});

// Uncaught exception — try to persist state before exiting, since the process
// is in an undefined state and staying up risks corrupting further hands.
process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception:', err);
  shutdown('Uncaught exception', 1);
});
