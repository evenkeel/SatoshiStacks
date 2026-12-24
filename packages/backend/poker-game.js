/**
 * PokerGame - Server-authoritative poker game engine
 * Single source of truth for game state
 */

const { createDeck, shuffleSecure, evaluateHand } = require('../shared');
const db = require('./database');
const { randomUUID } = require('node:crypto');
const { playerHistory } = require('./hand-history');

const NUM_SEATS = 6;
const BASE_ACTION_MS = 15000;     // 15-second base action timer
const DEFAULT_TIME_BANK_MS = 15000; // 15s initial time bank per pool
const TIME_BANK_CAP_MS = 60000;    // Max 60s time bank
const TIME_BANK_GROWTH_MS = 5000;  // +5s per growth interval
const TIME_BANK_GROWTH_HANDS = 10; // Grow every 10 hands dealt
const SIT_OUT_KICK_MS = 300000;    // 5 minutes (voluntary sit-out)
const BUST_KICK_MS = 60000;       // 60 seconds (busted players must rebuy or get kicked)
const REBUY_PAUSE_MS = 30000;     // after a bust, the next deal waits at most this long for the rebuy

// Chip denominations — sorted high-to-low for greedy breakdown
const CHIP_DEFS = [
  { value: 100000, label: '100K', fill: '#1B1B2F', text: '#F8F3EA' },
  { value: 50000,  label: '50K',  fill: '#4A0E4E', text: '#F8F3EA' },
  { value: 25000,  label: '25K',  fill: '#162447', text: '#F8F3EA' },
  { value: 10000,  label: '10K',  fill: '#B55239', text: '#F8F3EA' },
  { value: 5000,   label: '5K',   fill: '#2F3E5C', text: '#F8F3EA' },
  { value: 1000,   label: '1K',   fill: '#5A3D5C', text: '#F8F3EA' },
  { value: 500,    label: '500',  fill: '#C46E3F', text: '#F8F3EA' },
  { value: 100,    label: '100',  fill: '#3C8C84', text: '#F8F3EA' },
  { value: 50,     label: '50',   fill: '#D4A017', text: '#F8F3EA' },
  { value: 10,     label: '10',   fill: '#9FB8A5', text: '#F8F3EA' },
  { value: 5,      label: '5',    fill: '#8B7355', text: '#F8F3EA' },
  { value: 1,      label: '1',    fill: '#F3EBD9', text: '#F3EBD9' },
];


class PokerGame {
  constructor(tableId, options = {}) {
    this.tableId = tableId;
    this.smallBlind = options.smallBlind || 50;
    this.bigBlind = options.bigBlind || 100;
    this.minBuyin = options.minBuyin || 2000;
    this.maxBuyin = options.maxBuyin || 10000;
    // Real-money (Lightning) table: free chips are forbidden — every chip must be
    // backed by a confirmed deposit. Gates rebuy() and is defense-in-depth alongside
    // the socket-handler gating. Set from config.isRealMoney(tableId) at creation.
    this.realMoney = !!options.realMoney;
    // House rake: rakeBps hundredths of a percent of each pot that sees a flop
    // ("no flop, no drop"), never more than rakeCap chips. 0 = no rake.
    this.rakeBps = Math.max(0, Math.floor(Number(options.rakeBps) || 0));
    this.rakeCap = Math.max(0, Math.floor(Number(options.rakeCap) || 0));
    // A hand dealt to fewer players than this is not raked (3 = heads-up is free). 0 = always raked.
    this.rakeMinPlayers = Math.max(0, Math.floor(Number(options.rakeMinPlayers) || 0));
    this.handRake = 0; // taken from the hand being settled
    this.players = new Array(NUM_SEATS).fill(null);
    this.deck = [];
    this.communityCards = [];
    this.pot = 0;
    this.dealerSeat = 0;
    this.currentPlayerIndex = -1;
    this.phase = 'idle'; // idle, preflop, flop, turn, river, showdown
    this.lastRaise = this.bigBlind;
    this.actedThisRound = [];
    this.handInProgress = false;
    this.handCount = 0;
    this.lastAggressor = -1;
    this.potChips = []; // Array of individual chip denomination objects for visual pot pile

    // Phase 5.4: Action timeouts & disconnect handling
    this.actionTimeout = null;
    this.sitOutKickTimers = new Map(); // userId -> timeout for kicking after 5 min
    this.runoutTimeouts = []; // Dramatic runout timeout chain

    // Hand history tracking
    this.currentHandLog = [];
    this.currentHandEvents = [];
    this.currentHandId = null;
    this.histSbIdx = -1;
    this.histBbIdx = -1;

    // Action deduplication (Blocker 2)
    this.processedActionIds = new Set();
  }

  // ==================== HAND HISTORY LOGGING ====================

  /**
   * Emit a hand log line — pushes to currentHandLog AND calls onHandLog callback
   * for real-time play-by-play in the client chat
   */
  getHandId() {
    return this.currentHandId || (this.handStartedAt ? `${this.tableId}-${this.handStartedAt}-${this.handCount}` : null);
  }

  recordEvent(type, details = {}) {
    if (!this.getHandId()) return;
    this.currentHandEvents.push({ sequence: this.currentHandEvents.length + 1,
      timestamp: new Date().toISOString(), phase: this.phase, type, ...details });
  }

  logPlayerStatus(player, text) {
    if (this.handInProgress && player.participatedThisHand) this.emitLog(`${player.username}: ${text}`, 'status');
  }

  setDisconnected(userId, disconnected) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player || !!player.disconnected === disconnected) return;
    player.disconnected = disconnected;
    // A player who reconnects into a seat that is not sitting out is present:
    // any idle-kick clock armed while they were away (crash recovery arms one
    // for every seat) must not later fold and remove them mid-session. A seat
    // that is still sitting out or busted keeps its clock.
    if (!disconnected && !player.sittingOut && !player.busted && !player._pendingRemoval && this.sitOutKickTimers.has(userId)) {
      clearTimeout(this.sitOutKickTimers.get(userId));
      this.sitOutKickTimers.delete(userId);
    }
    if (this.handInProgress && player.participatedThisHand) {
      this.emitLog(`${player.username}: ${disconnected ? 'disconnected' : 'reconnected'}`, 'connection');
      this.recordEvent('connection', { userId, disconnected });
    }
  }

  emitLog(line, type) {
    line = String(line).replace(/[\r\n\u0000-\u001f\u007f\u2028\u2029]/g, ' ');
    this.currentHandLog.push(line);
    this.recordEvent('log', { text: line, category: type || 'log' });
    if (this.onHandLog) {
      this.onHandLog(line, type || 'log');
    }
  }

  /**
   * Format a card for hand history output (e.g., "Ah", "Td")
   */
  cardStr(c) {
    return c || '??';
  }

  cardsStr(cards) {
    return '[' + cards.map(c => this.cardStr(c)).join(' ') + ']';
  }

  seatPosition(idx) {
    if (idx === this.dealerSeat) return ' (button)';
    if (idx === this.histSbIdx) return ' (small blind)';
    if (idx === this.histBbIdx) return ' (big blind)';
    return '';
  }

  /**
   * Add player to table (auto-assigns seat)
   * @param {string} userId - Unique player ID (hex pubkey for NOSTR users)
   * @param {string} username - Display name (NOSTR name or npub short)
   * @param {object} opts - Optional: { initialStack, nostrName, nostrPicture }
   * @returns {number} - Assigned seat index (0-5)
   */
  addPlayer(userId, username, opts = {}) {
    // Idempotent guard — if player already seated, return their existing seat
    const existing = this.players.findIndex(p => p && p.userId === userId);
    if (existing !== -1) {
      console.log(`[PokerGame ${this.tableId}] ${username} already at seat ${existing + 1}, returning existing seat`);
      return existing;
    }

    const initialStack = opts.initialStack ?? this.maxBuyin;
    if (!Number.isSafeInteger(initialStack) || initialStack < 0) {
      throw new Error('Initial stack must be a non-negative safe integer');
    }

    // Find seat: use preferred seat if available, otherwise first empty
    let seatIndex = -1;
    if (typeof opts.preferredSeat === 'number' && opts.preferredSeat >= 0 && opts.preferredSeat < NUM_SEATS && this.players[opts.preferredSeat] === null) {
      seatIndex = opts.preferredSeat;
    } else {
      seatIndex = this.players.findIndex(p => p === null);
    }
    if (seatIndex === -1) {
      throw new Error('Table is full (6/6 seats occupied)');
    }

    // If hand is in progress, new player sits out until next hand
    const joinedMidHand = this.handInProgress;
    // A seat taken at a running game waits for the big blind (or posts one to
    // play sooner), so nobody gets free hands by choosing when to sit down.
    const joinsRunningGame = this.players.filter(p => p && p.stack > 0 && !p.sittingOut).length >= 2;

    this.players[seatIndex] = {
      userId,
      username,
      nostrName: opts.nostrName || null,
      nostrPicture: opts.nostrPicture || null,
      lud16: opts.lud16 || null,
      stack: initialStack,
      holeCards: [],
      folded: joinedMidHand,            // folded if joining mid-hand
      allIn: false,
      currentBet: 0,
      totalInvested: 0,
      seatIndex,
      sittingOut: false,
      disconnected: false,
      sitOutTime: null,
      participatedThisHand: false,      // never participated if joining mid-hand
      timeBankPreflop: DEFAULT_TIME_BANK_MS,  // pre-flop time bank pool (ms)
      timeBankPostflop: DEFAULT_TIME_BANK_MS, // post-flop time bank pool (ms)
      handsDealtCount: 0,                      // track hands dealt for time bank growth
      sittingOutNextHand: false,               // deferred sit-out after timeout
      owesBlind: joinsRunningGame,             // must post a big blind, or wait for it, before being dealt in
      postBlindNext: false                     // chose to post it and play the next hand
    };

    if (joinedMidHand) this.recordEvent('seat-joined', {userId,username,seatIndex,stack:initialStack});
    console.log(`[PokerGame ${this.tableId}] Assigned ${username} to seat ${seatIndex + 1} (index ${seatIndex})`);

    // Start hand if enough players (2+) and no hand scheduled/in progress
    const activePlayers = this.players.filter(p => p !== null);
    console.log(`[PokerGame ${this.tableId}] Player joined - total: ${activePlayers.length}, handInProgress: ${this.handInProgress}, handScheduled: ${!!this.handStartTimeout}`);
    
    if (activePlayers.length >= 2 && !this.handInProgress && !this.handStartTimeout) {
      console.log(`[PokerGame ${this.tableId}] Scheduling hand start in 2 seconds...`);
      this.handStartTimeout = setTimeout(() => {
        this.handStartTimeout = null;
        this.startNewHand();
        // Notify server to broadcast updated state
        if (this.onStateChange) {
          this.onStateChange();
        }
      }, 2000);
    }
    
    return seatIndex; // Return assigned seat to caller
  }

  /**
   * Remove player from table
   * If a hand is in progress, fold them and defer removal until hand ends
   */
  removePlayer(userId, { payoutReserved = false } = {}) {
    const idx = this.players.findIndex(p => p && p.userId === userId);
    if (idx === -1) return;

    if (this.handInProgress && this.players[idx].participatedThisHand) {
      // Don't null the seat mid-hand — their committed chips stay in the pot
      const player = this.players[idx];
      // All-in hands stay live even when their owner leaves.
      if (!player.folded && !player.allIn && this.phase !== 'showdown') {
        player.folded = true;
        player._foldPhase = this.phase;
        const actionRecord = { action: 'fold', phase: this.phase, amount:0, betTotal:player.currentBet, stackAfter:player.stack, reason:'leave', timestamp:new Date().toISOString() };
        player.actions.push(actionRecord);
        this.recordEvent('action', {userId, ...actionRecord});
        this.emitLog(`${player.username}: folds [left table]`, 'action');
      }
      this.emitLog(`${player.username}: leaves table${player.allIn ? ' (all-in hand remains live)' : ''}`, 'status');
      player.sittingOut = true;
      player.disconnected = true;
      player._pendingRemoval = true;
      console.log(`[PokerGame ${this.tableId}] ${player.username} marked for removal after hand`);

      // If it was their turn, advance to next player or next phase
      if (this.phase !== 'showdown' && (this.currentPlayerIndex === idx || this.getActivePlayers().length <= 1 || this.isRoundDone())) {
        this.clearActionTimer();
        this.currentPlayerIndex = this.nextActing(idx);
        if (this.getActivePlayers().length <= 1 || this.currentPlayerIndex === -1 || this.isRoundDone()) {
          this.advancePhase();
        } else {
          this.startActionTimer();
        }
        if (this.onStateChange) this.onStateChange();
      }
    } else {
      // Notify server to persist chips + departure time before nulling.
      // Returns the freed stack so the cash-out path can confirm the amount removed.
      const player = this.players[idx];
      const freedStack = player ? player.stack : 0;
      if (this.onPlayerLeaving && player && !payoutReserved) {
        this.onPlayerLeaving(player.userId, player.stack);
      }
      if (this.handInProgress) this.recordEvent('seat-left', {userId,seatIndex:idx,stack:freedStack});
      this.players[idx] = null;
      clearTimeout(this.sitOutKickTimers.get(userId));
      this.sitOutKickTimers.delete(userId);
      if (!this.handInProgress && this.players.every(p => p === null)) {
        clearTimeout(this.handStartTimeout);
        this.handStartTimeout = null;
      }
      return freedStack;
    }
    return null; // mid-hand: seat not freed yet (deferred to cleanupPendingRemovals)
  }

  /**
   * Whether a player may cash out right now. Withdrawable == their live stack, and
   * only when not participating in a live hand, including after folding.
   * @returns {{ok: boolean, stack?: number, error?: string}}
   */
  canCashOut(userId) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { ok: false, error: 'Player not found' };
    if (this.handInProgress && player.participatedThisHand) {
      return { ok: false, error: 'Cannot cash out during an active hand' };
    }
    return { ok: true, stack: player.stack };
  }

  /**
   * Clean up players marked for removal after hand ends
   */
  cleanupPendingRemovals() {
    for (let i = 0; i < this.players.length; i++) {
      if (this.players[i] && this.players[i]._pendingRemoval) {
        // Notify server to persist chips + departure time before nulling
        if (this.onPlayerLeaving) {
          this.onPlayerLeaving(this.players[i].userId, this.players[i].stack);
        }
        console.log(`[PokerGame ${this.tableId}] Removing ${this.players[i].username} (post-hand cleanup)`);
        clearTimeout(this.sitOutKickTimers.get(this.players[i].userId));
        this.sitOutKickTimers.delete(this.players[i].userId);
        this.players[i] = null;
      }
    }
  }

  /**
   * Start new hand
   */
  startNewHand() {
    if (this.handInProgress) return;
    clearTimeout(this.handStartTimeout);
    this.handStartTimeout = null;
    // Apply deferred sit-outs FIRST (before setting handInProgress)
    // so the active-count check is accurate and we never deadlock
    this.players.forEach(p => {
      if (p && p.sittingOutNextHand) {
        p.sittingOut = true;
        p.sittingOutNextHand = false;
        p.sitOutTime = Date.now();
        console.log(`[PokerGame ${this.tableId}] ${p.username} sat out (timed out last hand)`);
        this.startSitOutKickTimer(p.userId);
      }
    });

    const active = this.players.filter(p => p !== null && p.stack > 0 && !p.sittingOut);
    console.log(`[PokerGame ${this.tableId}] startNewHand() called - active players: ${active.length}`);
    if (active.length < 2) {
      console.log(`[PokerGame ${this.tableId}] Not enough players (need 2+), aborting`);
      return;
    }

    // Who is dealt in, and where the button and blinds go.
    const seats = this.seatHand();

    // Safe to commit to starting the hand now
    console.log(`[PokerGame ${this.tableId}] Starting hand #${this.handCount + 1}`);
    this.handInProgress = true;
    this.handCount++;
    this.handStartedAt = Date.now();
    this.currentHandId = `SS-${randomUUID()}`;
    this.handRake = 0;
    this.pot = 0;
    this.potChips = [];
    this.communityCards = [];
    this.phase = 'preflop';
    this.actedThisRound = [];
    this.lastRaise = this.bigBlind;
    this.lastAggressor = -1;
    this.currentHandLog = [];
    this.currentHandEvents = [];

    // Create and shuffle deck (crypto-secure)
    this.deck = shuffleSecure(createDeck());

    // Reset player states — sitting-out and busted players don't participate
    this.players.forEach(p => {
      if (p) {
        p.holeCards = [];
        p.mucked = false;
        p.allIn = false;
        p.currentBet = 0;
        p.totalInvested = 0;
        p.startingStack = p.stack;
        p.actions = [];
        p._foldPhase = null;
        p._hasBet = false;
        p._histShare = 0;
        p.wonPot = false;
        p.hand = null;
        p._actedBet = null;
        if (p.sittingOut || p.stack <= 0 || !seats.in.has(p.seatIndex)) {
          p.folded = true;
          p.participatedThisHand = false;
        } else {
          p.folded = false;
          p.participatedThisHand = true;
          // Grow time bank every N hands
          p.handsDealtCount = (p.handsDealtCount || 0) + 1;
          if (p.handsDealtCount % TIME_BANK_GROWTH_HANDS === 0) {
            p.timeBankPreflop = Math.min((p.timeBankPreflop ?? DEFAULT_TIME_BANK_MS) + TIME_BANK_GROWTH_MS, TIME_BANK_CAP_MS);
            p.timeBankPostflop = Math.min((p.timeBankPostflop ?? DEFAULT_TIME_BANK_MS) + TIME_BANK_GROWTH_MS, TIME_BANK_CAP_MS);
            console.log(`[PokerGame ${this.tableId}] ${p.username} time bank grew to ${p.timeBankPreflop}ms pre / ${p.timeBankPostflop}ms post`);
          }
        }
      }
    });

    // Move dealer button — skip sitting-out players and those waiting for the big blind
    this.dealerSeat = seats.dealer;

    // Deal hole cards (only to participating players)
    for (let i = 0; i < 2; i++) {
      this.players.forEach(p => {
        if (p && !p.folded && !p.sittingOut) {
          p.holeCards.push(this.deck.pop());
        }
      });
    }

    // Post blinds — handle heads-up vs multi-way
    // Heads-up: dealer posts SB, other player posts BB.
    // Multi-way: SB is left of dealer, BB is left of SB.
    const isHeadsUp = seats.in.size === 2;
    const sbSeat = seats.sb, bbSeat = seats.bb;
    this.histSbIdx = sbSeat;
    this.histBbIdx = bbSeat;
    // A returning player who chose to post pays a full, live big blind wherever
    // they sit (in the small blind's seat it replaces the small blind).
    const returning = [...seats.in].filter(i => this.players[i].owesBlind && i !== bbSeat);
    const sbPosts = returning.includes(sbSeat) ? this.bigBlind : this.smallBlind;
    this.placeBet(sbSeat, sbPosts);
    this.placeBet(bbSeat, this.bigBlind);
    const returningPosts = returning.filter(i => i !== sbSeat).map(i => {
      const posted = Math.min(this.bigBlind, this.players[i].stack);
      this.placeBet(i, this.bigBlind);
      return [i, posted];
    });
    for (const i of seats.in) { this.players[i].owesBlind = false; this.players[i].postBlindNext = false; }

    // === HAND HISTORY: Log hand start ===
    const now = new Date();
    const yr = now.getFullYear(), mo = String(now.getMonth()+1).padStart(2,'0'), dy = String(now.getDate()).padStart(2,'0');
    const hh = String(now.getHours()).padStart(2,'0'), mm = String(now.getMinutes()).padStart(2,'0'), ss = String(now.getSeconds()).padStart(2,'0');
    this.emitLog(`Satoshi Stacks Hand #${this.getHandId()}: Hold'em No Limit (${this.smallBlind}/${this.bigBlind}) - ${yr}/${mo}/${dy} ${hh}:${mm}:${ss}`, 'header');
    this.emitLog(`Table 'Satoshi Stacks' 6-max Seat #${this.dealerSeat + 1} is the button`, 'header');
    for (let i = 0; i < NUM_SEATS; i++) {
      const p = this.players[i];
      if (p && p.participatedThisHand) {
        this.emitLog(`Seat ${i + 1}: ${p.username} (${p.startingStack} in chips)`, 'header');
      }
    }
    // Post blinds log
    const sbP = this.players[sbSeat];
    const bbP = this.players[bbSeat];
    if (sbP) { this.emitLog(`${sbP.username}: posts ${sbPosts === this.bigBlind && this.bigBlind !== this.smallBlind ? 'big blind' : 'small blind'} ${Math.min(sbPosts, sbP.stack + sbP.currentBet)}${sbPosts !== this.smallBlind ? ' [returning]' : ''}`, 'action'); sbP._hasBet = true; }
    if (bbP) { this.emitLog(`${bbP.username}: posts big blind ${Math.min(this.bigBlind, bbP.stack + bbP.currentBet)}`, 'action'); bbP._hasBet = true; }
    for (const [i, posted] of returningPosts) { this.emitLog(`${this.players[i].username}: posts big blind ${posted} [returning]`, 'action'); this.players[i]._hasBet = true; }
    this.emitLog(`*** HOLE CARDS ***`, 'phase');
    this.recordEvent('deal', { players: this.players.filter(p => p?.participatedThisHand).map(p => ({userId:p.userId,seat:p.seatIndex,cards:[...p.holeCards],startingStack:p.startingStack})) });
    // Emit per-player "Dealt to" lines (each player only sees their own cards)
    if (this.onDealCards) {
      this.players.forEach((p, i) => {
        if (p && p.participatedThisHand && p.holeCards.length === 2) {
          this.onDealCards(p.userId, `Dealt to ${p.username} ${this.cardsStr(p.holeCards)}`);
        }
      });
    }

    // Clear action dedup set for new hand
    this.processedActionIds = new Set();

    // Start preflop action
    // Heads-up: dealer/SB acts first preflop
    // Multi-way: player after BB acts first preflop
    if (isHeadsUp) {
      this.currentPlayerIndex = this.players[sbSeat].allIn ? this.nextActing(sbSeat) : sbSeat;
    } else {
      this.currentPlayerIndex = this.nextActing(bbSeat);
    }

    // Forced blinds can exhaust every stack before anyone acts.
    if (this.currentPlayerIndex === -1 || this.isRoundDone()) this.advancePhase();
    else this.startActionTimer();

    // Snapshot for crash recovery (after blinds posted, before first action)
    this.saveSnapshot();
  }

  /**
   * Process player action
   * @returns {object} { valid: boolean, error?: string }
   */
  processAction(userId, action, amount = 0, { actionId, handCount } = {}) {
    if (handCount !== undefined && handCount !== this.handCount) {
      return { valid: false, error: 'Action belongs to a different hand' };
    }
    if (actionId !== undefined && (typeof actionId !== 'string' || !actionId || actionId.length > 128)) {
      return { valid: false, error: 'Invalid action ID' };
    }
    const actionKey = actionId === undefined ? null : `${userId}:${actionId}`;
    if (actionKey && this.processedActionIds.has(actionKey)) return { valid: true };

    if (!this.handInProgress) return { valid: false, error: 'No hand in progress' };
    if (this.phase === 'showdown') return { valid: false, error: 'Betting is closed' };

    // Sanitize amount — must be a finite non-negative number
    if (typeof amount !== 'number') return { valid: false, error: 'Invalid action amount' };
    if (!Number.isFinite(amount) || amount < 0) amount = 0;
    amount = Math.floor(amount);

    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { valid: false, error: 'Player not found' };
    const currentPlayer = this.players[this.currentPlayerIndex];
    if (!currentPlayer || currentPlayer.userId !== userId) {
      return { valid: false, error: 'Not your turn' };
    }
    if (player.folded || player.allIn) return { valid: false, error: 'Cannot act' };
    if (player.sittingOut) return { valid: false, error: 'Cannot act while sitting out' };

    const idx = player.seatIndex;
    const maxBet = this.getMaxBet();
    const betBeforeAction = player.currentBet;
    const prevMaxBet = maxBet; // capture before action for history logging
    if (action === 'raise') {
      amount = Math.min(amount, player.currentBet + player.stack);
      if ((amount <= maxBet && amount === player.currentBet + player.stack) ||
          (amount > maxBet && !this.players.some(p => p && p !== player && !p.folded && !p.allIn && !p.sittingOut))) action = 'call';
    }

    // Validate action BEFORE touching timers — invalid actions must not
    // reset the timer (prevents stall exploit via repeated bad actions)
    switch (action) {
      case 'fold':
        break; // always valid
      case 'check':
        if (player.currentBet < maxBet) {
          return { valid: false, error: 'Cannot check - must call or fold' };
        }
        break;
      case 'call':
        break; // always valid if it's your turn
      case 'raise': {
        if (!this.canPlayerRaise(player)) {
          return { valid: false, error: 'Betting has not reopened; call or fold' };
        }
        let raiseTotal = amount;
        if (raiseTotal <= maxBet) {
          return { valid: false, error: 'Raise must be higher than current bet' };
        }
        const highestOpponentTotal = Math.max(
          ...this.players.filter((p, i) => p && i !== idx && !p.folded)
            .map(p => p.currentBet + p.stack)
        );
        const isCappedByAllIns = raiseTotal > highestOpponentTotal && highestOpponentTotal <= maxBet;
        if (!isCappedByAllIns) {
          const minRaise = maxBet + Math.max(this.bigBlind, this.lastRaise);
          if (raiseTotal < minRaise && player.stack > raiseTotal - player.currentBet) {
            return { valid: false, error: `Minimum raise is ${minRaise}` };
          }
        }
        break;
      }
      default:
        return { valid: false, error: 'Invalid action' };
    }

    if (actionKey) this.processedActionIds.add(actionKey);

    // Action is valid — now deduct time bank and clear timer
    this.deductTimeBank(player);
    this.clearActionTimer();

    // Execute the validated action
    switch (action) {
      case 'fold':
        player.folded = true;
        player._foldPhase = this.phase;
        this.emitLog(`${player.username}: folds`, 'action');
        break;

      case 'check':
        this.emitLog(`${player.username}: checks`, 'action');
        break;

      case 'call': {
        const callAmount = Math.min(maxBet - player.currentBet, player.stack);
        this.placeBet(idx, callAmount);
        player._hasBet = true;
        if (player.allIn) {
          this.emitLog(`${player.username}: calls ${callAmount} and is all-in`, 'action');
        } else {
          this.emitLog(`${player.username}: calls ${callAmount}`, 'action');
        }
        break;
      }

      case 'raise': {
        let raiseTotal = amount;

        // Cap raise to max possible opponent can match — if all opponents are
        // all-in or folded, the excess over the highest all-in is uncontestable
        // and the action becomes a call, not a raise.
        const highestOpponentTotal = Math.max(
          ...this.players.filter((p, i) => p && i !== idx && !p.folded)
            .map(p => p.currentBet + p.stack)
        );
        const isCappedByAllIns = raiseTotal > highestOpponentTotal && highestOpponentTotal <= maxBet;

        if (isCappedByAllIns) {
          // Everyone else is all-in or folded — treat as a call
          const callAmount = Math.min(maxBet - player.currentBet, player.stack);
          this.placeBet(idx, callAmount);
          player._hasBet = true;
          if (player.allIn) {
            this.emitLog(`${player.username}: calls ${callAmount} and is all-in`, 'action');
          } else {
            this.emitLog(`${player.username}: calls ${callAmount}`, 'action');
          }
          break;
        }

        const raiseAmount = Math.min(raiseTotal - player.currentBet, player.stack);
        this.placeBet(idx, raiseAmount);
        player._hasBet = true;

        // Log in standard format: "bets" if first aggression, "raises X to Y" otherwise
        if (prevMaxBet === 0 || (this.phase === 'preflop' && prevMaxBet <= this.bigBlind && player.currentBet > this.bigBlind)) {
          if (this.phase !== 'preflop' || prevMaxBet === 0) {
            if (player.allIn) this.emitLog(`${player.username}: bets ${player.currentBet} and is all-in`, 'action');
            else this.emitLog(`${player.username}: bets ${player.currentBet}`, 'action');
          } else {
            const raiseBy = player.currentBet - prevMaxBet;
            if (player.allIn) this.emitLog(`${player.username}: raises ${raiseBy} to ${player.currentBet} and is all-in`, 'action');
            else this.emitLog(`${player.username}: raises ${raiseBy} to ${player.currentBet}`, 'action');
          }
        } else {
          const raiseBy = player.currentBet - prevMaxBet;
          if (player.allIn) this.emitLog(`${player.username}: raises ${raiseBy} to ${player.currentBet} and is all-in`, 'action');
          else this.emitLog(`${player.username}: raises ${raiseBy} to ${player.currentBet}`, 'action');
        }

        // Only reopen action if the raise meets the minimum increment.
        // A short all-in above the current bet but below the min raise
        // does not reopen raising, but previous actors must still call or fold.
        const raiseIncrement = player.currentBet - maxBet;
        const minRaiseIncrement = Math.max(this.bigBlind, this.lastRaise);
        if (raiseIncrement >= minRaiseIncrement) {
          this.lastRaise = raiseIncrement;
          this.lastAggressor = idx;
          this.actedThisRound = [player.seatIndex]; // Reset — full raise reopens
        }
        // If short all-in: lastRaise/lastAggressor/actedThisRound stay as-is,
        // so their raise rights depend on the cumulative increase faced.
        break;
      }
    }

    // Record action for hand history / analytics
    const actionRecord = { action, phase: this.phase, amount: player.currentBet - betBeforeAction,
      betTotal: player.currentBet, stackAfter: player.stack, allIn: player.allIn,
      timestamp: new Date().toISOString() };
    player.actions.push(actionRecord);
    this.recordEvent('action', { userId, ...actionRecord });

    player._actedBet = Math.max(maxBet, player.currentBet);
    this.actedThisRound.push(player.seatIndex);

    // If only one player remains (everyone else folded), end immediately
    if (action === 'fold' && this.getActivePlayers().length <= 1) {
      this.advancePhase();
      return { valid: true };
    }

    // Advance to next player or next phase
    this.currentPlayerIndex = this.nextActing(idx);
    if (this.currentPlayerIndex === -1 || this.isRoundDone()) {
      this.advancePhase();
    } else {
      // Start timer for next player
      this.startActionTimer();
    }

    // Snapshot for crash recovery (after every valid action)
    this.saveSnapshot();

    return { valid: true };
  }

  /**
   * Place bet (handles all-in logic)
   */
  placeBet(seatIndex, amount) {
    const p = this.players[seatIndex];
    if (!p) return;

    const actualAmount = Math.min(amount, p.stack);
    p.stack -= actualAmount;
    p.currentBet += actualAmount;
    p.totalInvested += actualAmount;
    this.recordEvent('chips-committed', {userId:p.userId, amount:actualAmount, betTotal:p.currentBet, stackAfter:p.stack});

    if (p.stack === 0) {
      p.allIn = true;
    }
  }

  /**
   * Advance to next phase
   */
  advancePhase() {
    if (!this.handInProgress || this.phase === 'showdown') return;
    this.collectBetsToPot();
    this.actedThisRound = [];
    this.lastRaise = this.bigBlind;
    // The last player to bet or raise on the final street shows first.
    if (this.phase === 'river') this.showdownFirstSeat = this.lastAggressor;
    this.lastAggressor = -1;

    const active = this.getActivePlayers();
    const acting = this.getActingPlayers();

    // Check if hand should end
    if (active.length <= 1) {
      this.endHand();
      return;
    }

    // Run out if only one player can act (all others all-in)
    if (acting.length <= 1) {
      this.dramaticRunOut();
      return;
    }

    switch (this.phase) {
      case 'preflop':
        this.phase = 'flop';
        this.deck.pop(); // Burn card
        this.communityCards.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
        this.emitLog(`*** FLOP *** ${this.cardsStr(this.communityCards.slice(0, 3))}`, 'phase');
        break;

      case 'flop':
        this.phase = 'turn';
        this.deck.pop(); // Burn card
        this.communityCards.push(this.deck.pop());
        this.emitLog(`*** TURN *** ${this.cardsStr(this.communityCards.slice(0, 3))} [${this.cardStr(this.communityCards[3])}]`, 'phase');
        break;

      case 'turn':
        this.phase = 'river';
        this.deck.pop(); // Burn card
        this.communityCards.push(this.deck.pop());
        this.emitLog(`*** RIVER *** ${this.cardsStr(this.communityCards.slice(0, 4))} [${this.cardStr(this.communityCards[4])}]`, 'phase');
        break;

      case 'river':
        this.endHand();
        return;
    }

    // Start new betting round
    this.currentPlayerIndex = this.nextActing(this.dealerSeat);
    
    // Start action timer for first player of new round
    this.startActionTimer();
  }

  /**
   * Dramatic run-out: phased dealing with pauses for all-in showdown.
   * Reveals hole cards first, then deals each street with delays.
   */
  dramaticRunOut() {
    if (!this.handInProgress || this.runoutTimeouts?.length) return;
    this.clearActionTimer();
    this.currentPlayerIndex = -1;
    const prevLen = this.communityCards.length;

    // Phase 0: Set showdown phase to reveal hole cards to all players
    this.phase = 'showdown';
    this.emitLog('*** SHOW DOWN ***', 'phase');

    // Broadcast state so frontends see revealed hole cards
    if (this.onStateChange) this.onStateChange();

    // Build dealing schedule: array of { delay (ms from now), action }
    const steps = [];
    let cumDelay = 2000; // 2s pause after card reveal

    if (prevLen < 3) {
      steps.push({ delay: cumDelay, action: () => {
        this.deck.pop(); // burn
        this.communityCards.push(this.deck.pop(), this.deck.pop(), this.deck.pop());
        this.emitLog(`*** FLOP *** ${this.cardsStr(this.communityCards.slice(0, 3))}`, 'phase');
        if (this.onStateChange) this.onStateChange();
      }});
      cumDelay += 2000; // 2s after flop
    }

    if (prevLen < 4) {
      steps.push({ delay: cumDelay, action: () => {
        this.deck.pop(); // burn
        this.communityCards.push(this.deck.pop());
        this.emitLog(`*** TURN *** ${this.cardsStr(this.communityCards.slice(0, 3))} [${this.cardStr(this.communityCards[3])}]`, 'phase');
        if (this.onStateChange) this.onStateChange();
      }});
      cumDelay += 3000; // 3s after turn (longer pause for drama)
    }

    if (prevLen < 5) {
      steps.push({ delay: cumDelay, action: () => {
        this.deck.pop(); // burn
        this.communityCards.push(this.deck.pop());
        this.emitLog(`*** RIVER *** ${this.cardsStr(this.communityCards.slice(0, 4))} [${this.cardStr(this.communityCards[4])}]`, 'phase');
        if (this.onStateChange) this.onStateChange();
      }});
      cumDelay += 2000; // 2s after river
    }

    // Final step: end hand (evaluates hands, distributes pot, triggers chip fly)
    steps.push({ delay: cumDelay, action: () => {
      this.endHand();
    }});

    // Execute the chain, storing timeout refs for cleanup
    this.runoutTimeouts = [];
    steps.forEach(step => {
      const t = setTimeout(() => { step.action(); this.saveSnapshot(); }, step.delay);
      this.runoutTimeouts.push(t);
    });
  }

  /**
   * Clear any pending dramatic runout timeouts
   */
  /**
   * Showdown procedure. Sets `mucked` on each live hand and returns the order
   * in which hands are shown.
   *
   * - If any player still in the hand is all-in, every live hand is tabled
   *   (hands are turned face up once an all-in is called and betting is over).
   * - Otherwise the last player to bet or raise on the river shows first; with
   *   no river bet, the first live player left of the button does. Showing then
   *   proceeds clockwise, and a player whose hand cannot beat or tie the best
   *   hand already shown mucks without revealing it.
   *
   * A mucked hand is never sent to other players, written to the hand log, or
   * published; only its owner can still see their own cards.
   */
  markMuckedHands(active) {
    active.forEach(p => { p.mucked = false; });
    const first = this.showdownFirstSeat;
    this.showdownFirstSeat = -1;
    const startsAt = Number.isInteger(first) && active.some(p => p.seatIndex === first)
      ? first : (this.dealerSeat + 1) % NUM_SEATS;
    const order = [...active].sort((a, b) =>
      ((a.seatIndex - startsAt + NUM_SEATS) % NUM_SEATS) - ((b.seatIndex - startsAt + NUM_SEATS) % NUM_SEATS));
    if (active.some(p => p.allIn)) return order;
    let best = null;
    for (const p of order) {
      const cmp = !best ? 1 : p.hand.rank > best.rank ? 1
        : p.hand.rank === best.rank ? this.compareTiebreakers(p.hand.tb, best.tb) : -1;
      if (cmp < 0) p.mucked = true;
      else if (cmp > 0) best = p.hand;
    }
    return order;
  }

  clearRunoutTimeouts() {
    if (this.runoutTimeouts) {
      this.runoutTimeouts.forEach(t => clearTimeout(t));
      this.runoutTimeouts = [];
    }
  }

  /**
   * The house's share of a pot. Nothing when the hand ended before the flop.
   */
  computeRake(potTotal) {
    if (!(this.rakeBps > 0) || this.communityCards.length < 3 || !(potTotal > 0)) return 0;
    if (this.players.filter(p => p && p.participatedThisHand).length < this.rakeMinPlayers) return 0;
    let rake = Math.floor(potTotal * this.rakeBps / 10000);
    if (this.rakeCap > 0) rake = Math.min(rake, this.rakeCap);
    return Math.max(0, Math.min(rake, potTotal));
  }

  /**
   * End hand and award pot
   */
  endHand() {
    if (!this.handInProgress) return;
    this.currentPlayerIndex = -1;
    this.handInProgress = false;
    this.clearActionTimer(); // Clear any pending timeout
    this.clearRunoutTimeouts(); // Clear any dramatic runout timeouts
    this.collectBetsToPot();

    const active = this.getActivePlayers();
    const handStartTime = this.handStartedAt || Date.now();
    let winners = [];
    const PHASE_NAMES = { preflop: 'before Flop', flop: 'on the Flop', turn: 'on the Turn', river: 'on the River', showdown: 'on the River' };

    if (active.length <= 1) {
      // Everyone folded - single winner (or no winner if somehow 0 active)
      if (active.length === 1) {
        const rake = this.computeRake(this.pot);
        this.handRake = rake;
        if (rake > 0) this.recordEvent('rake', {amount:rake, pot:this.pot});
        const winAmount = this.pot - rake;
        active[0].stack += winAmount;
        this.recordEvent('payout', {userId:active[0].userId, amount:winAmount, pot:'pot', stackAfter:active[0].stack});
        active[0]._histShare = winAmount;
        winners = [active[0]];
        this.emitLog(`${active[0].username} collected ${winAmount} from pot`, 'winner');
      }
      this.pot = 0;
      this.potChips = [];
    } else {
      // Showdown - evaluate hands
      if (this.phase !== 'showdown') {
        this.phase = 'showdown';
        this.emitLog(`*** SHOW DOWN ***`, 'phase');
      }

      // Evaluate all active players
      active.forEach(p => {
        p.hand = evaluateHand([...p.holeCards, ...this.communityCards]);
      });
      // Decide which hands are tabled and which are mucked unseen.
      const showOrder = this.markMuckedHands(active);

      // Calculate side pots and distribute
      const pots = this.calculateSidePots();
      // The rake comes out of every pot in proportion to its size, before any
      // of it is shared out; leftover single chips come off the pots in order.
      const potTotal = pots.reduce((sum, pot) => sum + pot.amount, 0);
      const rake = this.computeRake(potTotal);
      this.handRake = rake;
      if (rake > 0) {
        let left = rake;
        for (const pot of pots) { const part = Math.floor(rake * pot.amount / potTotal); pot.amount -= part; left -= part; }
        for (const pot of pots) { if (left <= 0) break; const take = Math.min(left, pot.amount); pot.amount -= take; left -= take; }
        this.recordEvent('rake', {amount:rake, pot:potTotal});
      }
      const potResults = [];
      pots.forEach((pot, potIdx) => {
        const potWinners = this.findPotWinners(pot.eligible);
        const share = Math.floor(pot.amount / potWinners.length);
        const remainder = pot.amount - share * potWinners.length;
        const potName = pots.length > 1 ? (potIdx === 0 ? 'main pot' : `side pot #${potIdx}`) : 'pot';

        // Sort winners by seat position left of dealer for remainder distribution
        const sorted = [...potWinners].sort((a, b) => {
          const aDist = (a.seatIndex - this.dealerSeat - 1 + NUM_SEATS) % NUM_SEATS;
          const bDist = (b.seatIndex - this.dealerSeat - 1 + NUM_SEATS) % NUM_SEATS;
          return aDist - bDist;
        });

        sorted.forEach((w, i) => {
          const extra = i < remainder ? 1 : 0;
          w.stack += share + extra;
          this.recordEvent('payout', {userId:w.userId, amount:share+extra, pot:potName, stackAfter:w.stack});
          w._histShare = (w._histShare || 0) + share + extra;
          if (!winners.includes(w)) winners.push(w);
        });

        potResults.push({ pot, potWinners, share, potName });
      });

      // A hand that wins any part of the pot is always tabled.
      winners.forEach(w => { w.mucked = false; });
      // Log the showdown in order. A mucked hand is never written to any log.
      showOrder.forEach(p => {
        if (p.mucked) this.emitLog(`${p.username}: mucks hand`, 'showdown');
        else if (p.holeCards && p.holeCards.length === 2 && p.hand) {
          this.emitLog(`${p.username}: shows ${this.cardsStr(p.holeCards)} (${p.hand.name})`, 'showdown');
        }
      });

      // Track actual amounts each winner received (share + remainder)
      const winnerAmounts = new Map();
      potResults.forEach(({ pot, potWinners, share, potName }) => {
        const remainder = pot.amount - share * potWinners.length;
        const sorted = [...potWinners].sort((a, b) => {
          const aDist = (a.seatIndex - this.dealerSeat - 1 + NUM_SEATS) % NUM_SEATS;
          const bDist = (b.seatIndex - this.dealerSeat - 1 + NUM_SEATS) % NUM_SEATS;
          return aDist - bDist;
        });
        sorted.forEach((w, i) => {
          const actual = share + (i < remainder ? 1 : 0);
          const key = `${w.userId}:${potName}`;
          winnerAmounts.set(key, { player: w, amount: actual, potName });
        });
      });

      // Emit winner logs sorted by amount descending so the biggest winner
      // triggers the frontend chip animation (which fires on the first winner line)
      const sortedWinners = [...winnerAmounts.values()].sort((a, b) => b.amount - a.amount);
      sortedWinners.forEach(({ player: w, amount, potName }) => {
        const src = pots.length > 1 ? ` from ${potName}` : ' from pot';
        this.emitLog(`${w.username} collected ${amount}${src}`, 'winner');
      });

      this.pot = 0;
      this.potChips = [];
    }

    // Mark winners so getGameState can include the flag for frontend highlighting
    this.players.forEach(p => { if (p) p.wonPot = false; });
    winners.forEach(w => { w.wonPot = true; });

    // === HAND HISTORY: Summary ===
    this.emitLog(`*** SUMMARY ***`, 'phase');
    const totalPot = this.players.reduce((s, p) => s + (p ? p.totalInvested || 0 : 0), 0);
    this.emitLog(`Total pot ${totalPot}${this.handRake > 0 ? ` | Rake ${this.handRake}` : ''}`, 'summary');
    if (this.communityCards.length > 0) {
      this.emitLog(`Board ${this.cardsStr(this.communityCards)}`, 'summary');
    }
    for (let i = 0; i < NUM_SEATS; i++) {
      const p = this.players[i];
      if (!p || !p.participatedThisHand) continue;
      const isWinner = winners.includes(p);
      const pos = this.seatPosition(i);
      const label = `Seat ${i + 1}: ${p.username}${pos}`;
      if (p.folded) {
        const phaseName = PHASE_NAMES[p._foldPhase] || 'before Flop';
        const didntBet = !p._hasBet ? " (didn't bet)" : '';
        this.emitLog(`${label} folded ${phaseName}${didntBet}`, 'summary');
      } else if (isWinner) {
        const share = p._histShare || 0;
        if (p.hand && active.length > 1) {
          this.emitLog(`${label} showed ${this.cardsStr(p.holeCards)} and won (${share}) with ${p.hand.name}`, 'summary');
        } else {
          this.emitLog(`${label} collected (${share})`, 'summary');
        }
      } else if (active.includes(p)) {
        if (p.hand && !p.mucked) {
          this.emitLog(`${label} showed ${this.cardsStr(p.holeCards)} and lost with ${p.hand.name}`, 'summary');
        } else {
          this.emitLog(`${label} mucked`, 'summary');
        }
      }
    }

    // === Finish hand history — emit personalized log per player ===
    // Insert "Dealt to <name> [cards]" after "*** HOLE CARDS ***" for each player
    this.recordEvent('settlement', {players:this.players.filter(p => p?.participatedThisHand).map(p => ({userId:p.userId,startingStack:p.startingStack,endingStack:p.stack,invested:p.totalInvested}))});
    const baseLog = [...this.currentHandLog];
    this.emitLog('', 'finish'); // blank line separator
    if (this.onHandComplete) {
      this.players.forEach(p => {
        if (!p || !p.participatedThisHand || p.holeCards.length !== 2) return;
        this.onHandComplete(p.userId, playerHistory(baseLog.join('\n'), {username:p.username,hole_cards:p.holeCards}), this.getHandId());
      });
    }

    // Save hand to database
    this.saveHandToDatabase(handStartTime, winners);

    // Broadcast showdown state with evaluated hands so frontends can dim non-best cards
    if (this.onStateChange) this.onStateChange();

    // Mark busted players as sitting out (they must manually rebuy via nameplate click)
    let hadBust = false;
    this.players.forEach(p => {
      if (p && p.stack <= 0 && !p.sittingOut) {
        p.sittingOut = true;
        p.busted = true;
        hadBust = true;
        this.startSitOutKickTimer(p.userId, BUST_KICK_MS);
        console.log(`[PokerGame ${this.tableId}] ${p.username} busted — 60s to rebuy or kicked`);
      }
    });

    // After a bust the next deal is held, REBUY_PAUSE_MS at most, so the player
    // can buy back in without missing a hand: it goes ahead as soon as they
    // have chips again, or have left.
    this.rebuyPauseUntil = hadBust ? Date.now() + REBUY_PAUSE_MS : 0;

    // Broadcast busted state immediately so players see it
    if (hadBust && this.onStateChange) {
      this.onStateChange();
    }

    // Schedule next hand
    this.scheduleNextHand(hadBust ? 5000 : 3000);
  }

  /** Is the next deal being held for a busted player who may still buy back in? */
  awaitingRebuy() {
    return !this.handInProgress && Date.now() < (this.rebuyPauseUntil || 0) &&
      this.players.some(p => p && p.busted && p.stack <= 0 && !p._pendingRemoval && !p.disconnected);
  }

  scheduleNextHand(delay) {
    clearTimeout(this.handStartTimeout);
    this.handStartTimeout = setTimeout(() => {
      this.handStartTimeout = null;
      // Clean up players who left mid-hand — defer until just before next hand
      // so seats stay visually stable between hands. (Not held back by a rebuy
      // pause: their stacks go back to their accounts here.)
      const leaving = this.players.some(p => p && p._pendingRemoval);
      this.cleanupPendingRemovals();
      // Still holding for a rebuy: look again shortly.
      if (this.awaitingRebuy()) {
        if (leaving && this.onStateChange) this.onStateChange();
        this.scheduleNextHand(Math.max(50, Math.min(1000, this.rebuyPauseUntil - Date.now())));
        return;
      }
      this.rebuyPauseUntil = 0;

      const stillActive = this.players.filter(p => p !== null && p.stack > 0 && !p.sittingOut);
      if (stillActive.length >= 2) {
        this.startNewHand();
      }
      if (this.onStateChange) this.onStateChange();
      if (this.onTableMaybeEmpty) this.onTableMaybeEmpty();
    }, delay);
  }

  /**
   * Save completed hand to database using atomic settlement.
   * Single transaction: hand record + player records + chip updates + snapshot cleanup.
   * Returns the hand id.
   */
  saveHandToDatabase(startTime, winners) {
    try {
      const handId = this.getHandId();
      const completedAt = Math.floor(Date.now() / 1000);
      const startedAt = Math.floor(startTime / 1000);

      // Collect player data and build settlement updates
      const playerData = [];
      const playerUpdates = [];
      this.players.forEach((p, idx) => {
        if (p && p.participatedThisHand) {
          const won = winners.includes(p);
          const endStack = p.stack;
          const startStack = p.startingStack || this.maxBuyin;
          const totalBet = p.totalInvested || 0;

          playerData.push({
            user_id: p.userId,
            username: p.username,
            seat_index: idx,
            starting_stack: startStack,
            ending_stack: endStack,
            total_bet: totalBet,
            hole_cards: p.holeCards || [],
            final_hand: p.hand ? p.hand.name : null,
            position: this.getPositionName(idx),
            actions: p.actions || [],
            won_amount: won ? (endStack - (startStack - totalBet)) : 0
          });

          // Build atomic update entry (replaces separate upsertPlayer + updatePlayerStats calls)
          playerUpdates.push({
            user_id: p.userId,
            username: p.username,
            hands_won: won ? 1 : 0,
            net_result: endStack - startStack,
            current_chips: endStack
          });
        }
      });

      // Build hand record
      const handHistoryText = this.generateHandHistoryText();
      const handData = {
        hand_id: handId,
        table_id: this.tableId,
        started_at: startedAt,
        completed_at: completedAt,
        small_blind: this.smallBlind,
        big_blind: this.bigBlind,
        button_seat: this.dealerSeat,
        pot_total: playerData.reduce((sum, p) => sum + p.total_bet, 0),
        rake: this.handRake || 0,
        real_money: this.realMoney,
        community_cards: this.communityCards,
        hand_history: handHistoryText,
        events: this.currentHandEvents,
        players: playerData
      };

      // Atomic settlement — single transaction for everything
      const result = db.settleHand(handData, playerUpdates, this.realMoney ? this.serializeState() : undefined);
      if (!result.success) {
        console.error(`[Database] Settlement failed for hand ${handId}: ${result.error}`);
        if (this.realMoney) throw new Error(`Hand settlement failed: ${result.error}`);
        return null;
      }

      // NIP-58: Check badge eligibility AFTER atomic settlement
      // (reads from DB to get accurate cumulative stats)
      this.players.forEach((p, idx) => {
        if (p && p.participatedThisHand && this.onBadgeCheck) {
          const won = winners.includes(p);
          const endStack = p.stack;
          const startStack = p.startingStack || this.maxBuyin;
          const totalBet = p.totalInvested || 0;
          const updatedPlayer = db.getPlayer(p.userId);
          this.onBadgeCheck(p.userId, {
            handsPlayed: updatedPlayer ? updatedPlayer.hands_played : 0,
            handsWon: updatedPlayer ? updatedPlayer.hands_won : 0,
            currentChips: endStack,
            handName: p.hand ? p.hand.name : null,
            potSize: playerData.reduce((sum, pd) => sum + pd.total_bet, 0),
            wonAmount: won ? (endStack - (startStack - totalBet)) : 0
          });
        }
      });

      // Hands are never posted anywhere by the server. A player who wants to
      // share one posts it from their own Nostr account (routes/hand-share.js).
      return handId;

    } catch (error) {
      console.error('[Database] Error saving hand:', error);
      if (this.realMoney) throw error;
      // Don't crash the game on DB errors
      return null;
    }
  }

  /**
   * Generate hand history text (standard format)
   * Uses the accumulated currentHandLog from emitLog calls
   */
  generateHandHistoryText() {
    return this.currentHandLog.join('\n');
  }

  /**
   * Get position name for seat
   */
  getPositionName(seatIndex) {
    if (seatIndex === this.dealerSeat) return 'BTN';
    if (seatIndex === this.histSbIdx) return 'SB';
    if (seatIndex === this.histBbIdx) return 'BB';
    return `UTG+${(seatIndex - this.dealerSeat - 3 + NUM_SEATS) % NUM_SEATS}`;
  }

  /**
   * Calculate side pots
   */
  calculateSidePots() {
    const active = this.getActivePlayers();
    const levels = [...new Set(active.map(p => p.totalInvested))].sort((a, b) => a - b);
    const pots = [];
    let prevLevel = 0;

    for (const level of levels) {
      const perPlayer = level - prevLevel;
      if (perPlayer <= 0) continue;

      const eligible = active.filter(p => p.totalInvested >= level);
      let amount = 0;

      // Everyone contributes to this tier
      this.players.forEach(p => {
        if (p) {
          const contrib = Math.min(p.totalInvested, level) - Math.min(p.totalInvested, prevLevel);
          if (contrib > 0) amount += contrib;
        }
      });

      if (amount > 0) {
        pots.push({ amount, eligible });
      }

      prevLevel = level;
    }

    // Departures can forfeit a matched side pot after every contributor has
    // folded. Keep that dead money with the highest remaining live tier.
    const invested = this.players.reduce((sum, p) => sum + (p?.totalInvested || 0), 0);
    const allocated = pots.reduce((sum, pot) => sum + pot.amount, 0);
    if (pots.length && invested > allocated) pots[pots.length - 1].amount += invested - allocated;
    return pots;
  }

  /**
   * Find winners for a pot
   */
  findPotWinners(eligible) {
    let best = { rank: -1, tb: [] };
    let winners = [];

    eligible.forEach(p => {
      const cmp = p.hand.rank > best.rank ? 1 :
                  (p.hand.rank === best.rank ? this.compareTiebreakers(p.hand.tb, best.tb) : -1);
      
      if (cmp > 0) {
        best = p.hand;
        winners = [p];
      } else if (cmp === 0) {
        winners.push(p);
      }
    });

    return winners;
  }

  /**
   * Compare hand tiebreakers
   */
  compareTiebreakers(a, b) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] > b[i]) return 1;
      if (a[i] < b[i]) return -1;
    }
    return 0;
  }

  /**
   * Convert a numeric amount into chip denomination objects (greedy, high-to-low)
   */
  static getChipBreakdown(amount) {
    const result = [];
    let rem = Math.floor(amount);
    for (const def of CHIP_DEFS) {
      if (rem >= def.value) {
        const count = Math.floor(rem / def.value);
        result.push({ ...def, count });
        rem -= count * def.value;
      }
      if (rem === 0) break;
    }
    return result;
  }

  /**
   * Collect bets into pot — converts numeric bets into individual chip
   * denomination objects pushed to potChips[] for visual accumulation.
   * Every chip is always accounted for.
   */
  collectBetsToPot() {
    // An unmatched portion is returned, never counted as a side-pot win.
    const bettors = this.players.filter(p => p && p.currentBet > 0)
      .sort((a, b) => b.currentBet - a.currentBet);
    if (bettors.length) {
      const player = bettors[0];
      const uncalled = player.currentBet - (bettors[1]?.currentBet || 0);
      if (uncalled > 0 && !player.folded) {
        player.currentBet -= uncalled;
        player.totalInvested -= uncalled;
        player.stack += uncalled;
        player.allIn = player.stack === 0;
        this.recordEvent('refund', {userId:player.userId, amount:uncalled, stackAfter:player.stack});
        this.emitLog(`Uncalled bet (${uncalled}) returned to ${player.username}`, 'action');
      }
    }
    for (const p of this.players) {
      if (p && p.currentBet > 0) {
        const chips = PokerGame.getChipBreakdown(p.currentBet);
        for (const denom of chips) {
          for (let j = 0; j < denom.count; j++) {
            this.potChips.push({ value: denom.value, label: denom.label, fill: denom.fill, text: denom.text });
          }
        }
        this.pot += p.currentBet;
        p.currentBet = 0;
      }
    }
  }

  /**
   * Get game state for a specific player (filters opponent hole cards)
   * @param {string} userId - Player requesting state
   * @returns {object} Filtered game state
   */
  getGameState(userId) {
    const own = this.players.find(p => p && p.userId === userId && p.participatedThisHand);
    const history = this.currentHandLog.join('\n').trimEnd();
    return {
      tableId: this.tableId,
      handId: this.getHandId(),
      handStartedAt: this.handStartedAt,
      currentHandHistoryPersonal: !!own,
      currentHandHistory: own ? playerHistory(history, {username:own.username,hole_cards:own.holeCards}) : history,
      players: this.players.map((p, idx) => {
        if (!p) return null;
        
        return {
          userId: p.userId,
          username: p.username,
          nostrName: p.nostrName || null,
          nostrPicture: p.nostrPicture || null,
          lud16: p.lud16 || null,
          stack: p.stack,
          currentBet: p.currentBet,
          folded: p.folded,
          allIn: p.allIn,
          busted: p.busted || false,
          seatIndex: idx,
          sittingOut: p.sittingOut || false,
          sittingOutNextHand: p.sittingOutNextHand || false,
          owesBlind: p.owesBlind || false,
          postBlindNext: p.postBlindNext || false,
          timeBankPreflop: p.timeBankPreflop || 0,
          timeBankPostflop: p.timeBankPostflop || 0,
          // Only show hole cards if:
          // 1. It's the requesting player's own cards
          // 2. Showdown phase and player is active
          holeCards: (p.userId === userId || (this.phase === 'showdown' && !p.folded && !p.mucked))
            ? p.holeCards
            : p.holeCards.length > 0 ? ['??', '??'] : [],
          hand: (this.phase === 'showdown' && !p.folded && (!p.mucked || p.userId === userId)) ? p.hand : null,
          mucked: !!p.mucked,
          wonPot: p.wonPot || false,
          canRaise: this.handInProgress && this.phase !== 'showdown' && this.canPlayerRaise(p)
        };
      }),
      communityCards: this.communityCards,
      pot: this.pot,
      potChips: this.potChips, // Individual chip denomination objects for visual pile
      dealerSeat: this.dealerSeat,
      smallBlindSeat: this.histSbIdx,
      bigBlindSeat: this.histBbIdx,
      currentPlayerIndex: this.currentPlayerIndex,
      phase: this.phase,
      handInProgress: this.handInProgress,
      handCount: this.handCount,
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      minBuyin: this.minBuyin,
      maxBuyin: this.maxBuyin,
      realMoney: this.realMoney,
      rakeBps: this.rakeBps,
      rakeCap: this.rakeCap,
      rakeMinPlayers: this.rakeMinPlayers,
      // Set while the next deal waits for a busted player to buy back in (a time in ms).
      rebuyPauseUntil: this.awaitingRebuy() ? this.rebuyPauseUntil : null,
      lastRaise: this.lastRaise,
      currentBetToCall: this.getMaxBet(),
      yourTurn: this.handInProgress && this.phase !== 'showdown' && this.players[this.currentPlayerIndex]?.userId === userId
    };
  }

  // Helper methods
  getMaxBet() {
    return Math.max(...this.players.filter(p => p).map(p => p.currentBet),
      this.handInProgress && this.phase === 'preflop' ? this.bigBlind : 0);
  }

  getActivePlayers() {
    return this.players.filter(p => p && !p.folded);
  }

  getActingPlayers() {
    return this.players.filter(p => p && !p.folded && !p.allIn && !p.sittingOut);
  }

  nextSeat(current) {
    for (let i = 1; i <= NUM_SEATS; i++) {
      const idx = (current + i) % NUM_SEATS;
      if (this.players[idx]) return idx;
    }
    return current;
  }

  /**
   * Next active (non-sitting-out) seat — used for dealer/blinds assignment
   * Skips empty seats AND sitting-out players
   */
  nextActiveSeat(current) {
    for (let i = 1; i <= NUM_SEATS; i++) {
      const idx = (current + i) % NUM_SEATS;
      const p = this.players[idx];
      if (p && !p.sittingOut && p.stack > 0) return idx;
    }
    return current;
  }

  nextActing(current) {
    for (let i = 1; i <= NUM_SEATS; i++) {
      const idx = (current + i) % NUM_SEATS;
      const p = this.players[idx];
      if (p && !p.folded && !p.allIn && !p.sittingOut) {
        if (!this.actedThisRound.includes(p.seatIndex) || p.currentBet < this.getMaxBet()) return idx;
      }
    }
    return -1; // No one left to act
  }

  canPlayerRaise(player) {
    if (player.folded || player.allIn || player.sittingOut) return false;
    const maxBet = this.getMaxBet();
    const opponentCanBet = this.players.some(p => p && p !== player && !p.folded && !p.allIn && !p.sittingOut);
    if (!opponentCanBet || player.stack + player.currentBet <= maxBet) return false;
    return !this.actedThisRound.includes(player.seatIndex) || player._actedBet === 0 ||
      maxBet - (player._actedBet ?? player.currentBet) >= Math.max(this.bigBlind, this.lastRaise);
  }

  isRoundDone() {
    const acting = this.getActingPlayers();
    const maxBet = this.getMaxBet();
    
    // No betting into a dry side pot: the lone actor only responds if owing chips.
    // Compare against what the remaining opponents actually have in front of
    // them, not the preflop big-blind floor: when a big blind is all-in for no
    // more than the lone actor has already posted, there is nothing to decide,
    // and asking would let a timeout fold a hand that is already covered.
    if (acting.length <= 1) {
      return acting.every(p => p.currentBet >= Math.max(0, ...this.players
        .filter(o => o && o !== p && !o.folded).map(o => o.currentBet)));
    }

    // Round is done if all acting players have:
    // 1. Acted this round
    // 2. Matched the current bet
    return acting.every(p => 
      this.actedThisRound.includes(p.seatIndex) && p.currentBet === maxBet
    );
  }

  // ==================== TIMEOUT & DISCONNECT HANDLING ====================

  /**
   * Start two-phase action timer for current player:
   *   Phase 1: Base timer (15s) — no time bank deducted
   *   Phase 2: Time bank — auto-activates if player has chips invested, deducts from pool
   */
  startActionTimer() {
    this.clearActionTimer();

    const playerIndex = this.currentPlayerIndex;
    if (!this.handInProgress || this.phase === 'showdown' || playerIndex === -1) return;

    const player = this.players[playerIndex];
    if (!player || player.sittingOut || player.folded || player.allIn) return;

    // Determine which time bank pool to use
    const isPreflop = this.phase === 'preflop';
    const tbPool = isPreflop ? (player.timeBankPreflop || 0) : (player.timeBankPostflop || 0);

    // Track timer state for time bank deduction
    this.timerPhase = 'base';           // 'base' or 'timebank'
    this.timerPlayerIndex = playerIndex; // Which player this timer belongs to
    this.timeBankStartedAt = null;       // When time bank phase started

    console.log(`[PokerGame ${this.tableId}] Starting ${BASE_ACTION_MS / 1000}s base timer for ${player.username} (time bank: ${Math.round(tbPool / 1000)}s ${isPreflop ? 'pre' : 'post'})`);

    // Phase 1: Base timer
    this.actionTimeout = setTimeout(() => {
      // SAFETY GUARD: Verify this timer is still for the current player
      if (this.currentPlayerIndex !== playerIndex) {
        console.log(`[PokerGame ${this.tableId}] Stale base timer for seat ${playerIndex} (current is ${this.currentPlayerIndex}) — ignoring`);
        return;
      }

      console.log(`[PokerGame ${this.tableId}] Base timer expired for ${player.username}`);

      // Check if player has chips invested in this pot
      const hasInvestment = player.totalInvested > 0 || player.currentBet > 0;
      const currentTbPool = isPreflop ? (player.timeBankPreflop || 0) : (player.timeBankPostflop || 0);

      if (!hasInvestment || currentTbPool <= 0) {
        // No investment or no time bank — timeout immediately
        console.log(`[PokerGame ${this.tableId}] No investment or empty time bank — immediate timeout`);
        this.handleTimeout(playerIndex);
        return;
      }

      // Phase 2: Time bank — auto-activate
      this.timerPhase = 'timebank';
      this.timeBankStartedAt = Date.now();

      console.log(`[PokerGame ${this.tableId}] Time bank activated for ${player.username}: ${Math.round(currentTbPool / 1000)}s`);

      // Notify frontend of time bank activation
      if (this.onTimeBankStart) {
        this.onTimeBankStart(playerIndex, currentTbPool);
      }

      this.actionTimeout = setTimeout(() => {
        // SAFETY GUARD: Verify this timer is still for the current player
        if (this.currentPlayerIndex !== playerIndex) {
          console.log(`[PokerGame ${this.tableId}] Stale time bank timer for seat ${playerIndex} (current is ${this.currentPlayerIndex}) — ignoring`);
          return;
        }

        // Fully deplete the time bank pool
        if (isPreflop) {
          player.timeBankPreflop = 0;
        } else {
          player.timeBankPostflop = 0;
        }

        console.log(`[PokerGame ${this.tableId}] Time bank expired for ${player.username}`);
        this.handleTimeout(playerIndex);
      }, currentTbPool);

    }, BASE_ACTION_MS);

    // Notify frontend to start countdown (sends both base and time bank info)
    if (this.onTimerStart) {
      this.onTimerStart(playerIndex, BASE_ACTION_MS, {
        timeBankMs: tbPool,
        isPreflop: isPreflop
      });
    }
  }

  /**
   * Clear action timer and all related state
   */
  clearActionTimer() {
    if (this.actionTimeout) {
      clearTimeout(this.actionTimeout);
      this.actionTimeout = null;
    }
  }

  /**
   * Deduct used time bank after player acts during time bank phase
   */
  deductTimeBank(player) {
    if (this.timerPhase !== 'timebank' || !this.timeBankStartedAt) return;

    const elapsed = Date.now() - this.timeBankStartedAt;
    const isPreflop = this.phase === 'preflop';

    if (isPreflop) {
      player.timeBankPreflop = Math.max(0, (player.timeBankPreflop || 0) - elapsed);
      console.log(`[PokerGame ${this.tableId}] ${player.username} used ${Math.round(elapsed / 1000)}s of pre-flop time bank (${Math.round(player.timeBankPreflop / 1000)}s remaining)`);
    } else {
      player.timeBankPostflop = Math.max(0, (player.timeBankPostflop || 0) - elapsed);
      console.log(`[PokerGame ${this.tableId}] ${player.username} used ${Math.round(elapsed / 1000)}s of post-flop time bank (${Math.round(player.timeBankPostflop / 1000)}s remaining)`);
    }

    this.timerPhase = 'base';
    this.timeBankStartedAt = null;
  }

  /**
   * Handle timeout — auto-check if possible, auto-fold if owes chips.
   * 1 timeout = sit out next hand.
   */
  handleTimeout(playerIndex) {
    if (!this.handInProgress || this.phase === 'showdown') return;
    // SAFETY GUARD: Verify this is actually the current player
    if (this.currentPlayerIndex !== playerIndex) {
      console.log(`[PokerGame ${this.tableId}] handleTimeout called for seat ${playerIndex} but current is ${this.currentPlayerIndex} — ignoring stale callback`);
      return;
    }

    const player = this.players[playerIndex];
    if (!player) return;

    const maxBet = this.getMaxBet();
    const canCheck = player.currentBet >= maxBet;

    if (canCheck) {
      // Auto-check
      console.log(`[PokerGame ${this.tableId}] Auto-checking ${player.username} (timeout, can check)`);
      this.emitLog(`${player.username}: checks [timeout]`, 'action');
    } else {
      // Auto-fold
      console.log(`[PokerGame ${this.tableId}] Auto-folding ${player.username} (timeout, owes chips)`);
      player.folded = true;
      player._foldPhase = this.phase;
      this.emitLog(`${player.username}: folds [timeout]`, 'action');
    }

    const actionRecord = { action: canCheck ? 'check' : 'fold', phase: this.phase, amount: 0, betTotal: player.currentBet, stackAfter: player.stack, timeout: true, timestamp: new Date().toISOString() };
    player.actions.push(actionRecord);
    this.recordEvent('action', {userId: player.userId, ...actionRecord});

    // 1 timeout = sit out next hand
    player.sittingOutNextHand = true;
    console.log(`[PokerGame ${this.tableId}] ${player.username} will sit out next hand (timeout)`);

    player._actedBet = maxBet;
    this.actedThisRound.push(player.seatIndex);

    // If only one player remains after a timeout fold, end immediately
    if (player.folded && this.getActivePlayers().length <= 1) {
      this.advancePhase();
    } else {
      // Advance to next player
      this.currentPlayerIndex = this.nextActing(playerIndex);
      if (this.currentPlayerIndex === -1 || this.isRoundDone()) {
        this.advancePhase();
      } else {
        this.startActionTimer();
      }
    }

    // Broadcast state change
    if (this.onStateChange) {
      this.onStateChange();
    }
  }

  /**
   * Start timer to kick player after 5 minutes of sitting out
   */
  startSitOutKickTimer(userId, duration = SIT_OUT_KICK_MS) {
    // Clear existing timer if any
    if (this.sitOutKickTimers.has(userId)) {
      clearTimeout(this.sitOutKickTimers.get(userId));
    }

    const timer = setTimeout(() => {
      console.log(`[PokerGame ${this.tableId}] Kicking player ${userId} (idle ${duration / 1000}s)`);
      this.removePlayer(userId);
      this.sitOutKickTimers.delete(userId);

      if (this.onStateChange) {
        this.onStateChange();
      }

      // Notify server to check if table is now empty and should be destroyed
      if (this.onTableMaybeEmpty) {
        this.onTableMaybeEmpty();
      }
    }, duration);

    this.sitOutKickTimers.set(userId, timer);
  }

  /**
   * Decide who plays the next hand and where the button and blinds sit.
   *
   * A player who owes a blind (they sat out while the big blind passed their
   * seat, or sat down at a running game) is dealt in only when
   *   - they chose to post a big blind now (postBlindNext), or
   *   - the big blind reaches their seat, which they then post as usual.
   * Until then they stay seated and are skipped. With fewer than two other
   * players there is nobody to be unfair to, so the debt is dropped.
   */
  seatHand() {
    const ready = p => p && p.stack > 0 && !p.sittingOut;
    const waiting = p => ready(p) && p.owesBlind && !p.postBlindNext;
    // -1 until the table's first hand: with no blind yet posted, nobody has missed one.
    const prevBb = Number.isInteger(this.histBbIdx) && this.histBbIdx >= 0 ? this.histBbIdx : null;
    if (this.players.filter(p => ready(p) && !waiting(p)).length < 2 || prevBb === null) {
      for (const p of this.players) if (ready(p)) { p.owesBlind = false; p.postBlindNext = false; }
    }
    const inSeats = new Set(this.players.filter(p => ready(p) && !waiting(p)).map(p => p.seatIndex));
    const step = (from, dir) => {
      for (let i = 1; i <= NUM_SEATS; i++) { const idx = (from + dir * i + NUM_SEATS * i) % NUM_SEATS; if (inSeats.has(idx)) return idx; }
      return from;
    };
    let dealer = step(this.dealerSeat, 1);
    let sb = inSeats.size === 2 ? dealer : step(dealer, 1);
    let bb = step(sb, 1);
    if (prevBb !== null) {
      // The big blind is about to pass a waiting player: it stops at their seat
      // instead. The small blind and button fall on the players just before them.
      for (let i = (prevBb + 1) % NUM_SEATS; i !== bb; i = (i + 1) % NUM_SEATS) {
        if (!waiting(this.players[i])) continue;
        inSeats.add(i);
        bb = i; sb = step(bb, -1); dealer = step(sb, -1);
        break;
      }
      // Anyone seated but not playing whom the big blind now passes has missed it.
      if (prevBb !== bb) for (let i = (prevBb + 1) % NUM_SEATS; i !== bb; i = (i + 1) % NUM_SEATS) {
        const p = this.players[i];
        if (p && !inSeats.has(i) && !p._pendingRemoval) p.owesBlind = true;
      }
    }
    return { in: inSeats, dealer, sb, bb };
  }

  /**
   * A player who owes a blind chooses: post a big blind and play the next
   * hand (true), or wait for the big blind to reach their seat (false).
   */
  setPostBlind(userId, post) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { success: false, error: 'Player not found' };
    if (!player.owesBlind) return { success: false, error: 'You do not owe a blind' };
    player.postBlindNext = !!post;
    this.logPlayerStatus(player, post ? 'will post the big blind to play the next hand' : 'waits for the big blind');
    return { success: true, postBlindNext: player.postBlindNext };
  }

  /**
   * Allow player to sit back in.
   * If the big blind passed their seat while they sat out, they owe a blind:
   * they are dealt in when the big blind reaches them, or sooner if they
   * choose to post one (setPostBlind). See seatHand().
   */
  sitBackIn(userId) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { success: false, error: 'Player not found' };
    if (!player.sittingOut) return { success: false, error: 'Not sitting out' };
    // An empty stack cannot be dealt in; returning would only cancel the bust
    // timer and hold the seat indefinitely.
    if (player.stack <= 0) return { success: false, error: 'Add chips before sitting back in' };

    player.sittingOut = false;
    this.logPlayerStatus(player, 'returns to table for next hand');
    player.sitOutTime = null;
    player.sittingOutNextHand = false; // Cancel pending sit-out too

    // Cancel kick timer
    if (this.sitOutKickTimers.has(userId)) {
      clearTimeout(this.sitOutKickTimers.get(userId));
      this.sitOutKickTimers.delete(userId);
    }

    player.postBlindNext = false;
    console.log(`[PokerGame ${this.tableId}] ${player.username} sat back in${player.owesBlind ? ' — owes a blind' : ' — will play next hand'}`);

    // If no hand is in progress and enough players, schedule a new hand
    const activePlayers = this.players.filter(p => p !== null && p.stack > 0 && !p.sittingOut);
    if (activePlayers.length >= 2 && !this.handInProgress && !this.handStartTimeout) {
      this.handStartTimeout = setTimeout(() => {
        this.handStartTimeout = null;
        this.startNewHand();
        if (this.onStateChange) {
          this.onStateChange();
        }
      }, 2000);
    }

    return { success: true, owesBlind: !!player.owesBlind };
  }

  /**
   * Voluntary sit out — toggle sit-out-next-hand or sit out immediately
   */
  voluntarySitOut(userId) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { success: false, error: 'Player not found' };
    if (player.sittingOut) return { success: false, error: 'Already sitting out' };

    // Toggle: if already set to sit out next hand, cancel it
    if (player.sittingOutNextHand) {
      player.sittingOutNextHand = false;
      this.logPlayerStatus(player, 'cancels sit out next hand');
      console.log(`[PokerGame ${this.tableId}] ${player.username} cancelled voluntary sit-out`);
      return { success: true, cancelled: true };
    }

    // If hand is in progress and player is still active, defer to next hand
    if (this.handInProgress && player.participatedThisHand && !player.folded) {
      player.sittingOutNextHand = true;
      this.logPlayerStatus(player, 'will sit out next hand');
      console.log(`[PokerGame ${this.tableId}] ${player.username} will sit out next hand (voluntary)`);
      return { success: true, deferred: true };
    }

    // Otherwise sit out immediately
    player.sittingOut = true;
    this.logPlayerStatus(player, 'sits out');
    player.sitOutTime = Date.now();
    this.startSitOutKickTimer(userId);
    console.log(`[PokerGame ${this.tableId}] ${player.username} sat out (voluntary)`);
    return { success: true };
  }

  /**
   * Put paid-for chips in front of a seated player whose stack is empty (a
   * real-money player buying back in after busting). The caller has debited
   * the account in the same transaction. Never during a hand they are in,
   * and never on top of chips they still hold.
   */
  addChips(userId, amount) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { success: false, error: 'Player not found' };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { success: false, error: 'Invalid amount' };
    if (player.stack > 0) return { success: false, error: 'You still have chips at this table' };
    if (player._pendingRemoval || (this.handInProgress && player.participatedThisHand)) return { success: false, error: 'Wait for the hand to end before buying back in' };
    player.stack = amount;
    player.busted = false;
    player.sittingOut = false;
    player.sittingOutNextHand = false;
    player.sitOutTime = null;
    this.logPlayerStatus(player, `adds ${amount} chips (stack ${amount})`);
    if (this.sitOutKickTimers.has(userId)) {
      clearTimeout(this.sitOutKickTimers.get(userId));
      this.sitOutKickTimers.delete(userId);
    }
    const ready = this.players.filter(p => p !== null && p.stack > 0 && !p.sittingOut);
    if (ready.length >= 2 && !this.handInProgress && !this.handStartTimeout) {
      this.handStartTimeout = setTimeout(() => {
        this.handStartTimeout = null;
        this.startNewHand();
        if (this.onStateChange) this.onStateChange();
      }, 2000);
    }
    return { success: true, stack: player.stack };
  }

  /**
   * Add paid-for chips to a stack that is still in play (a real-money player
   * topping up). The caller has debited the account in the same transaction.
   * Never to a player in the current hand, and never past the table maximum.
   */
  topUpChips(userId, amount) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { success: false, error: 'Player not found' };
    if (!Number.isSafeInteger(amount) || amount <= 0) return { success: false, error: 'Invalid amount' };
    if (this.persistenceFailed) return { success: false, error: 'Table paused: persistence needs operator attention' };
    if (player._pendingRemoval || player.busted) return { success: false, error: 'This seat cannot be topped up' };
    if (this.handInProgress && player.participatedThisHand) return { success: false, error: 'Wait for the hand to end before adding chips' };
    if (player.stack + amount > this.maxBuyin) return { success: false, error: 'That is more than the table maximum' };
    player.stack += amount;
    this.logPlayerStatus(player, `adds ${amount} chips (stack ${player.stack})`);
    return { success: true, stack: player.stack };
  }

  /**
   * Rebuy — set player stack to chosen amount (2000-10000).
   * Only allowed when not in an active hand (folded or between hands).
   */
  rebuy(userId, amount) {
    const player = this.players.find(p => p && p.userId === userId);
    if (!player) return { success: false, error: 'Player not found' };

    // Real-money tables: a "rebuy" mints free chips (player.stack = buyIn below),
    // which would create sats from nothing. Forbid it — adding chips on a real-money
    // table must go through a new Lightning deposit. Defense-in-depth (the socket
    // layer also blocks rebuy on real-money tables).
    if (this.realMoney) {
      return { success: false, error: 'Real-money tables require a new Lightning deposit to add chips' };
    }

    // Can't rebuy mid-hand if you're still active
    if (this.handInProgress && player.participatedThisHand && !player.folded) {
      return { success: false, error: 'Cannot rebuy during an active hand' };
    }

    if (player.stack >= this.maxBuyin) {
      return { success: false, error: 'Stack is already at or above max buy-in' };
    }

    if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) {
      return { success: false, error: 'Buy-in must be a non-negative safe integer' };
    }
    const buyIn = typeof amount === 'number' ? Math.max(this.minBuyin, Math.min(this.maxBuyin, Math.floor(amount))) : this.maxBuyin;
    if (buyIn <= player.stack) return { success: false, error: 'Buy-in must increase your stack' };
    const addedChips = buyIn - player.stack;
    player.stack = buyIn;
    this.logPlayerStatus(player, `adds ${addedChips} chips (stack ${buyIn})`);
    player.busted = false;
    player.sittingOut = false;
    // Cancel kick timer since player is back
    if (this.sitOutKickTimers.has(userId)) {
      clearTimeout(this.sitOutKickTimers.get(userId));
      this.sitOutKickTimers.delete(userId);
    }
    console.log(`[PokerGame ${this.tableId}] ${player.username} rebought → ${buyIn} chips`);

    // If enough players and no hand scheduled, start one
    const activePlayers = this.players.filter(p => p !== null && p.stack > 0 && !p.sittingOut);
    if (activePlayers.length >= 2 && !this.handInProgress && !this.handStartTimeout) {
      this.handStartTimeout = setTimeout(() => {
        this.handStartTimeout = null;
        this.startNewHand();
        if (this.onStateChange) {
          this.onStateChange();
        }
      }, 2000);
    }

    return { success: true, chips: buyIn };
  }

  // ==================== STATE SERIALIZATION (Crash Recovery) ====================

  /**
   * Serialize full game state for crash recovery snapshot.
   * Captures everything needed to reconstruct a hand in progress.
   */
  serializeState() {
    return {
      tableId: this.tableId,
      smallBlind: this.smallBlind,
      bigBlind: this.bigBlind,
      minBuyin: this.minBuyin,
      maxBuyin: this.maxBuyin,
      realMoney: this.realMoney,
      rakeBps: this.rakeBps,
      rakeCap: this.rakeCap,
      rakeMinPlayers: this.rakeMinPlayers,
      handRake: this.handRake,
      players: this.players.map(p => {
        if (!p) return null;
        return {
          userId: p.userId,
          username: p.username,
          nostrName: p.nostrName,
          nostrPicture: p.nostrPicture,
          lud16: p.lud16,
          stack: p.stack,
          holeCards: p.holeCards,
          mucked: !!p.mucked,
          folded: p.folded,
          allIn: p.allIn,
          currentBet: p.currentBet,
          totalInvested: p.totalInvested,
          seatIndex: p.seatIndex,
          sittingOut: p.sittingOut,
          disconnected: p.disconnected,
          participatedThisHand: p.participatedThisHand,
          startingStack: p.startingStack,
          actions: p.actions,
          _actedBet: p._actedBet,
          _foldPhase: p._foldPhase,
          _hasBet: p._hasBet,
          _histShare: p._histShare,
          wonPot: p.wonPot,
          _pendingRemoval: p._pendingRemoval || false,
          timeBankPreflop: p.timeBankPreflop,
          timeBankPostflop: p.timeBankPostflop,
          handsDealtCount: p.handsDealtCount,
          sittingOutNextHand: p.sittingOutNextHand,
          owesBlind: p.owesBlind || false,
          postBlindNext: p.postBlindNext || false,
          busted: p.busted || false
        };
      }),
      deck: [...this.deck],
      communityCards: [...this.communityCards],
      pot: this.pot,
      potChips: this.potChips.map(c => ({ ...c })),
      dealerSeat: this.dealerSeat,
      currentPlayerIndex: this.currentPlayerIndex,
      phase: this.phase,
      lastRaise: this.lastRaise,
      actedThisRound: [...this.actedThisRound],
      handInProgress: this.handInProgress,
      handCount: this.handCount,
      handStartedAt: this.handStartedAt,
      lastAggressor: this.lastAggressor,
      showdownFirstSeat: this.showdownFirstSeat ?? -1,
      currentHandLog: [...this.currentHandLog],
      currentHandId: this.getHandId(),
      currentHandEvents: this.currentHandEvents.map(event => structuredClone(event)),
      histSbIdx: this.histSbIdx,
      histBbIdx: this.histBbIdx,
      processedActionIds: [...(this.processedActionIds || [])],
    };
  }

  /**
   * Reconstruct a PokerGame from a serialized snapshot.
   * Restores all hand state so the game can resume after server restart.
   * Note: callbacks (onStateChange, onTimerStart, etc.) must be re-wired by the caller.
   */
  static deserializeState(snapshot, { expectedRealMoney } = {}) {
    if (typeof expectedRealMoney === 'boolean' && !!snapshot.realMoney !== expectedRealMoney) {
      throw new Error('Snapshot money mode differs from configuration; reconcile before switching modes');
    }
    const game = new PokerGame(snapshot.tableId, {
      smallBlind: snapshot.smallBlind || 50,
      bigBlind: snapshot.bigBlind || 100,
      minBuyin: snapshot.minBuyin || 2000,
      maxBuyin: snapshot.maxBuyin || 10000,
      realMoney: !!snapshot.realMoney,
      rakeBps: snapshot.rakeBps,
      rakeCap: snapshot.rakeCap,
      rakeMinPlayers: snapshot.rakeMinPlayers,
    });
    game.handRake = snapshot.handRake || 0;

    // Restore players
    game.players = snapshot.players.map(p => {
      if (!p) return null;
      return {
        userId: p.userId,
        username: p.username,
        nostrName: p.nostrName,
        nostrPicture: p.nostrPicture,
        lud16: p.lud16,
        stack: p.stack,
        holeCards: p.holeCards || [],
        mucked: !!p.mucked,
        folded: p.folded,
        allIn: p.allIn,
        currentBet: p.currentBet,
        totalInvested: p.totalInvested,
        seatIndex: p.seatIndex,
        sittingOut: p.sittingOut,
        disconnected: p.disconnected,
        participatedThisHand: p.participatedThisHand,
        startingStack: p.startingStack,
        actions: p.actions || [],
        _actedBet: p._actedBet,
        _foldPhase: p._foldPhase,
        _hasBet: p._hasBet,
        _histShare: p._histShare,
        wonPot: p.wonPot || false,
        _pendingRemoval: p._pendingRemoval || false,
        timeBankPreflop: p.timeBankPreflop ?? DEFAULT_TIME_BANK_MS,
        timeBankPostflop: p.timeBankPostflop ?? DEFAULT_TIME_BANK_MS,
        handsDealtCount: p.handsDealtCount || 0,
        sittingOutNextHand: p.sittingOutNextHand || false,
        owesBlind: p.owesBlind || false,
        postBlindNext: p.postBlindNext || false,
        busted: p.busted || false
      };
    });

    game.deck = snapshot.deck || [];
    game.communityCards = snapshot.communityCards || [];
    game.pot = snapshot.pot || 0;
    game.potChips = (snapshot.potChips || []).map(c => ({ ...c }));
    game.dealerSeat = snapshot.dealerSeat;
    game.currentPlayerIndex = snapshot.currentPlayerIndex;
    game.phase = snapshot.phase;
    game.lastRaise = snapshot.lastRaise;
    game.actedThisRound = snapshot.actedThisRound || [];
    game.handInProgress = snapshot.handInProgress;
    game.handCount = snapshot.handCount || 0;
    game.handStartedAt = snapshot.handStartedAt || Date.now();
    game.lastAggressor = snapshot.lastAggressor;
    game.showdownFirstSeat = snapshot.showdownFirstSeat ?? -1;
    game.currentHandLog = snapshot.currentHandLog || [];
    game.currentHandId = snapshot.currentHandId || (snapshot.handStartedAt ? `${snapshot.tableId}-${snapshot.handStartedAt}-${snapshot.handCount}` : null);
    game.currentHandEvents = snapshot.currentHandEvents || [];
    game.histSbIdx = snapshot.histSbIdx;
    game.histBbIdx = snapshot.histBbIdx;
    game.processedActionIds = new Set(snapshot.processedActionIds || []);

    return game;
  }

  /**
   * Persist current state as a snapshot for crash recovery.
   * Called after every mutation (action, blind post, phase advance).
   */
  saveSnapshot() {
    if (!this.handInProgress && !this.realMoney) return;
    const handId = this.getHandId() || `${this.tableId}-idle`;
    try {
      db.saveHandSnapshot(this.tableId, handId, this.serializeState());
    } catch (error) {
      console.error(`[PokerGame ${this.tableId}] Failed to save snapshot:`, error);
      if (this.realMoney) throw error;
    }
  }
}

// Every monetary engine mutation and its table snapshot commit together. This
// also covers idle tables and the last hand before a restart. SQLite nested
// transactions compose with deposit consumption and withdrawal reservation.
for (const name of ['addPlayer', 'removePlayer', 'cleanupPendingRemovals', 'startNewHand',
  'processAction', 'advancePhase', 'endHand', 'voluntarySitOut', 'sitBackIn', 'handleTimeout', 'setDisconnected']) {
  const mutate = PokerGame.prototype[name];
  if (!mutate) continue;
  PokerGame.prototype[name] = function (...args) {
    if (!this.realMoney) return mutate.apply(this, args);
    if (this.persistenceFailed) throw new Error('Table paused: persistence needs operator attention');
    if (name === 'addPlayer' && this.players.every(Boolean) && !this.players.some(p => p.userId === args[0])) {
      throw new Error('Table is full (6/6 seats occupied)');
    }
    const before = this.serializeState();
    try {
      return db.db.transaction(() => {
        const result = mutate.apply(this, args);
        this.saveSnapshot();
        return result;
      })();
    } catch (error) {
      this.clearActionTimer();
      this.clearRunoutTimeouts();
      clearTimeout(this.handStartTimeout);
      for (const timer of this.sitOutKickTimers.values()) clearTimeout(timer);
      Object.assign(this, PokerGame.deserializeState(before));
      this.persistenceFailed = true;
      throw error;
    }
  };
}

module.exports = PokerGame;
