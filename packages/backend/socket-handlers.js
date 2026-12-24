/**
 * WebSocket event handlers — all Socket.IO logic extracted from server.js.
 * Handles join-table, action, leave-table, sit-out, rebuy, disconnect, observer, chat.
 */

const config = require('./config');
const db = require('./database');
const PokerGame = require('./poker-game');
const nostr = require('./services/nostr');
const { authenticatedSocketId, clientAddress, networkKey } = require('./socket-session');
const SAME_NETWORK_MESSAGE = 'Someone on your network is already seated at this table. Only one seat per network is allowed.';
const { accountState } = require('./services/account-state');
const siteStatus = require('./services/site-status');

function generateObserverName() {
  const adj = config.OBSERVER_ADJECTIVES[Math.floor(Math.random() * config.OBSERVER_ADJECTIVES.length)];
  const noun = config.OBSERVER_NOUNS[Math.floor(Math.random() * config.OBSERVER_NOUNS.length)];
  const num = Math.floor(Math.random() * 100);
  return `${adj}${noun}${num}`;
}

/**
 * Set up all socket handlers.
 * @param {Server} io - Socket.IO server instance
 * @param {Map} games - tableId -> PokerGame
 * @param {Map} userSockets - userId -> socket.id
 * @param {Map} socketUsers - socket.id -> { userId, tableId, seatIndex }
 * @param {Map} observerSockets - socket.id -> { observerName, tableId }
 * @param {Function} broadcastGameState - broadcasts state to all at a table
 * @param {Map} waitlists - tableId -> [{ socketId, userId, observerName, offeredAt }]
 */
function setup(io, games, userSockets, socketUsers, observerSockets, broadcastGameState, waitlists, getPayments = () => null, getAccountPayments = getPayments, getEcash = () => null) {

  // ==================== WAITLIST HELPER ====================

  function checkWaitlist(tableId) {
    const game = games.get(tableId);
    if (!game) return;
    const wl = waitlists.get(tableId);
    if (!wl || wl.length === 0) return;

    // Count empty seats
    const emptySeats = game.players.filter(p => p === null).length;
    if (emptySeats === 0) return;

    // Only offer to one person at a time (first in queue)
    const first = wl[0];
    if (first.offeredAt) return; // Already offered, waiting for response

    first.offeredAt = Date.now();
    io.to(first.socketId).emit('seat-available', { tableId, timeoutMs: 60000 });
    console.log(`[Waitlist] Offering seat to ${first.observerName} at ${tableId}`);

    // 60-second timeout — skip to next if no response
    setTimeout(() => {
      const currentWl = waitlists.get(tableId);
      if (!currentWl || currentWl.length === 0) return;
      if (currentWl[0].socketId === first.socketId && currentWl[0].offeredAt) {
        console.log(`[Waitlist] ${first.observerName} timed out, moving to next`);
        currentWl.shift();
        broadcastGameState(tableId);
        checkWaitlist(tableId); // Offer to next person
      }
    }, 60000);
  }

  function removeFromWaitlist(socketId, tableId) {
    const wl = waitlists.get(tableId);
    if (!wl) return;
    const idx = wl.findIndex(w => w.socketId === socketId);
    if (idx >= 0) {
      const wasOffered = idx === 0 && wl[idx].offeredAt;
      wl.splice(idx, 1);
      if (wasOffered) checkWaitlist(tableId); // Offer to next
    }
  }

  function ensureGameExists(tableId) {
    if (games.has(tableId)) return;

    const tableConfig = config.TABLE_CONFIGS[tableId];
    if (!tableConfig) return; // Invalid table

    const game = new PokerGame(tableId, {
      smallBlind: tableConfig.smallBlind,
      bigBlind: tableConfig.bigBlind,
      minBuyin: tableConfig.minBuyin,
      maxBuyin: tableConfig.maxBuyin,
      realMoney: config.isRealMoney(tableId),
      rakeBps: config.tableRake(tableId).bps,
      rakeCap: config.tableRake(tableId).cap,
      rakeMinPlayers: config.tableRake(tableId).minPlayers,
    });

    wireGame(tableId, game);
    games.set(tableId, game);
    console.log(`[Server] Created game for table ${tableId}`);
  }

  // Chips a player asked for while in a hand are added the moment it is over.
  function settleTopUps(tableId, game) {
    if (!game.realMoney || game.handInProgress || !game.players.some(p => p?.pendingTopUp)) return;
    let results = [];
    try { results = getPayments()?.settlePendingTopUps?.(tableId) || []; }
    catch (error) { console.error(`[Server] Top-ups at ${tableId} could not be settled:`, error.message); }
    for (const result of results) {
      const socketId = authenticatedSocketId(io, userSockets, result.userId);
      if (socketId) io.to(socketId).emit('account-topup-result', { tableId, ...result, userId: undefined });
    }
  }

  function wireGame(tableId, game) {

    game.onStateChange = () => {
      settleTopUps(tableId, game);
      game.saveSnapshot();
      // Idle kicks and deferred departures also need to release the socket's
      // seat mapping so it continues receiving the public table state.
      for (const [socketId, seated] of socketUsers) {
        if (seated.tableId !== tableId || game.players.some(p => p?.userId === seated.userId)) continue;
        socketUsers.delete(socketId);
        if (userSockets.get(seated.userId) === socketId) userSockets.delete(seated.userId);
        const socket = io.sockets.sockets.get(socketId);
        if (socket) {
          const player = db.getPlayerBySession(socket.data?.sessionToken);
          observerSockets.set(socketId, { tableId, userId: player?.pubkey_hex || null,
            observerName: player?.nostr_name || player?.username || generateObserverName(),
            nostrName: player?.nostr_name || null, nostrPicture: player?.nostr_picture || null });
        }
      }
      console.log(`[Server] Broadcasting state for table ${tableId}`);
      broadcastGameState(tableId);
      checkWaitlist(tableId);
    };

    game.onTimerStart = (playerIndex, baseMs, timeBankInfo) => {
      io.to(`table-${tableId}`).emit('action-timer-start', {
        playerIndex,
        timeoutMs: baseMs,
        timeBankMs: timeBankInfo ? timeBankInfo.timeBankMs : 0,
        isPreflop: timeBankInfo ? timeBankInfo.isPreflop : true
      });
    };

    game.onTimeBankStart = (playerIndex, timeBankMs) => {
      io.to(`table-${tableId}`).emit('time-bank-start', { playerIndex, timeBankMs });
    };

    game.onHandLog = (line, type) => {
      io.to(`table-${tableId}`).emit('hand-log', { line, type });
    };

    game.onDealCards = (userId, line) => {
      const socketId = authenticatedSocketId(io, userSockets, userId);
      if (socketId) {
        io.to(socketId).emit('hand-log', { line, type: 'deal' });
      }
    };

    game.onHandComplete = (userId, historyText, handId) => {
      const socketId = authenticatedSocketId(io, userSockets, userId);
      if (socketId) {
        io.to(socketId).emit('hand-complete', { history: historyText, handId });
      }
    };

    game.onPlayerLeaving = (userId, stack) => {
      // Real-money stacks live in the Lightning ledger, NOT players.current_chips —
      // never write a real-sat stack into the play-money column (keeps the two worlds
      // strictly separate so a play-money bug can't touch real funds).
      if (game.realMoney) {
        db.db.transaction(() => {
          db.creditAccount(userId, tableId, 'table_cashout', stack);
          db.recordTableDeparture(userId, tableId, stack);
        })();
        return;
      }
      try {
        db.updatePlayerLeftAt(userId, stack, tableId);
        console.log(`[Server] Saved departure: ${userId.slice(0, 8)}... with ${stack} chips from ${tableId}`);
      } catch (err) {
        console.error(`[Server] Failed to save departure for ${userId}:`, err.message);
      }
    };

    game.onRebuy = (userId, chips) => {
      try {
        db.db.prepare('UPDATE players SET current_chips = ? WHERE user_id = ?').run(chips, userId);
        console.log(`[Server] Auto-rebuy persisted: ${userId.slice(0, 8)}... → ${chips} chips`);
      } catch (err) {
        console.error(`[Server] Failed to persist rebuy for ${userId}:`, err.message);
      }
    };

    game.onTableMaybeEmpty = () => {
      if (game.players.every(p => p === null)) {
        games.delete(tableId);
        console.log(`Table ${tableId} destroyed (empty after auto-kick)`);
        nostr.scheduleLiveActivityUpdate(tableId, games, true);
      }
    };

    game.onBadgeCheck = (userId, stats) => {
      nostr.checkAndAwardBadges(userId, stats, { userSockets, io, games, broadcastGameState });
    };

  }

  // One disconnect-grace timer per player. A reconnect cancels it, so a later
  // disconnect always receives the full grace period.
  const disconnectGraceTimers = new Map();
  function clearDisconnectGrace(userId) {
    clearTimeout(disconnectGraceTimers.get(userId));
    disconnectGraceTimers.delete(userId);
  }

  // One seat per network at a table: two players behind the same connection
  // can show each other their cards. Each seat remembers the network it was
  // last connected from, so the rule also holds while that player is away.
  const seatNetworks = new Map(); // `${tableId}:${userId}` -> network key
  function seatedOnSameNetwork(tableId, userId, address) {
    const network = config.ONE_SEAT_PER_NETWORK ? networkKey(address) : null;
    if (!network) return null;
    return games.get(tableId)?.players.find(p => p && p.userId !== userId
      && seatNetworks.get(`${tableId}:${p.userId}`) === network) || null;
  }
  function recordSeatNetwork(tableId, userId, address) {
    seatNetworks.set(`${tableId}:${userId}`, networkKey(address));
  }

  function resumeExistingSeat(socket, userId, tableId, displayName) {
    if (socket.data?.watchOnly) return false;
    const game = games.get(tableId);
    const seatIndex = game?.players.findIndex(player => player && player.userId === userId) ?? -1;
    if (seatIndex === -1 || db.isBanned(userId) || db.isIpBanned(clientAddress(socket))) return false;
    // A seated player whose connection moves onto another player's network is
    // not thrown out mid-session (their chips are in play and mobile carriers
    // share addresses), but it is recorded for review.
    const address = clientAddress(socket);
    if (seatedOnSameNetwork(tableId, userId, address)) db.logAction(userId, address, 'same-network-seat-resumed');
    recordSeatNetwork(tableId, userId, address);
    const previousSocket = userSockets.get(userId);
    if (previousSocket && previousSocket !== socket.id) socketUsers.delete(previousSocket);
    observerSockets.delete(socket.id);
    removeFromWaitlist(socket.id, tableId);
    userSockets.set(userId, socket.id);
    socketUsers.set(socket.id, { userId, tableId, seatIndex });
    clearDisconnectGrace(userId);
    // Returning before the hand ends cancels a deferred departure; otherwise the
    // seat they were just handed back would be removed under them moments later.
    if (game.players[seatIndex]._pendingRemoval) game.players[seatIndex]._pendingRemoval = false;
    game.setDisconnected(userId, false);
    socket.join(`table-${tableId}`);
    socket.emit('seat-assigned', { seatIndex, displayName });
    broadcastGameState(tableId);
    return true;
  }

  // ==================== CONNECTION HANDLER ====================

  io.on('connection', (socket) => {
    console.log(`Client connected: ${socket.id}`);
    socket.data ||= {};
    // A page that was loaded before a release keeps its old code. Telling every
    // connection what is running lets a stale page say so and reload.
    socket.emit('server-version', { version: siteStatus.pageVersion(config.RELEASE_VERSION) });
    // Explicit spectator connections remain read-only; viewport and device
    // headers never decide whether an authenticated player can take a seat.
    socket.data.watchOnly = socket.handshake.auth?.watchOnly === true;
    const playEvents = new Set(['join-table', 'join-waitlist', 'waitlist-accept',
      'action', 'sit-back-in', 'sit-out', 'post-blind', 'rebuy', 'buyin-request', 'topup-request']);
    // Reject malformed packets before destructuring event payloads or hashing
    // tokens. A public observer must not be able to crash the process with null.
    const objectEvents = new Set(['observe-table', 'observer-authenticate', 'join-waitlist',
      'leave-waitlist', 'waitlist-accept', 'chat-message', 'join-table', 'action',
      'sit-back-in', 'sit-out', 'post-blind', 'rebuy', 'buyin-request', 'topup-request', 'cashout-request', 'wallet-state-request', 'account-deposit-request', 'table-cashout-request',
      'ecash-deposit-request', 'ecash-cashout-request', 'ecash-cashout-cancel', 'ecash-note-check']);
    // Every connection gets a small allowance of events that refills over time:
    // far more than play needs, far less than a flood. Chat has its own, tighter one.
    const bucket = { tokens: 40, at: Date.now() }, chat = { tokens: 5, at: Date.now() };
    const take = (b, capacity, perSecond) => {
      const t = Date.now();
      b.tokens = Math.min(capacity, b.tokens + (t - b.at) / 1000 * perSecond);
      b.at = t;
      if (b.tokens < 1) return false;
      b.tokens -= 1;
      return true;
    };
    let flooding = 0;
    socket.use(([event, payload], next) => {
      if (!take(bucket, 40, 8) || (event === 'chat-message' && !take(chat, 5, 0.5))) {
        // Said once per burst; a connection that keeps flooding is dropped.
        if (flooding++ === 0) socket.emit('error', { message: 'Too many requests. Slow down.' });
        if (flooding > 200) socket.disconnect(true);
        return;
      }
      flooding = 0;
      // A table id is one of the configured tables, as a plain string. Anything
      // else (an array, an object, a prototype name) is refused before a handler
      // can use it as a map key or create a game for it.
      if (payload && typeof payload === 'object' && payload.tableId !== undefined &&
          (typeof payload.tableId !== 'string' || !Object.hasOwn(config.TABLE_CONFIGS, payload.tableId))) {
        socket.emit('error', { message: 'Invalid table' });
        return;
      }
      if (objectEvents.has(event) && (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          (payload.sessionToken !== undefined && (typeof payload.sessionToken !== 'string' || payload.sessionToken.length > 256)))) {
        socket.emit('error', { message: 'Invalid request payload' });
        return;
      }
      // Closed for construction: nobody sits down, buys in or acts.
      if (siteStatus.isClosed() && playEvents.has(event)) {
        socket.emit('error', { message: siteStatus.CLOSED_MESSAGE });
        return;
      }
      if (socket.data.watchOnly && playEvents.has(event)) {
        socket.emit('error', { message: 'This connection is watch-only. Reconnect to play.' });
        return;
      }
      const seated = socketUsers.get(socket.id);
      if (seated && payload?.sessionToken !== undefined &&
          db.getPlayerBySession(payload.sessionToken)?.pubkey_hex !== seated.userId) {
        socket.emit('auth-error', { message: 'Reconnect before switching accounts.' });
        return;
      }
      if (seated && event === 'observe-table') {
        // Repeated observation must not turn a seated connection into a second
        // observer channel or leave its old seat attached to an anonymous page.
        if (db.getPlayerBySession(payload.sessionToken)?.pubkey_hex !== seated.userId || payload.tableId !== seated.tableId) {
          socket.emit('auth-error', { message: 'Reconnect before changing tables or accounts.' });
          return;
        }
      }
      const actor = seated || (event === 'chat-message' ? observerSockets.get(socket.id) : null);
      if (['action','sit-back-in','sit-out','post-blind','rebuy','leave-table','chat-message'].includes(event) && actor?.userId) {
        const player = db.getPlayerBySession(socket.data.sessionToken);
        if (!player || player.pubkey_hex !== actor.userId) {
          socket.emit('auth-error', { message: 'Session expired or signed out. Sign in again to resume.' });
          return;
        }
      }
      if (seated && ['action','sit-back-in','sit-out','post-blind','rebuy'].includes(event) && payload.tableId !== seated.tableId) {
        socket.emit('error', { message: 'Invalid table for this seat' });
        return;
      }
      next();
    });

    // ==================== OBSERVE ====================

    socket.on('observe-table', ({ tableId, sessionToken, resumeSeat = true }) => {
      // Validate table exists
      if (!config.TABLE_CONFIGS[tableId]) {
        socket.emit('error', { message: 'Invalid table' });
        return;
      }

      let observerName = generateObserverName();
      let userId = null;
      let nostrName = null;
      let nostrPicture = null;

      // Optional authentication for observers
      if (sessionToken) {
        const playerData = db.getPlayerBySession(sessionToken);
        if (playerData) {
          socket.data.sessionToken = sessionToken;
          userId = playerData.pubkey_hex;
          nostrName = playerData.nostr_name;
          nostrPicture = playerData.nostr_picture;
          observerName = nostrName || (playerData.npub ? playerData.npub.slice(0, 12) + '...' : observerName);
          console.log(`[Observer] Authenticated: ${observerName} (${userId.slice(0, 8)}...)`);
        }
        // If session is invalid, silently fall back to anonymous observer
      }

      observerSockets.set(socket.id, { observerName, tableId, userId, nostrName, nostrPicture, resumeSeat });
      socket.join(`table-${tableId}`);
      console.log(`Observer ${observerName} (${socket.id}) watching table ${tableId}`);

      socket.emit('observer-joined', { observerName, userId, nostrName, nostrPicture });

      // Only create game instance for open-mode tables or tables that already have players
      const tc = config.TABLE_CONFIGS[tableId];
      if (tc.mode === 'open' || games.has(tableId)) {
        ensureGameExists(tableId);
      }

      if (userId && resumeSeat !== false && resumeExistingSeat(socket, userId, tableId, observerName)) return;

      // Broadcast updated observer count to all clients
      if (games.has(tableId)) broadcastGameState(tableId);

      // Real-money: if they already paid a buy-in but weren't seated (socket churned
      // while paying in a wallet app), claim it now that they're connected.
      if (userId && config.isRealMoney(tableId)) db.getAccountBalance(userId);
    });

    // Observer authenticates while already watching
    socket.on('observer-authenticate', ({ sessionToken }) => {
      const obs = observerSockets.get(socket.id);
      if (!obs) return;

      if (!sessionToken) return;

      const playerData = db.getPlayerBySession(sessionToken);
      if (!playerData) {
        socket.emit('auth-error', { message: 'Session expired. Please log in again.' });
        return;
      }

      socket.data.sessionToken = sessionToken;
      // Update observer entry with auth info
      obs.userId = playerData.pubkey_hex;
      obs.nostrName = playerData.nostr_name;
      obs.nostrPicture = playerData.nostr_picture;
      obs.observerName = playerData.nostr_name || (playerData.npub ? playerData.npub.slice(0, 12) + '...' : obs.observerName);

      socket.emit('observer-authenticated', {
        observerName: obs.observerName,
        userId: obs.userId,
        nostrName: obs.nostrName,
        nostrPicture: obs.nostrPicture
      });

      console.log(`[Observer] ${obs.observerName} authenticated while observing ${obs.tableId}`);

      if (obs.resumeSeat !== false && resumeExistingSeat(socket, obs.userId, obs.tableId, obs.observerName)) return;

      // Now that we know who they are, claim any settled-but-unseated deposit.
      if (config.isRealMoney(obs.tableId)) db.getAccountBalance(obs.userId);

      // Update waitlist entry if applicable
      const wl = waitlists.get(obs.tableId);
      if (wl) {
        const entry = wl.find(w => w.socketId === socket.id);
        if (entry) {
          entry.userId = obs.userId;
          entry.observerName = obs.observerName;
        }
      }

      if (games.has(obs.tableId)) broadcastGameState(obs.tableId);
    });

    // ==================== WAITLIST ====================

    socket.on('join-waitlist', ({ tableId }) => {
      const obs = observerSockets.get(socket.id);
      if (!obs || obs.tableId !== tableId) return;
      // Only a signed-in player can hold a place in line (and a seat offer).
      if (!obs.userId) { socket.emit('error', { message: 'Sign in to join the waitlist' }); return; }

      if (!waitlists.has(tableId)) waitlists.set(tableId, []);
      const wl = waitlists.get(tableId);

      // Prevent duplicate entries
      if (wl.some(w => w.socketId === socket.id)) return;

      wl.push({
        socketId: socket.id,
        userId: obs.userId || null,
        observerName: obs.observerName,
        offeredAt: null
      });

      console.log(`[Waitlist] ${obs.observerName} joined waitlist for ${tableId} (position ${wl.length})`);
      broadcastGameState(tableId);
    });

    socket.on('leave-waitlist', ({ tableId }) => {
      removeFromWaitlist(socket.id, tableId);
      broadcastGameState(tableId);
    });

    socket.on('waitlist-accept', ({ tableId }) => {
      const wl = waitlists.get(tableId);
      if (!wl || wl.length === 0) return;

      // Only the person who was offered can accept
      if (wl[0].socketId !== socket.id || !wl[0].offeredAt) return;

      // Remove from waitlist
      wl.shift();

      // Tell frontend to show buy-in dialog
      socket.emit('seat-offer-accepted', { tableId });
      broadcastGameState(tableId);
    });

    // ==================== CHAT ====================

    socket.on('chat-message', ({ text }) => {
      if (!text || typeof text !== 'string') return;
      const trimmed = text.trim().slice(0, 120);
      if (!trimmed) return;

      const user = socketUsers.get(socket.id);
      const observer = observerSockets.get(socket.id);

      let senderName, tableId;
      if (user) {
        const game = games.get(user.tableId);
        const player = game?.players?.find(p => p && p.userId === user.userId);
        senderName = player?.nostrName || player?.username || 'Unknown';
        tableId = user.tableId;
      } else if (observer) {
        // Chat is for signed-in players: an anonymous connection only watches.
        if (!observer.userId) { socket.emit('error', { message: 'Sign in to chat' }); return; }
        senderName = observer.observerName;
        tableId = observer.tableId;
      } else {
        return;
      }

      io.to(`table-${tableId}`).emit('chat-message', {
        sender: senderName,
        senderId: user ? user.userId : (observer ? observer.userId || null : null),
        text: trimmed,
        isObserver: !!observer,
        timestamp: Date.now()
      });
    });

    // ==================== JOIN TABLE ====================

    socket.on('join-table', ({ tableId: requestedTableId, sessionToken, preferredSeat, buyIn }) => {
      const tableId = requestedTableId;
      const tableConfig = config.TABLE_CONFIGS[tableId];
      if (!tableConfig) {
        socket.emit('error', { message: 'Invalid table' });
        return;
      }

      try {
        if (!sessionToken) {
          socket.emit('error', { message: 'Authentication required' });
          return;
        }

        const playerData = db.getPlayerBySession(sessionToken);
        if (!playerData) {
          socket.emit('auth-error', { message: 'Session expired. Please log in again.' });
          return;
        }

        socket.data.sessionToken = sessionToken;
        const userId = playerData.pubkey_hex;
        const displayName = playerData.nostr_name || playerData.username;
        const nostrName = playerData.nostr_name;
        const nostrPicture = playerData.nostr_picture;
        const clientIp = clientAddress(socket);

        // Ban checks
        if (db.isIpBanned(clientIp)) {
          socket.emit('error', { message: 'Your IP address is banned from this site' });
          console.log(`[Server] Blocked banned IP: ${clientIp}`);
          return;
        }
        if (db.isBanned(userId)) {
          socket.emit('error', { message: 'Player is banned' });
          return;
        }

        // Rate limit
        // Counted per request type: gameplay by others at the same address (a
        // household, a venue) must not use up this player's allowance to sit down.
        if (db.isRateLimited(userId, clientIp, config.JOIN_RATE_LIMIT.windowSec, config.JOIN_RATE_LIMIT.maxActions, 'join-table')) {
          socket.emit('error', { message: 'Too many actions. Please wait.' });
          db.logAction(userId, clientIp, 'rate-limited');
          return;
        }
        db.logAction(userId, clientIp, 'join-table');

        // Buy-in with anti-rathole rules (per-table limits)
        let requestedBuyIn = typeof buyIn === 'number'
          ? Math.max(tableConfig.minBuyin, Math.min(tableConfig.maxBuyin, Math.floor(buyIn)))
          : tableConfig.maxBuyin;

        let chips;
        const sameTable = playerData.left_table === tableId;
        const recentDeparture = sameTable
          && playerData.left_at
          && (Date.now() - playerData.left_at * 1000) < config.RATHOLE_WINDOW_MS
          && playerData.current_chips > tableConfig.maxBuyin;
        if (recentDeparture) {
          chips = playerData.current_chips;
          console.log(`[Server] Anti-rathole: ${displayName} must return with ${chips} chips (left ${tableId} with ${playerData.current_chips}, max buy-in is ${tableConfig.maxBuyin})`);
        } else {
          chips = requestedBuyIn;
          console.log(`[Server] ${displayName} buying in for ${chips} playsats at ${tableConfig.name}`);
        }

        // The observer entry is released only once a seat is actually taken
        // (resumeExistingSeat does so itself). A refused join — table full —
        // must leave this socket watching the table.
        const observerEntry = observerSockets.get(socket.id);

        // A refresh or a new signed session resumes the funded seat without
        // issuing another invoice or losing the personal game-state channel.
        if (resumeExistingSeat(socket, userId, tableId, displayName)) return;

        // Fresh real-money seats require an account-funded buy-in. Restoring an
        // existing funded seat above never charges again. Deposits themselves
        // do not seat a player (buyin-request -> debit account -> seat).
        if (config.isRealMoney(tableId)) {
          // Session restoration may refer to an old seat (cash-out, idle exit,
          // or failed payout). Keep the user connected as an authenticated
          // observer so their independent balance is still accessible.
          observerSockets.set(socket.id, { observerName: displayName, tableId, userId, nostrName, nostrPicture });
          socket.join(`table-${tableId}`);
          ensureGameExists(tableId);
          socket.emit('observer-joined', { observerName: displayName, userId, nostrName, nostrPicture });
          broadcastGameState(tableId);
          return;
        }

        if (seatedOnSameNetwork(tableId, userId, clientIp)) {
          db.logAction(userId, clientIp, 'same-network-seat-refused');
          socket.emit('error', { message: SAME_NETWORK_MESSAGE });
          return;
        }

        // Create game & add player — persist buy-in to DB only now, since the
        // reconnect branch above doesn't spend chips and mustn't clobber the
        // live in-memory stack between hands.
        ensureGameExists(tableId);
        const game = games.get(tableId);

        db.db.prepare('UPDATE players SET current_chips = ? WHERE user_id = ?').run(chips, userId);

        const lud16 = playerData.lud16 || null;
        const assignedSeat = game.addPlayer(userId, displayName, {
          initialStack: chips,
          nostrName,
          nostrPicture,
          lud16,
          preferredSeat: typeof preferredSeat === 'number' ? preferredSeat : undefined
        });

        if (observerEntry) observerSockets.delete(socket.id);
        removeFromWaitlist(socket.id, tableId);
        clearDisconnectGrace(userId);
        const reconnectedPlayer = game.players[assignedSeat];
        if (reconnectedPlayer && reconnectedPlayer.disconnected) {
          game.setDisconnected(userId, false);
          console.log(`${displayName} reconnected via addPlayer path — cleared disconnected flag`);
        }

        socket.join(`table-${tableId}`);
        userSockets.set(userId, socket.id);
        socketUsers.set(socket.id, { userId, tableId, seatIndex: assignedSeat });
        recordSeatNetwork(tableId, userId, clientIp);

        console.log(`${displayName} (${userId.slice(0, 8)}...) joined table ${tableId} at seat ${assignedSeat + 1}`);
        socket.emit('seat-assigned', { seatIndex: assignedSeat, displayName });
        broadcastGameState(tableId);
        nostr.scheduleLiveActivityUpdate(tableId, games);

      } catch (error) {
        socket.emit('error', { message: error.message });
      }
    });

    // ==================== ACTION ====================

    socket.on('action', ({ tableId, action, amount, actionId, handCount }) => {
      const user = socketUsers.get(socket.id);
      if (!user) {
        socket.emit('error', { message: 'Not authenticated' });
        return;
      }

      // Seated actions are limited per authenticated player only. Counting by
      // address as well lets anyone sharing it (a proxy, a household, a NAT)
      // exhaust another player's allowance and force them to time out.
      const clientIp = clientAddress(socket);
      if (db.isRateLimited(user.userId, null, config.ACTION_RATE_LIMIT.windowSec, config.ACTION_RATE_LIMIT.maxActions)) {
        socket.emit('error', { message: 'Too many actions. Slow down.' });
        return;
      }
      const actionLabel = ['fold', 'check', 'call', 'raise'].includes(action) ? action : 'invalid';
      db.logAction(user.userId, clientIp, `action-${actionLabel}`);

      const game = games.get(tableId);
      if (!game) {
        socket.emit('error', { message: 'Table not found' });
        return;
      }

      // The engine snapshots action IDs with the mutation, so recovery cannot
      // apply a previously committed action for a second time.
      const result = game.processAction(user.userId, action, amount, { actionId, handCount });
      if (!result.valid) {
        socket.emit('error', { message: result.error });
        return;
      }

      broadcastGameState(tableId);
    });

    // ==================== LEAVE TABLE ====================

    socket.on('leave-table', (...args) => {
      // Support optional ack callback (last arg if it's a function)
      const ack = typeof args[args.length - 1] === 'function' ? args.pop() : null;

      const user = socketUsers.get(socket.id);
      if (!user) {
        if (ack) ack({ ok: true });
        return;
      }

      const leavingTableId = user.tableId;
      const game = games.get(leavingTableId);

      if (game && config.isRealMoney(leavingTableId)) {
        const funds = game.canCashOut(user.userId);
        if (!funds.ok) {
          // voluntarySitOut toggles. Only request it when not already chosen.
          const leaving = game.players.find(p => p && p.userId === user.userId);
          if (leaving && !leaving.sittingOutNextHand && !leaving.sittingOut) game.voluntarySitOut(user.userId);
          socket.emit('error', { message: 'Finish this hand before returning your stack to your account.' });
          if (ack) ack({ ok: false, error: 'hand-in-progress' });
          return;
        }
      }

      if (game) {
        game.removePlayer(user.userId);
        socket.leave(`table-${leavingTableId}`);

        if (game.players.every(p => p === null)) {
          games.delete(leavingTableId);
          console.log(`Table ${leavingTableId} destroyed (empty)`);
          nostr.scheduleLiveActivityUpdate(leavingTableId, games, true);
        } else {
          broadcastGameState(leavingTableId);
          nostr.scheduleLiveActivityUpdate(leavingTableId, games);
          checkWaitlist(leavingTableId);
        }
      }

      userSockets.delete(user.userId);
      socketUsers.delete(socket.id);

      if (ack) ack({ ok: true });
    });

    // ==================== SIT OUT / SIT BACK IN ====================

    socket.on('sit-back-in', ({ tableId }) => {
      const user = socketUsers.get(socket.id);
      if (!user) { socket.emit('error', { message: 'Not authenticated' }); return; }

      const game = games.get(tableId);
      if (!game) { socket.emit('error', { message: 'Table not found' }); return; }

      const result = game.sitBackIn(user.userId);
      if (result.success) {
        broadcastGameState(tableId);
      } else {
        socket.emit('error', { message: result.error });
      }
    });

    // A player who owes a blind chooses to post it now or wait for the big blind.
    socket.on('post-blind', ({ tableId, post }) => {
      const user = socketUsers.get(socket.id);
      if (!user) { socket.emit('error', { message: 'Not authenticated' }); return; }
      const game = games.get(tableId);
      if (!game) { socket.emit('error', { message: 'Table not found' }); return; }
      const result = game.setPostBlind(user.userId, post === true);
      if (result.success) broadcastGameState(tableId);
      else socket.emit('error', { message: result.error });
    });

    socket.on('sit-out', ({ tableId }) => {
      const user = socketUsers.get(socket.id);
      if (!user) { socket.emit('error', { message: 'Not authenticated' }); return; }

      const game = games.get(tableId);
      if (!game) { socket.emit('error', { message: 'Table not found' }); return; }

      const result = game.voluntarySitOut(user.userId);
      if (result.success) {
        broadcastGameState(tableId);
      } else {
        socket.emit('error', { message: result.error });
      }
    });

    // ==================== REBUY ====================

    socket.on('rebuy', ({ tableId, buyIn }) => {
      const user = socketUsers.get(socket.id);
      if (!user) { socket.emit('error', { message: 'Not authenticated' }); return; }

      const game = games.get(tableId);
      if (!game) { socket.emit('error', { message: 'Table not found' }); return; }

      // Real-money: a "rebuy" would mint free chips. Adding chips must be a new
      // paid deposit. (The engine also refuses, but reject early with a clear msg.)
      if (config.isRealMoney(tableId)) {
        socket.emit('error', { message: `Buy in with ${config.tableCurrency(tableId) === 'grains' ? 'Scruple' : 'sats'} from your account to add chips on this table.` });
        return;
      }

      const amount = typeof buyIn === 'number'
        ? Math.max(game.minBuyin, Math.min(game.maxBuyin, Math.floor(buyIn)))
        : game.maxBuyin;

      const result = game.rebuy(user.userId, amount);
      if (result.success) {
        db.db.prepare('UPDATE players SET current_chips = ? WHERE user_id = ?').run(result.chips, user.userId);
        console.log(`[Server] Rebuy persisted: ${user.userId.slice(0, 8)}... → ${result.chips} chips`);
        broadcastGameState(tableId);
      } else {
        socket.emit('error', { message: result.error });
      }
    });

    // ==================== REAL-MONEY: BUY-IN ====================

    socket.on('buyin-request', async ({ tableId, sessionToken, amountSats }) => {
      try {
        if (!config.isRealMoney(tableId)) { socket.emit('error', { message: 'Not a real-money table' }); return; }
        const payments = getPayments();
        if (!payments) { socket.emit('error', { message: 'Real-money is not available right now' }); return; }
        const playerData = sessionToken ? db.getPlayerBySession(sessionToken) : null;
        if (!playerData) { socket.emit('auth-error', { message: 'Sign in to buy in' }); return; }
        socket.data.sessionToken = sessionToken;
        const userId = playerData.pubkey_hex;
        const clientIp = clientAddress(socket);
        if (db.isIpBanned(clientIp) || db.isBanned(userId)) { socket.emit('error', { message: 'Not allowed' }); return; }
        if (db.isRateLimited(userId, clientIp, config.JOIN_RATE_LIMIT.windowSec, config.JOIN_RATE_LIMIT.maxActions, 'buyin-request')) {
          socket.emit('error', { message: 'Too many actions. Please wait.' }); return;
        }
        // Tie this live socket to the authenticated user, so the deposit can seat
        // them the instant it settles (their observer entry may still be anonymous
        // if they signed in after they started observing).
        const obs = observerSockets.get(socket.id);
        db.logAction(userId, clientIp, 'buyin-request');
        if (obs) obs.userId = userId;
        ensureGameExists(tableId);
        // Refused before any money moves. A player who already holds a seat is
        // resuming it, which buyInFromAccount never charges for.
        if (!games.get(tableId).players.some(p => p?.userId === userId) && seatedOnSameNetwork(tableId, userId, clientIp)) {
          db.logAction(userId, clientIp, 'same-network-seat-refused');
          socket.emit('error', { message: SAME_NETWORK_MESSAGE });
          return;
        }
        // A seat that still holds chips is only being resumed: nothing is debited, and the page is told so.
        const held = games.get(tableId).players.find(p => p?.userId === userId)?.stack || 0;
        const seatIndex = payments.buyInFromAccount({ userId, tableId, amountSats, player: playerData });
        resumeExistingSeat(socket, userId, tableId, playerData.nostr_name || playerData.username);
        socket.emit('account-buyin-confirmed', { tableId, seatIndex, amountSats, added: held === 0 });
        broadcastGameState(tableId);
        nostr.scheduleLiveActivityUpdate(tableId, games);
      } catch (e) {
        socket.emit('error', { message: e.message });
      }
    });

    // ==================== REAL-MONEY: TOP-UP ====================
    // A seated player adds chips from the account, up to the table maximum: at
    // once between hands, or when the hand they are in is over.
    socket.on('topup-request', ({ tableId, sessionToken, targetStack }) => {
      try {
        if (!config.isRealMoney(tableId)) throw new Error('Not a real-money table');
        const payments = getPayments();
        if (!payments?.topUpFromAccount) throw new Error('Real-money is not available right now');
        const playerData = sessionToken ? db.getPlayerBySession(sessionToken) : null;
        if (!playerData) { socket.emit('auth-error', { message: 'Sign in to add chips' }); return; }
        const userId = playerData.pubkey_hex;
        const seated = socketUsers.get(socket.id);
        if (!seated || seated.userId !== userId || seated.tableId !== tableId) throw new Error('Take a seat before adding chips');
        const clientIp = clientAddress(socket);
        if (db.isIpBanned(clientIp) || db.isBanned(userId)) throw new Error('Not allowed');
        if (db.isRateLimited(userId, clientIp, config.JOIN_RATE_LIMIT.windowSec, config.JOIN_RATE_LIMIT.maxActions, 'topup-request')) throw new Error('Too many actions. Please wait.');
        db.logAction(userId, clientIp, 'topup-request');
        const result = payments.topUpFromAccount({ userId, tableId, targetStack });
        socket.emit('account-topup-result', { tableId, ...result });
        if (result.status === 'added') broadcastGameState(tableId);
      } catch (e) {
        socket.emit('account-topup-result', { tableId, status: 'failed', error: e.message });
      }
    });

    // ==================== REAL-MONEY: CASH-OUT ====================

    socket.on('account-deposit-request', async ({ tableId, sessionToken, amountSats }) => {
      try {
        if (!config.isRealMoney(tableId)) throw new Error('Real-money accounts are unavailable in demo mode');
        const player = sessionToken && db.getPlayerBySession(sessionToken);
        if (!player) { socket.emit('auth-error', { message: 'Sign in to deposit' }); return; }
        const userId = player.pubkey_hex;
        if (db.isBanned(userId) || db.isIpBanned(clientAddress(socket))) throw new Error('Not allowed');
        if (db.isRateLimited(userId, clientAddress(socket), config.JOIN_RATE_LIMIT.windowSec, config.JOIN_RATE_LIMIT.maxActions, 'account-deposit-request')) throw new Error('Too many requests. Please wait.');
        db.logAction(userId, clientAddress(socket), 'account-deposit-request');
        const payments = getPayments();
        if (!payments) throw new Error('Account wallet is temporarily unavailable');
        // Scruple comes in as ecash only (the ecash-deposit-request event).
        if (payments.rail === 'scruple') throw new Error('Deposit with ecash: paste a note in your account.');
        const invoice = await payments.createDepositInvoice({ userId, tableId: db.ACCOUNT, amountSats });
        socket.emit('buyin-invoice', { ...invoice, userId, tableId });
      } catch (error) { socket.emit('error', { message: error.message }); }
    });

    socket.on('table-cashout-request', ({ tableId, sessionToken }) => {
      try {
        const player = sessionToken && db.getPlayerBySession(sessionToken);
        if (!player) { socket.emit('auth-error', { message: 'Sign in to return your stack' }); return; }
        const payments = getAccountPayments();
        if (!payments) throw new Error('Account wallet is temporarily unavailable');
        const game = games.get(tableId);
        if (game?.handInProgress && game.players.some(p => p && p.userId === player.pubkey_hex && p.participatedThisHand && !p.sittingOutNextHand && !p.sittingOut)) game.voluntarySitOut(player.pubkey_hex);
        const result = payments.returnStackToAccount({ userId: player.pubkey_hex, tableId });
        const seatedSocket = userSockets.get(player.pubkey_hex);
        if (socketUsers.get(seatedSocket)?.tableId === tableId) {
          socketUsers.delete(seatedSocket);
          userSockets.delete(player.pubkey_hex);
          io.to(seatedSocket).emit('account-table-cashout', { tableId, ...result });
        }
        if (seatedSocket !== socket.id) socket.emit('account-table-cashout', { tableId, ...result });
        broadcastGameState(tableId);
        checkWaitlist(tableId);
        nostr.scheduleLiveActivityUpdate(tableId, games);
      } catch (error) { socket.emit('error', { message: error.message }); }
    });

    socket.on('cashout-request', async ({ tableId, sessionToken, bolt11, address, amount, requestId }) => {
      try {
        if (!config.isRealMoney(tableId)) throw new Error('Real-money accounts are unavailable in demo mode');
        const player = sessionToken && db.getPlayerBySession(sessionToken);
        if (!player) { socket.emit('auth-error', { message: 'Sign in to withdraw' }); return; }
        const userId = player.pubkey_hex;
        if (db.isBanned(userId) || db.isIpBanned(clientAddress(socket))) throw new Error('Not allowed');
        // Each withdrawal can spend operator-paid routing fees; bound the request rate per player.
        if (db.isRateLimited(userId, null, config.WITHDRAWAL_RATE_LIMIT.windowSec, config.WITHDRAWAL_RATE_LIMIT.maxActions, 'cashout-request')) throw new Error('Too many withdrawal requests. Please wait a minute.');
        db.logAction(userId, clientAddress(socket), 'cashout-request');
        const payments = getPayments();
        if (!payments) throw new Error('Account wallet is temporarily unavailable');
        // Scruple goes out as ecash only (the ecash-cashout-request event).
        if (payments.rail === 'scruple') throw new Error('Withdraw as ecash from your account.');
        const result = await payments.requestWithdrawal({ userId: player.pubkey_hex, tableId: db.ACCOUNT, bolt11,
            onReserved: summary => socket.emit('cashout-pending', summary) });
        socket.emit('cashout-result', result);
      } catch (error) { socket.emit('error', { message: error.message }); }
    });

    // ==================== REAL-MONEY: ECASH (SCRUPLE_ECASH_ENABLED) ====================
    // A second way in and out of the same account. Each request carries a
    // `requestId` the page made up, so a repeat after a lost reply is answered
    // from the record and never credits or pays twice. Answers go back on their
    // own events (with the requestId) so the page can tell them from anything else.

    // Shared checks: a real-money table, a signed-in player who is not banned,
    // a bounded request rate (each swap costs the house a mint fee), an open cashier.
    function ecashRequest(event, { tableId, sessionToken }, limit = config.WITHDRAWAL_RATE_LIMIT) {
      if (!config.isRealMoney(tableId)) throw new Error('Real-money accounts are unavailable in demo mode');
      const ecash = getEcash();
      if (!ecash) throw new Error('Ecash is not available on this site');
      const player = sessionToken && db.getPlayerBySession(sessionToken);
      if (!player) { socket.emit('auth-error', { message: 'Sign in first' }); return null; }
      const userId = player.pubkey_hex;
      if (db.isBanned(userId) || db.isIpBanned(clientAddress(socket))) throw new Error('Not allowed');
      if (db.isRateLimited(userId, null, limit.windowSec, limit.maxActions, event)) throw new Error('Too many requests. Please wait a minute.');
      db.logAction(userId, clientAddress(socket), event);
      if (!getPayments()) throw new Error('Account wallet is temporarily unavailable');
      return { ecash, userId };
    }

    // What is this note worth? Asked as a note is pasted, before Deposit is pressed.
    // Ecash payments go through the house wallet one at a time. Tell a waiting
    // player how many are in front (0: theirs has started).
    const ecashPlace = (requestId) => (ahead) => socket.emit('ecash-queue', { requestId, ahead });

    socket.on('ecash-note-check', async ({ tableId, sessionToken, token, checkId }) => {
      const id = typeof checkId === 'string' ? checkId.slice(0, 64) : null;
      try {
        const ready = ecashRequest('ecash-note-check', { tableId, sessionToken }, config.JOIN_RATE_LIMIT);
        if (!ready) return;
        socket.emit('ecash-note-checked', { checkId: id, ok: true, ...(await ready.ecash.previewDeposit({ token })) });
      } catch (error) { socket.emit('ecash-note-checked', { checkId: id, ok: false, message: error.message }); }
    });

    socket.on('ecash-deposit-request', async ({ tableId, sessionToken, token, requestId }) => {
      try {
        const ready = ecashRequest('ecash-deposit-request', { tableId, sessionToken });
        if (!ready) return;
        const result = await ready.ecash.requestDeposit({ userId: ready.userId, token, requestId, onQueue: ecashPlace(requestId) });
        socket.emit('ecash-deposit-result', result);
      } catch (error) { socket.emit('ecash-deposit-error', { requestId: typeof requestId === 'string' ? requestId.slice(0, 64) : null, message: error.message }); }
    });

    socket.on('ecash-cashout-request', async ({ tableId, sessionToken, amount, requestId }) => {
      try {
        const ready = ecashRequest('ecash-cashout-request', { tableId, sessionToken });
        if (!ready) return;
        const result = await ready.ecash.requestWithdrawal({ userId: ready.userId, amount, requestId, onQueue: ecashPlace(requestId) });
        socket.emit('ecash-cashout-result', result);
      } catch (error) { socket.emit('ecash-cashout-error', { requestId: typeof requestId === 'string' ? requestId.slice(0, 64) : null, message: error.message }); }
    });

    // The player changed their mind about a note nobody has collected yet.
    socket.on('ecash-cashout-cancel', async ({ tableId, sessionToken, requestId }) => {
      const id = typeof requestId === 'string' ? requestId.slice(0, 64) : null;
      try {
        const ready = ecashRequest('ecash-cashout-cancel', { tableId, sessionToken });
        if (!ready) return;
        const result = await ready.ecash.cancelWithdrawal({ userId: ready.userId, requestId, onQueue: ecashPlace(requestId) });
        socket.emit('ecash-cancel-result', result);
      } catch (error) { socket.emit('ecash-cancel-error', { requestId: id, message: error.message }); }
    });

    socket.on('wallet-state-request', ({ tableId, sessionToken } = {}) => {
      const player = sessionToken && db.getPlayerBySession(sessionToken);
      if (!player || !config.TABLE_CONFIGS[tableId]) return;
      try {
        socket.emit('wallet-state', accountState({ db, config, games,
          payments: getPayments(), accountPayments: getAccountPayments(), ecashPayments: getEcash(), userId: player.pubkey_hex, tableId,
          watchOnly: socket.data.watchOnly }));
      } catch (error) { socket.emit('error', { message: error.message }); }
    });

    // ==================== DISCONNECT ====================

    socket.on('disconnect', () => {
      if (observerSockets.has(socket.id)) {
        const obs = observerSockets.get(socket.id);
        console.log(`Observer ${obs.observerName} disconnected from table ${obs.tableId}`);
        removeFromWaitlist(socket.id, obs.tableId);

        observerSockets.delete(socket.id);
        // Update observer count for remaining clients
        if (games.has(obs.tableId)) broadcastGameState(obs.tableId);
      }

      const user = socketUsers.get(socket.id);
      if (user) {
        const game = games.get(user.tableId);
        if (game) {
          const player = game.players.find(p => p && p.userId === user.userId);
          if (player) {
            game.setDisconnected(user.userId, true);
            console.log(`${user.userId} disconnected from table ${user.tableId} (socket ${socket.id})`);

            socketUsers.delete(socket.id);

            setTimeout(() => {
              if (userSockets.get(user.userId) === socket.id) {
                userSockets.delete(user.userId);
                console.log(`${user.userId} socket mapping cleaned up after grace period`);
              }
            }, config.SOCKET_CLEANUP_MS).unref?.();

            clearDisconnectGrace(user.userId);
            const graceTimer = setTimeout(() => {
              if (disconnectGraceTimers.get(user.userId) === graceTimer) disconnectGraceTimers.delete(user.userId);
              if (player.disconnected && !player.sittingOut) {
                console.log(`${user.userId} did not reconnect - sitting out`);
                player.sittingOutNextHand = true;
                // The action timer handles the current hand. Silently folding
                // every disconnected player at once can leave no pot winner.
                if (!game.handInProgress || !player.participatedThisHand || player.folded) {
                  player.sittingOut = true;
                  player.sitOutTime = Date.now();
                  game.startSitOutKickTimer(user.userId);
                }
                game.saveSnapshot();
                broadcastGameState(user.tableId);
              }
            }, config.DISCONNECT_GRACE_MS);
            // Housekeeping timers must not hold the process open during shutdown.
            graceTimer.unref?.();
            disconnectGraceTimers.set(user.userId, graceTimer);
          } else {
            userSockets.delete(user.userId);
            socketUsers.delete(socket.id);
          }
        } else {
          userSockets.delete(user.userId);
          socketUsers.delete(socket.id);
        }
      }

      console.log(`Client disconnected: ${socket.id}`);
    });
  });

  // ==================== REAL-MONEY SEATING HELPERS ====================
  // Invoked by the payments service (onDeposit / onRefund) — defined at setup
  // scope because they act across sockets, not on a single connection.

  function findSocketId(userId) {
    let socketId = authenticatedSocketId(io, userSockets, userId);
    if (!socketId) {
      for (const [sid, obs] of observerSockets) {
        if (obs.userId === userId && db.getPlayerBySession(io.sockets.sockets.get(sid)?.data?.sessionToken)?.pubkey_hex === userId) {
          socketId = sid;
          break;
        }
      }
    }
    return socketId;
  }

  // Legacy table invoices issued before this upgrade settle into the account.
  function accountDepositConfirmed(row) {
    db.getAccountBalance(row.user_id);
    const socketId = findSocketId(row.user_id);
    if (socketId) io.to(socketId).emit('account-deposit-confirmed', { amountSats: row.amount_sats });
  }

  // A definitive failed payment is restored to the account before notification.
  function refundToPlayer(row) {
    const { user_id: userId, table_id: tableId, amount_sats: amount } = row;
    const socketId = findSocketId(userId);
    if (socketId) io.to(socketId).emit('cashout-failed', { tableId, amountSats: amount,
      message: 'Payment failed. Your funds are available in your account balance.' });
    if (config.TABLE_CONFIGS[tableId]) broadcastGameState(tableId);
  }

  // A Scruple withdrawal moved on (sent, confirmed): refresh that player's wallet view.
  function withdrawalUpdated(userId, status) {
    const socketId = findSocketId(userId);
    if (socketId) io.to(socketId).emit('cashout-update', status);
  }

  // An ecash withdrawal moved on (note ready, collected). Never carries the note
  // itself: the page asks for its wallet state, which only its owner receives.
  function ecashUpdated(userId, status) {
    const socketId = findSocketId(userId);
    if (socketId) io.to(socketId).emit('ecash-update', { ...status, note: null });
  }

  return { accountDepositConfirmed, refundToPlayer, withdrawalUpdated, ecashUpdated, wireGame };
}

module.exports = { setup };
