/**
 * Database Layer for SatoshiStacks
 * SQLite database for hand history, player stats, and table state
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// DB path: SATOSHISTACKS_DB_PATH overrides (tests use ':memory:' for a hermetic,
// throwaway database). Default is the on-disk dev/prod file.
const dbPath = process.env.SATOSHISTACKS_DB_PATH || path.join(__dirname, 'db', 'satoshistacks.db');
if (dbPath !== ':memory:') {
  const dbDir = path.dirname(dbPath);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
}
const isdev = process.env.NODE_ENV !== 'production';
const db = new Database(dbPath, isdev ? { verbose: console.log } : {});

// Enable foreign keys and WAL mode for better concurrent read/write performance
db.pragma('foreign_keys = ON');
db.pragma('journal_mode = WAL');
// Wait (up to 5s) on a locked database instead of immediately throwing
// SQLITE_BUSY — covers transient WAL write contention in production and
// concurrent opens by parallel test processes.
db.pragma('busy_timeout = 5000');

// ==================== WHICH MONEY LEDGER ====================
// The site keeps one real-money ledger per process. Lightning (sats) uses the
// original tables. Scruple (grains) uses an identical set with the xsl_ prefix,
// so the two currencies can never be added together, and switching between
// them never rewrites the other's history. In the xsl_ tables every *_sats
// column holds GRAINS; the column names are kept so one set of ledger
// functions serves both.
const MONEY_PREFIX = process.env.SCRUPLE_ENABLED === 'true' ? 'xsl_' : '';
const MONEY_UNIT = MONEY_PREFIX ? 'grains' : 'sats';
const LEDGER = `${MONEY_PREFIX}ledger_entries`;
const TRANSFERS = `${MONEY_PREFIX}account_transfers`;
const CREDITS = `${MONEY_PREFIX}wallet_credits`;
const INTENTS = `${MONEY_PREFIX}deposit_invoice_intents`;
const FEE_BUDGETS = `${MONEY_PREFIX}withdrawal_fee_budgets`;
const EVENTS = `${MONEY_PREFIX}payment_events`;

// Both ledgers always exist, whichever one is active.
function createMoneySchema(p) {
  // Append-only. Every unit crossing the boundary is one row.
  // UNIQUE(payment_hash,direction) makes double-credit / double-withdraw
  // physically impossible at the storage layer (not just in code).
  // Deposit status:    pending -> settled | expired | canceled | settled_unseated | amount_mismatch
  // Withdrawal status: reserved -> in_flight -> succeeded | failed -> refunded
  //   (a refund is ONLY legal from `failed`; in_flight/unknown never auto-transitions)
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${p}ledger_entries (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      TEXT    NOT NULL,
      table_id     TEXT    NOT NULL,
      direction    TEXT    NOT NULL CHECK (direction IN ('deposit','withdrawal')),
      amount_sats  INTEGER NOT NULL CHECK (amount_sats > 0),
      payment_hash TEXT    NOT NULL,
      bolt11       TEXT,
      status       TEXT    NOT NULL,
      fee_sats     INTEGER DEFAULT 0,
      seat_index   INTEGER,
      created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      updated_at   INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      settled_at   INTEGER,
      UNIQUE (payment_hash, direction)
    );
    CREATE INDEX IF NOT EXISTS idx_${p}ledger_user   ON ${p}ledger_entries(user_id);
    CREATE INDEX IF NOT EXISTS idx_${p}ledger_status ON ${p}ledger_entries(status);
    CREATE INDEX IF NOT EXISTS idx_${p}ledger_hash   ON ${p}ledger_entries(payment_hash);
    CREATE TABLE IF NOT EXISTS ${p}account_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL, table_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      amount_sats INTEGER NOT NULL CHECK(amount_sats > 0),
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_${p}account_transfers_user ON ${p}account_transfers(user_id);
    CREATE TABLE IF NOT EXISTS ${p}wallet_credits (
      user_id TEXT NOT NULL, table_id TEXT NOT NULL,
      amount_sats INTEGER NOT NULL DEFAULT 0 CHECK(amount_sats >= 0),
      PRIMARY KEY(user_id, table_id)
    );
    CREATE TABLE IF NOT EXISTS ${p}deposit_invoice_intents (
      ledger_id INTEGER PRIMARY KEY REFERENCES ${p}ledger_entries(id) ON DELETE CASCADE,
      secret TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${p}withdrawal_fee_budgets (
      ledger_id INTEGER PRIMARY KEY REFERENCES ${p}ledger_entries(id) ON DELETE CASCADE,
      max_fee_sats INTEGER NOT NULL CHECK(max_fee_sats >= 0)
    );
    CREATE TABLE IF NOT EXISTS ${p}payment_events (
      ledger_id INTEGER NOT NULL REFERENCES ${p}ledger_entries(id) ON DELETE CASCADE,
      event TEXT NOT NULL, created_at_ms INTEGER NOT NULL, elapsed_ms INTEGER,
      PRIMARY KEY(ledger_id,event)
    );
  `);
}

// Scruple ecash at the cashier (services/scruple-ecash-payments.js). Both tables
// sit beside the grains ledger and only ever gain rows while SCRUPLE_ECASH_ENABLED
// is on. A note is known here by `note_key`, a hash of its nullifiers; the note
// itself is never stored for a deposit, and for a withdrawal only encrypted and
// only until the player has collected it.
function createEcashSchema() {
  db.exec(`
    -- One row per note a player hands in. Written BEFORE the mint is asked to
    -- swap it. UNIQUE(note_key) means a note can be credited at most once.
    CREATE TABLE IF NOT EXISTS xsl_ecash_deposits (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT    NOT NULL UNIQUE,
      note_key   TEXT    NOT NULL UNIQUE,
      user_id    TEXT    NOT NULL,
      amount     INTEGER NOT NULL CHECK(amount > 0),
      received   INTEGER,
      fee        INTEGER,
      state      TEXT    NOT NULL CHECK(state IN ('PENDING','DONE','FAILED')),
      last_error TEXT,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_xsl_ecash_deposits_state ON xsl_ecash_deposits(state);
    -- The note behind each ecash withdrawal. The ledger row (reserved ->
    -- in_flight -> succeeded) carries the money; this carries the note.
    --   RESERVED  account debited, note not made yet
    --   UNCLAIMED note made and kept (encrypted) until the player imports it
    --   COLLECTED the mint shows it spent; our copy is deleted
    --   FAILED    refused before anything was sent, or cancelled by the player
    --             (last_error 'cancelled': the house took the uncollected note
    --             back at the mint first); the account was re-credited
    --   REVIEW    outcome unknown; never refunded automatically
    CREATE TABLE IF NOT EXISTS xsl_ecash_withdrawals (
      ledger_id    INTEGER PRIMARY KEY REFERENCES xsl_ledger_entries(id) ON DELETE CASCADE,
      request_id   TEXT    NOT NULL UNIQUE,
      user_id      TEXT    NOT NULL,
      amount       INTEGER NOT NULL CHECK(amount > 0),
      fee          INTEGER,
      state        TEXT    NOT NULL CHECK(state IN ('RESERVED','UNCLAIMED','COLLECTED','FAILED','REVIEW')),
      note_enc     TEXT,
      tree_id      INTEGER,
      nullifier    TEXT,
      issued_at    INTEGER,
      collected_at INTEGER,
      last_error   TEXT,
      cancel_requested_at INTEGER,
      cancel_note_key TEXT,
      created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_xsl_ecash_withdrawals_state ON xsl_ecash_withdrawals(state);
    CREATE INDEX IF NOT EXISTS idx_xsl_ecash_withdrawals_user ON xsl_ecash_withdrawals(user_id);
  `);
  // The owner taking spare house money out as an ecash note (the admin page).
  // It is no player's money, so it has no ledger row: the wallet simply holds
  // less. Written BEFORE the mint is asked, like every other request.
  db.exec(`
    CREATE TABLE IF NOT EXISTS xsl_house_ecash_withdrawals (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id   TEXT    NOT NULL UNIQUE,
      amount       INTEGER NOT NULL CHECK(amount > 0),
      collect_fee  INTEGER NOT NULL CHECK(collect_fee >= 0),
      fee          INTEGER,
      state        TEXT    NOT NULL CHECK(state IN ('RESERVED','UNCLAIMED','COLLECTED','FAILED','REVIEW')),
      note_enc     TEXT,
      note_key     TEXT,
      tree_id      INTEGER,
      nullifier    TEXT,
      issued_ms    INTEGER,
      collected_at INTEGER,
      last_error   TEXT,
      created_at   INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  // Set, before the mint is asked, when the player cancels an uncollected note.
  try { db.exec('ALTER TABLE xsl_ecash_withdrawals ADD COLUMN cancel_requested_at INTEGER'); } catch (_) { /* already there */ }
  // The cancelled note's key (as deposits know notes), so it can never be deposited afterwards.
  try { db.exec('ALTER TABLE xsl_ecash_withdrawals ADD COLUMN cancel_note_key TEXT'); } catch (_) { /* already there */ }
  // What a player paid to cancel a note: the mint's fees for making it and for
  // taking it back. Those grains went to the mint: no longer owed, and not the site's income.
  try { db.exec('ALTER TABLE xsl_ecash_withdrawals ADD COLUMN cancel_fee_charged INTEGER'); } catch (_) { /* already there */ }
  // What the house adds to the note so the player's wallet, which pays the mint's
  // fee when it imports the note, ends up with the full amount. Written down
  // before the note is made; empty on notes made before the house covered it.
  try { db.exec('ALTER TABLE xsl_ecash_withdrawals ADD COLUMN collect_fee INTEGER'); } catch (_) { /* already there */ }
  // The withdrawal note's key (as deposits know notes), so a note handed out here
  // and deposited straight back is recognised.
  try { db.exec('ALTER TABLE xsl_ecash_withdrawals ADD COLUMN note_key TEXT'); } catch (_) { /* already there */ }
  // On a deposit of one of this site's own withdrawal notes: the collecting fee
  // the house put inside it. It returns to the house and is not credited.
  try { db.exec('ALTER TABLE xsl_ecash_deposits ADD COLUMN own_fee INTEGER'); } catch (_) { /* already there */ }
  // What a deposit put in the account: what the mint passed on, after its fee.
  // (Deposits made before players paid that fee were credited the note's full amount.)
  try { db.exec('ALTER TABLE xsl_ecash_deposits ADD COLUMN credited INTEGER'); } catch (_) { /* already there */ }
}

// Scruple-only records beside the grains ledger.
function createScrupleSchema() {
  db.exec(`
    -- One permanent deposit address per player, derived from the hot wallet.
    CREATE TABLE IF NOT EXISTS xsl_deposit_addresses (
      user_id    TEXT PRIMARY KEY,
      hd_index   INTEGER,
      addr_hash  TEXT NOT NULL UNIQUE,
      address    TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
    -- The signed transaction behind each withdrawal, stored BEFORE it is broadcast.
    CREATE TABLE IF NOT EXISTS xsl_withdrawal_txs (
      ledger_id          INTEGER PRIMARY KEY REFERENCES xsl_ledger_entries(id) ON DELETE CASCADE,
      address            TEXT NOT NULL,
      addr_hash          TEXT NOT NULL,
      net_grains         INTEGER NOT NULL CHECK(net_grains > 0),
      fee_charge_grains  INTEGER NOT NULL CHECK(fee_charge_grains >= 0),
      txid               TEXT UNIQUE,
      tx_hex             TEXT,
      network_fee_grains INTEGER,
      inputs_json        TEXT,
      prepared_at        INTEGER,
      first_broadcast_at INTEGER,
      last_broadcast_at  INTEGER,
      confirmed_height   INTEGER,
      last_error         TEXT
    );
    -- Deposits credited while still unconfirmed. A row stays until its coin is
    -- buried; the rows together are the site's unconfirmed exposure. tx_hex is
    -- kept so the payment can be handed back to the network if a node drops it.
    CREATE TABLE IF NOT EXISTS xsl_instant_credits (
      coin_key      TEXT PRIMARY KEY,
      txid          TEXT NOT NULL,
      user_id       TEXT NOT NULL,
      amount        INTEGER NOT NULL CHECK(amount > 0),
      tx_hex        TEXT,
      credited_at   INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      missing_since INTEGER,
      inputs_json   TEXT,
      reclaimed     INTEGER NOT NULL DEFAULT 0
    );
    -- The house's share of each raked pot, written in the same transaction as
    -- the hand and the table snapshot that already reflects it.
    CREATE TABLE IF NOT EXISTS xsl_rake (
      hand_id    TEXT PRIMARY KEY,
      table_id   TEXT NOT NULL,
      amount     INTEGER NOT NULL CHECK(amount > 0),
      pot_total  INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
    -- Small facts that must survive a restart (a tripped circuit breaker).
    CREATE TABLE IF NOT EXISTS xsl_state (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
    );
  `);
  // Added after the table first shipped: the coins an early-credited payment
  // spends, so a replacement of it (a fee bump) is recognised as the same deposit.
  try { db.exec('ALTER TABLE xsl_instant_credits ADD COLUMN inputs_json TEXT'); } catch (_) { /* already there */ }
  // How much of an early credit has been taken back because its payment can never arrive.
  try { db.exec('ALTER TABLE xsl_instant_credits ADD COLUMN reclaimed INTEGER NOT NULL DEFAULT 0'); } catch (_) { /* already there */ }
}

// In-memory badge cache to avoid DB queries on every game state broadcast
const badgeCache = new Map(); // userId -> { badges: [...], cachedAt: timestamp }
const BADGE_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Initialize database schema
 */
function initDatabase() {
  console.log('[Database] Initializing schema...');

  // Hands table
  db.exec(`
    CREATE TABLE IF NOT EXISTS hands (
      hand_id TEXT PRIMARY KEY,
      table_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      completed_at INTEGER NOT NULL,
      small_blind INTEGER NOT NULL,
      big_blind INTEGER NOT NULL,
      button_seat INTEGER NOT NULL,
      pot_total INTEGER NOT NULL,
      rake INTEGER DEFAULT 0,
      community_cards TEXT,
      hand_history TEXT NOT NULL,
      created_at INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_hands_table ON hands(table_id);
    CREATE INDEX IF NOT EXISTS idx_hands_started ON hands(started_at);
  `);

  // Hand players table
  db.exec(`
    CREATE TABLE IF NOT EXISTS hand_players (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hand_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      username TEXT NOT NULL,
      seat_index INTEGER NOT NULL,
      starting_stack INTEGER NOT NULL,
      ending_stack INTEGER NOT NULL,
      total_bet INTEGER NOT NULL,
      hole_cards TEXT,
      final_hand TEXT,
      position TEXT,
      actions TEXT NOT NULL,
      won_amount INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT (strftime('%s','now')),
      FOREIGN KEY (hand_id) REFERENCES hands(hand_id)
    );
    CREATE INDEX IF NOT EXISTS idx_hand_players_hand ON hand_players(hand_id);
    CREATE INDEX IF NOT EXISTS idx_hand_players_user ON hand_players(user_id);
  `);

  if (!db.prepare('PRAGMA table_info(hands)').all().some(column => column.name === 'events')) {
    db.exec("ALTER TABLE hands ADD COLUMN events TEXT NOT NULL DEFAULT '[]'");
  }

  // Players table
  db.exec(`
    CREATE TABLE IF NOT EXISTS players (
      user_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      current_chips INTEGER DEFAULT 10000,
      hands_played INTEGER DEFAULT 0,
      hands_won INTEGER DEFAULT 0,
      total_winnings INTEGER DEFAULT 0,
      total_losses INTEGER DEFAULT 0,
      first_seen INTEGER DEFAULT (strftime('%s','now')),
      last_seen INTEGER DEFAULT (strftime('%s','now')),
      is_banned BOOLEAN DEFAULT 0,
      ban_reason TEXT,
      created_at INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_players_username ON players(username);
    CREATE INDEX IF NOT EXISTS idx_players_last_seen ON players(last_seen);
  `);

  // Migration: Add left_at column for anti-rathole tracking
  try {
    db.exec(`ALTER TABLE players ADD COLUMN left_at INTEGER DEFAULT NULL`);
    console.log('[Database] Added left_at column to players table');
  } catch (e) {
    // Column already exists — ignore
  }

  // Migration: Add left_table column for per-table anti-rathole tracking
  try {
    db.exec(`ALTER TABLE players ADD COLUMN left_table TEXT DEFAULT NULL`);
    console.log('[Database] Added left_table column to players table');
  } catch (e) {
    // Column already exists — ignore
  }

  // Tables table
  db.exec(`
    CREATE TABLE IF NOT EXISTS tables (
      table_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      small_blind INTEGER NOT NULL,
      big_blind INTEGER NOT NULL,
      max_players INTEGER DEFAULT 6,
      current_players INTEGER DEFAULT 0,
      is_active BOOLEAN DEFAULT 1,
      created_at INTEGER DEFAULT (strftime('%s','now')),
      last_hand_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tables_active ON tables(is_active);
  `);

  // Abuse log table
  db.exec(`
    CREATE TABLE IF NOT EXISTS abuse_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      ip_address TEXT,
      action_type TEXT NOT NULL,
      timestamp INTEGER DEFAULT (strftime('%s','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_abuse_user_time ON abuse_log(user_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_abuse_ip_time ON abuse_log(ip_address, timestamp);
  `);

  // IP bans table (Phase 5.4B: IP-based enforcement)
  db.exec(`
    CREATE TABLE IF NOT EXISTS ip_bans (
      ip_address TEXT PRIMARY KEY,
      banned_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
      reason TEXT,
      banned_by TEXT,
      notes TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ip_bans_banned_at ON ip_bans(banned_at);
  `);

  // NOSTR auth challenges table
  db.exec(`
    CREATE TABLE IF NOT EXISTS nostr_challenges (
      challenge_id TEXT PRIMARY KEY,
      nonce TEXT NOT NULL,
      created_at INTEGER DEFAULT (strftime('%s','now')),
      expires_at INTEGER NOT NULL,
      used INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_challenges_expires ON nostr_challenges(expires_at);
  `);

  // Badge awards table (NIP-58)
  db.exec(`
    CREATE TABLE IF NOT EXISTS badge_awards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      badge_id TEXT NOT NULL,
      awarded_at INTEGER DEFAULT (strftime('%s','now')),
      nostr_event_id TEXT,
      UNIQUE(user_id, badge_id)
    );
    CREATE INDEX IF NOT EXISTS idx_badge_awards_user ON badge_awards(user_id);
  `);

  // Migration: Add NOSTR columns to players table (safe for existing DBs)
  const migrations = [
    `ALTER TABLE players ADD COLUMN auth_type TEXT DEFAULT 'nostr'`,
    `ALTER TABLE players ADD COLUMN pubkey_hex TEXT`,
    `ALTER TABLE players ADD COLUMN npub TEXT`,
    `ALTER TABLE players ADD COLUMN nostr_name TEXT`,
    `ALTER TABLE players ADD COLUMN nostr_picture TEXT`,
    `ALTER TABLE players ADD COLUMN nip05 TEXT`,
    `ALTER TABLE players ADD COLUMN session_token TEXT`,
    `ALTER TABLE players ADD COLUMN session_expires INTEGER`,
    `ALTER TABLE players ADD COLUMN lud16 TEXT`,
    `ALTER TABLE nostr_challenges ADD COLUMN origin TEXT`,
  ];
  for (const sql of migrations) {
    try { db.exec(sql); } catch (e) {
      if (!e.message.includes('duplicate column')) throw e;
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_players_pubkey ON players(pubkey_hex)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_players_session ON players(session_token)`);

  // Hand snapshots table (crash recovery — stores in-progress hand state)
  db.exec(`
    CREATE TABLE IF NOT EXISTS hand_snapshots (
      table_id TEXT PRIMARY KEY,
      hand_id TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      updated_at INTEGER DEFAULT (strftime('%s','now'))
    );
  `);

  // Migration: Add chip_version for optimistic locking
  try {
    db.exec(`ALTER TABLE players ADD COLUMN chip_version INTEGER DEFAULT 0`);
    console.log('[Database] Added chip_version column to players table');
  } catch (e) {
    if (!e.message.includes('duplicate column')) throw e;
  }

  // Migration: Add nostr_event_id to hands table (signed hand history reference)
  try {
    db.exec(`ALTER TABLE hands ADD COLUMN nostr_event_id TEXT`);
    console.log('[Database] Added nostr_event_id column to hands table');
  } catch (e) {
    if (!e.message.includes('duplicate column')) throw e;
  }

  // Real-money ledgers: sats (Lightning) and grains (Scruple), kept apart.
  createMoneySchema('');
  createMoneySchema('xsl_');
  createScrupleSchema();
  createEcashSchema();
  console.log('[Database] Schema initialized successfully');
}

/**
 * Save completed hand to database
 */
function saveHand(handData) {
  const insertHand = db.prepare(`
    INSERT INTO hands (
      hand_id, table_id, started_at, completed_at,
      small_blind, big_blind, button_seat, pot_total,
      rake, community_cards, hand_history
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertHandPlayer = db.prepare(`
    INSERT INTO hand_players (
      hand_id, user_id, username, seat_index,
      starting_stack, ending_stack, total_bet,
      hole_cards, final_hand, position, actions, won_amount
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const saveHandTx = db.transaction((data) => {
    insertHand.run(
      data.hand_id,
      data.table_id,
      data.started_at,
      data.completed_at,
      data.small_blind,
      data.big_blind,
      data.button_seat,
      data.pot_total,
      data.rake || 0,
      JSON.stringify(data.community_cards || []),
      data.hand_history
    );

    db.prepare('UPDATE hands SET events = ? WHERE hand_id = ?').run(JSON.stringify(data.events || []), data.hand_id);
    for (const player of data.players) {
      insertHandPlayer.run(
        data.hand_id,
        player.user_id,
        player.username,
        player.seat_index,
        player.starting_stack,
        player.ending_stack,
        player.total_bet,
        JSON.stringify(player.hole_cards || []),
        player.final_hand || null,
        player.position,
        JSON.stringify(player.actions || []),
        player.won_amount || 0
      );
    }
  });

  try {
    saveHandTx(handData);
    console.log(`[Database] Saved hand ${handData.hand_id}`);
    return { success: true };
  } catch (error) {
    console.error('[Database] Error saving hand:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Get or create player
 */
function upsertPlayer(userId, username) {
  const stmt = db.prepare(`
    INSERT INTO players (user_id, username)
    VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      username = excluded.username,
      last_seen = strftime('%s','now')
    RETURNING *
  `);

  try {
    const player = stmt.get(userId, username);
    return player;
  } catch (error) {
    console.error('[Database] Error upserting player:', error);
    return null;
  }
}

/**
 * Update player stats after hand completion
 */
function updatePlayerStats(userId, stats) {
  const stmt = db.prepare(`
    UPDATE players SET
      hands_played = hands_played + ?,
      hands_won = hands_won + ?,
      total_winnings = total_winnings + ?,
      total_losses = total_losses + ?,
      current_chips = ?
    WHERE user_id = ?
  `);

  try {
    stmt.run(
      stats.hands_played || 0,
      stats.hands_won || 0,
      Math.max(0, stats.net_result || 0),
      Math.max(0, -(stats.net_result || 0)),
      stats.current_chips,
      userId
    );
    return { success: true };
  } catch (error) {
    console.error('[Database] Error updating player stats:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Save player's chip count, departure timestamp, and table (anti-rathole tracking)
 */
function updatePlayerLeftAt(userId, chips, tableId) {
  const stmt = db.prepare(`
    UPDATE players SET
      current_chips = ?,
      left_at = strftime('%s','now'),
      left_table = ?
    WHERE user_id = ?
  `);
  try {
    stmt.run(chips, tableId || null, userId);
  } catch (error) {
    console.error('[Database] Error updating player left_at:', error);
  }
}

/**
 * Get player stats
 */
function getPlayer(userId) {
  const stmt = db.prepare('SELECT * FROM players WHERE user_id = ?');
  return stmt.get(userId);
}

/**
 * Get hand history by hand ID
 */
function getHand(handId) {
  const stmt = db.prepare('SELECT * FROM hands WHERE hand_id = ?');
  return stmt.get(handId);
}

/**
 * Get player hand history (last N hands)
 */
function getPlayerHands(userId, limit = 50) {
  const stmt = db.prepare(`
    SELECT h.*
    FROM hands h
    JOIN hand_players hp ON h.hand_id = hp.hand_id
    WHERE hp.user_id = ?
    ORDER BY h.started_at DESC
    LIMIT ?
  `);
  return stmt.all(userId, limit);
}

/**
 * Upsert table
 */
function upsertTable(tableId, name, smallBlind, bigBlind) {
  const stmt = db.prepare(`
    INSERT INTO tables (table_id, name, small_blind, big_blind)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(table_id) DO UPDATE SET
      name = excluded.name,
      small_blind = excluded.small_blind,
      big_blind = excluded.big_blind
    RETURNING *
  `);

  try {
    return stmt.get(tableId, name, smallBlind, bigBlind);
  } catch (error) {
    console.error('[Database] Error upserting table:', error);
    return null;
  }
}

/**
 * Update table player count
 */
function updateTablePlayerCount(tableId, count) {
  const stmt = db.prepare('UPDATE tables SET current_players = ? WHERE table_id = ?');
  stmt.run(count, tableId);
}

/**
 * Log action for abuse detection
 */
function logAction(userId, ipAddress, actionType) {
  const stmt = db.prepare(`
    INSERT INTO abuse_log (user_id, ip_address, action_type)
    VALUES (?, ?, ?)
  `);
  stmt.run(userId, ipAddress, actionType);
}

/**
 * Check if user/IP is rate-limited
 */
function isRateLimited(userId, ipAddress, windowSeconds = 10, maxActions = 10, actionType = null) {
  // A null address (or user) never matches: `= NULL` is not true in SQL.
  // actionType narrows the count to one kind of request.
  const stmt = db.prepare(`
    SELECT COUNT(*) as count
    FROM abuse_log
    WHERE (user_id = ? OR ip_address = ?)
      AND timestamp > strftime('%s','now') - ?
      AND (? IS NULL OR action_type = ?)
  `);

  const result = stmt.get(userId, ipAddress, windowSeconds, actionType, actionType);
  return result.count >= maxActions;
}

/**
 * Ban player
 */
function banPlayer(userId, reason) {
  const stmt = db.prepare('UPDATE players SET is_banned = 1, ban_reason = ? WHERE user_id = ?');
  stmt.run(reason, userId);
  console.log(`[Database] Banned player ${userId}: ${reason}`);
}

/**
 * Check if player is banned
 */
function isBanned(userId) {
  const stmt = db.prepare('SELECT is_banned FROM players WHERE user_id = ?');
  const result = stmt.get(userId);
  return result ? result.is_banned === 1 : false;
}

/**
 * Ban an IP address
 */
function banIp(ipAddress, reason, bannedBy = 'admin') {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO ip_bans (ip_address, reason, banned_by, banned_at)
    VALUES (?, ?, ?, strftime('%s','now'))
  `);
  stmt.run(ipAddress, reason, bannedBy);
  console.log(`[Database] Banned IP ${ipAddress}: ${reason}`);
}

/**
 * Check if IP address is banned
 */
function isIpBanned(ipAddress) {
  const stmt = db.prepare('SELECT ip_address FROM ip_bans WHERE ip_address = ?');
  const result = stmt.get(ipAddress);
  return result !== undefined;
}

/**
 * Unban an IP address
 */
function unbanIp(ipAddress) {
  const stmt = db.prepare('DELETE FROM ip_bans WHERE ip_address = ?');
  stmt.run(ipAddress);
  console.log(`[Database] Unbanned IP ${ipAddress}`);
}

/**
 * Get the most recent IP address for a userId
 */
function getPlayerIp(userId) {
  const stmt = db.prepare(`
    SELECT ip_address 
    FROM abuse_log 
    WHERE user_id = ? 
    ORDER BY timestamp DESC 
    LIMIT 1
  `);
  const result = stmt.get(userId);
  return result ? result.ip_address : null;
}

/**
 * Get all banned IPs
 */
function getBannedIps() {
  const stmt = db.prepare('SELECT * FROM ip_bans ORDER BY banned_at DESC');
  return stmt.all();
}

// ==================== NOSTR AUTH FUNCTIONS ====================

/**
 * Get player by hex pubkey
 */
function getPlayerByPubkey(pubkeyHex) {
  const stmt = db.prepare('SELECT * FROM players WHERE pubkey_hex = ?');
  return stmt.get(pubkeyHex);
}

/**
 * Create or update NOSTR-authenticated player.
 * Uses hex pubkey as user_id for consistency.
 */
function upsertNostrPlayer(pubkeyHex, npub, nostrName, nostrPicture, lud16) {
  const displayName = nostrName || npub.slice(0, 8) + '...' + npub.slice(-3);
  const stmt = db.prepare(`
    INSERT INTO players (user_id, username, pubkey_hex, npub, nostr_name, nostr_picture, lud16, auth_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'nostr')
    ON CONFLICT(user_id) DO UPDATE SET
      username = ?,
      npub = excluded.npub,
      nostr_name = COALESCE(excluded.nostr_name, nostr_name),
      nostr_picture = COALESCE(excluded.nostr_picture, nostr_picture),
      lud16 = COALESCE(excluded.lud16, lud16),
      auth_type = 'nostr',
      last_seen = strftime('%s','now')
    RETURNING *
  `);
  try {
    return stmt.get(pubkeyHex, displayName, pubkeyHex, npub, nostrName, nostrPicture, lud16 || null, displayName);
  } catch (error) {
    console.error('[Database] Error upserting NOSTR player:', error);
    return null;
  }
}

/**
 * Store a NOSTR auth challenge nonce
 */
function createChallenge(challengeId, nonce, expiresAt, origin = null) {
  const stmt = db.prepare(`
    INSERT INTO nostr_challenges (challenge_id, nonce, expires_at, origin)
    VALUES (?, ?, ?, ?)
  `);
  stmt.run(challengeId, nonce, expiresAt, origin);
}

/**
 * Get and validate a challenge. Returns null if expired or already used.
 */
function getAndUseChallenge(challengeId) {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    SELECT * FROM nostr_challenges
    WHERE challenge_id = ? AND used = 0 AND expires_at > ?
  `);
  const challenge = stmt.get(challengeId, now);
  if (!challenge) return null;

  // Mark as used immediately (prevent replay)
  db.prepare('UPDATE nostr_challenges SET used = 1 WHERE challenge_id = ?').run(challengeId);
  return challenge;
}

/**
 * Set session token for a player
 */
function setSessionToken(userId, token, expiresAt) {
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
  const stmt = db.prepare(`
    UPDATE players SET session_token = ?, session_expires = ? WHERE user_id = ?
  `);
  stmt.run(hashedToken, expiresAt, userId);
}

function revokeSession(token) {
  if (typeof token !== 'string' || !token) return;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  db.prepare('UPDATE players SET session_token=NULL, session_expires=NULL WHERE session_token=?').run(hash);
}

/**
 * Get player by session token. Returns null if expired.
 */
function getPlayerBySession(token) {
  if (typeof token !== 'string' || !token || token.length > 256) return null;
  const hashedToken = crypto.createHash('sha256').update(token).digest('hex');
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    SELECT * FROM players
    WHERE session_token = ? AND session_expires > ?
  `);
  return stmt.get(hashedToken, now);
}

/**
 * Clean up expired challenges
 */
function cleanupExpiredChallenges() {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare('DELETE FROM nostr_challenges WHERE expires_at < ?');
  const result = stmt.run(now);
  if (result.changes > 0) {
    console.log(`[Database] Cleaned up ${result.changes} expired NOSTR challenges`);
  }
}

/**
 * Clean up old abuse log entries (older than 24 hours)
 */
function cleanupAbuseLog() {
  const stmt = db.prepare(`
    DELETE FROM abuse_log
    WHERE timestamp < strftime('%s','now') - 86400
  `);
  const result = stmt.run();
  if (result.changes > 0) {
    console.log(`[Database] Cleaned up ${result.changes} old abuse log entries`);
  }
}

// ==================== BADGE FUNCTIONS (NIP-58) ====================

/**
 * Award a badge to a player. Returns true if newly awarded, false if already had it.
 */
function awardBadge(userId, badgeId, nostrEventId) {
  try {
    const stmt = db.prepare(`
      INSERT INTO badge_awards (user_id, badge_id, nostr_event_id)
      VALUES (?, ?, ?)
    `);
    stmt.run(userId, badgeId, nostrEventId || null);
    invalidateBadgeCache(userId);
    console.log(`[Database] Badge "${badgeId}" awarded to ${userId.slice(0, 8)}...`);
    return true;
  } catch (e) {
    if (e.message.includes('UNIQUE constraint')) return false; // Already has badge
    console.error('[Database] Error awarding badge:', e);
    return false;
  }
}

/**
 * Check if player already has a specific badge
 */
function hasBadge(userId, badgeId) {
  const stmt = db.prepare('SELECT id FROM badge_awards WHERE user_id = ? AND badge_id = ?');
  return stmt.get(userId, badgeId) !== undefined;
}

/**
 * Get all badges for a player (cached — avoids DB hit on every broadcast)
 */
function getPlayerBadges(userId) {
  const cached = badgeCache.get(userId);
  if (cached && (Date.now() - cached.cachedAt) < BADGE_CACHE_TTL) {
    return cached.badges;
  }

  const stmt = db.prepare('SELECT badge_id, awarded_at FROM badge_awards WHERE user_id = ? ORDER BY awarded_at');
  const badges = stmt.all(userId);
  badgeCache.set(userId, { badges, cachedAt: Date.now() });
  return badges;
}

/**
 * Invalidate the badge cache for a specific user (call after awarding a badge)
 */
function invalidateBadgeCache(userId) {
  badgeCache.delete(userId);
}

// ==================== HAND SNAPSHOT FUNCTIONS (Crash Recovery) ====================

/**
 * Save or update a hand snapshot for crash recovery.
 * UPSERT — one snapshot per table (only in-progress hand matters).
 */
function saveHandSnapshot(tableId, handId, snapshot) {
  const stmt = db.prepare(`
    INSERT INTO hand_snapshots (table_id, hand_id, snapshot, updated_at)
    VALUES (?, ?, ?, strftime('%s','now'))
    ON CONFLICT(table_id) DO UPDATE SET
      hand_id = excluded.hand_id,
      snapshot = excluded.snapshot,
      updated_at = strftime('%s','now')
  `);
  try {
    stmt.run(tableId, handId, JSON.stringify(snapshot));
  } catch (error) {
    console.error('[Database] Error saving hand snapshot:', error);
    throw error;
  }
}

/**
 * Get the latest hand snapshot for a table (for crash recovery).
 */
function getHandSnapshot(tableId) {
  const stmt = db.prepare('SELECT * FROM hand_snapshots WHERE table_id = ?');
  const row = stmt.get(tableId);
  if (row) {
    row.snapshot = JSON.parse(row.snapshot);
  }
  return row || null;
}

/**
 * Get all hand snapshots (for startup recovery).
 */
function getAllHandSnapshots() {
  const stmt = db.prepare('SELECT * FROM hand_snapshots');
  const rows = stmt.all();
  return rows.map(row => {
    row.snapshot = JSON.parse(row.snapshot);
    return row;
  });
}

/**
 * Delete hand snapshot after hand completes normally.
 */
function deleteHandSnapshot(tableId) {
  const stmt = db.prepare('DELETE FROM hand_snapshots WHERE table_id = ?');
  stmt.run(tableId);
}

// ==================== ATOMIC SETTLEMENT (Real-Money Safe) ====================

/**
 * Settle a completed hand atomically — single transaction wraps:
 *   1. Insert into hands table
 *   2. Insert into hand_players table (each participant)
 *   3. Update player stats + chip balances (with optimistic locking)
 *   4. Delete hand snapshot (cleanup)
 *
 * All-or-nothing: if anything fails, nothing is persisted.
 */
const settleHandTx = db.transaction((handData, playerUpdates, tableSnapshot) => {
  // 1. Insert hand record
  db.prepare(`
    INSERT INTO hands (
      hand_id, table_id, started_at, completed_at,
      small_blind, big_blind, button_seat, pot_total,
      rake, community_cards, hand_history
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    handData.hand_id,
    handData.table_id,
    handData.started_at,
    handData.completed_at,
    handData.small_blind,
    handData.big_blind,
    handData.button_seat,
    handData.pot_total,
    handData.rake || 0,
    JSON.stringify(handData.community_cards || []),
    handData.hand_history
  );

  db.prepare('UPDATE hands SET events = ? WHERE hand_id = ?').run(JSON.stringify(handData.events || []), handData.hand_id);

  // The house's share of a real-Scruple pot. It left the players' stacks in the
  // snapshot saved below, so it is recorded here or not at all.
  if (MONEY_PREFIX && handData.real_money && handData.rake > 0) {
    db.prepare('INSERT INTO xsl_rake(hand_id,table_id,amount,pot_total,created_at) VALUES(?,?,?,?,?)')
      .run(handData.hand_id, handData.table_id, handData.rake, handData.pot_total, handData.completed_at);
  }

  // 2. Insert hand_players records
  const insertPlayer = db.prepare(`
    INSERT INTO hand_players (
      hand_id, user_id, username, seat_index,
      starting_stack, ending_stack, total_bet,
      hole_cards, final_hand, position, actions, won_amount
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const p of handData.players) {
    insertPlayer.run(
      handData.hand_id,
      p.user_id,
      p.username,
      p.seat_index,
      p.starting_stack,
      p.ending_stack,
      p.total_bet,
      JSON.stringify(p.hole_cards || []),
      p.final_hand || null,
      p.position,
      JSON.stringify(p.actions || []),
      p.won_amount || 0
    );
  }

  // 3. Update each player's stats and chip balance atomically
  const updateStats = db.prepare(`
    UPDATE players SET
      hands_played = hands_played + 1,
      hands_won = hands_won + ?,
      total_winnings = total_winnings + ?,
      total_losses = total_losses + ?,
      current_chips = ?,
      chip_version = chip_version + 1,
      last_seen = strftime('%s','now')
    WHERE user_id = ?
  `);

  for (const pu of playerUpdates) {
    // Ensure player exists
    db.prepare(`
      INSERT INTO players (user_id, username)
      VALUES (?, ?)
      ON CONFLICT(user_id) DO UPDATE SET
        username = excluded.username,
        last_seen = strftime('%s','now')
    `).run(pu.user_id, pu.username);

    updateStats.run(
      pu.hands_won,
      Math.max(0, pu.net_result),       // winnings (positive part)
      Math.max(0, -pu.net_result),      // losses (negative part)
      pu.current_chips,
      pu.user_id
    );
  }

  // 4. Delete hand snapshot (hand completed successfully)
  if (tableSnapshot) saveHandSnapshot(handData.table_id, handData.hand_id, tableSnapshot);
  else db.prepare('DELETE FROM hand_snapshots WHERE table_id = ?').run(handData.table_id);
});

function settleHand(handData, playerUpdates, tableSnapshot) {
  try {
    settleHandTx(handData, playerUpdates, tableSnapshot);
    console.log(`[Database] Settled hand ${handData.hand_id} (atomic)`);
    return { success: true };
  } catch (error) {
    console.error('[Database] Error settling hand:', error);
    return { success: false, error: error.message };
  }
}

// Initialize on module load
initDatabase();

function recordPaymentEvent(id,event,elapsedMs=null) {
  db.prepare(`INSERT OR IGNORE INTO ${EVENTS} VALUES(?,?,?,?)`).run(id,event,Date.now(),elapsedMs);
}
function paymentMetrics() {
  const events = db.prepare(`SELECT event,COUNT(*) AS payments,AVG(elapsed_ms) AS averageMs,MAX(elapsed_ms) AS maxMs FROM ${EVENTS} GROUP BY event`).all();
  for (const row of events) {
    const values = db.prepare(`SELECT elapsed_ms FROM ${EVENTS} WHERE event=? AND elapsed_ms IS NOT NULL ORDER BY created_at_ms DESC LIMIT 1000`).all(row.event).map(item=>item.elapsed_ms).sort((a,b)=>a-b);
    row.latencySamples = values.length;
    row.p95Ms = values.length ? values[Math.ceil(values.length*.95)-1] : null;
  }
  const unresolved = db.prepare(`SELECT COUNT(*) AS payments,MIN(created_at) AS oldestCreatedAt FROM ${LEDGER}
    WHERE direction='withdrawal' AND status IN ('reserved','in_flight','failed')`).get();
  const invoiceChecks = db.prepare(`SELECT COUNT(*) AS payments FROM ${LEDGER} WHERE direction='deposit' AND status='pending' AND bolt11 IS NULL`).get();
  return {events,unresolvedWithdrawals:unresolved,unresolvedInvoiceCreations:invoiceChecks.payments};
}

db.exec(`
  CREATE TABLE IF NOT EXISTS nostr_profiles (
    pubkey TEXT PRIMARY KEY REFERENCES players(user_id),
    event_json TEXT NOT NULL, created_at INTEGER NOT NULL, event_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS nip05_claims (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    pubkey TEXT NOT NULL UNIQUE REFERENCES players(user_id),
    claimed_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  CREATE TABLE IF NOT EXISTS identifier_purchases (
    name TEXT PRIMARY KEY COLLATE NOCASE REFERENCES nip05_claims(name),
    pubkey TEXT NOT NULL UNIQUE REFERENCES players(user_id),
    amount_sats INTEGER NOT NULL CHECK(amount_sats = 10000),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  -- The same receipt where accounts hold Scruple: a username costs 1,000,000 grains.
  CREATE TABLE IF NOT EXISTS xsl_identifier_purchases (
    name TEXT PRIMARY KEY COLLATE NOCASE REFERENCES nip05_claims(name),
    pubkey TEXT NOT NULL UNIQUE REFERENCES players(user_id),
    amount_sats INTEGER NOT NULL CHECK(amount_sats = 1000000),
    created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
  );
  -- The stack a player last took away from a real-money table, and when: a
  -- return inside the anti-ratholing window must bring at least that much back.
  CREATE TABLE IF NOT EXISTS table_departures (
    user_id TEXT NOT NULL,
    table_id TEXT NOT NULL,
    stack INTEGER NOT NULL CHECK(stack >= 0),
    left_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, table_id)
  );
  CREATE TABLE IF NOT EXISTS identifier_forwarding (
    pubkey TEXT PRIMARY KEY REFERENCES nip05_claims(pubkey),
    address TEXT,
    authorization_event TEXT NOT NULL
  );
`);
function getNostrProfile(pubkey) {
  const row = db.prepare('SELECT event_json FROM nostr_profiles WHERE pubkey=?').get(pubkey);
  return row ? JSON.parse(row.event_json) : null;
}
function getNip05Claim(pubkey) { return db.prepare('SELECT name FROM nip05_claims WHERE pubkey=?').get(pubkey)?.name || null; }
function saveNostrProfile(event) {
  const old = getNostrProfile(event.pubkey);
  // NIP-01 replaceable event ordering: newest timestamp, then lowest ID.
  if (old && (old.created_at > event.created_at || (old.created_at === event.created_at && old.id <= event.id))) return false;
  const profile = JSON.parse(event.content);
  db.prepare(`INSERT INTO nostr_profiles VALUES (?,?,?,?) ON CONFLICT(pubkey) DO UPDATE SET
    event_json=excluded.event_json, created_at=excluded.created_at, event_id=excluded.event_id`)
    .run(event.pubkey, JSON.stringify(event), event.created_at, event.id);
  db.prepare('UPDATE players SET username=?,nostr_name=?,nostr_picture=?,nip05=?,lud16=? WHERE user_id=?')
    .run(profile.display_name || profile.name || event.pubkey.slice(0,12), profile.display_name || profile.name || null,
      profile.picture || null, profile.nip05 || null, profile.lud16 || null, event.pubkey);
  return true;
}

/**
 * Clean up expired session tokens (older than 24h expiry)
 */
function cleanupExpiredSessions() {
  const now = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    UPDATE players SET session_token = NULL, session_expires = NULL
    WHERE session_expires IS NOT NULL AND session_expires < ?
  `);
  const result = stmt.run(now);
  if (result.changes > 0) {
    console.log(`[Database] Cleaned up ${result.changes} expired session tokens`);
  }
}

// ==================== LIGHTNING REAL-MONEY LEDGER ====================
// Append-only accounting for sats crossing the Lightning boundary. The atomic
// Withdrawal reservation and account debit commit together in services/payments.js.
// Table transfers are separate transactions paired with their game snapshots.

// Record a new deposit invoice (pending). Throws on UNIQUE(payment_hash,'deposit').
function createDepositRow({ userId, tableId, amountSats, paymentHash, bolt11, seatIndex }) {
  return db.prepare(`
    INSERT INTO ${LEDGER} (user_id, table_id, direction, amount_sats, payment_hash, bolt11, status, seat_index)
    VALUES (?, ?, 'deposit', ?, ?, ?, 'pending', ?)
  `).run(userId, tableId, amountSats, paymentHash, bolt11 || null, seatIndex ?? null);
}

// Idempotent deposit settlement. Safe to call repeatedly (LND redelivers settled
// invoices on stream reconnect). Returns { status, row }. Only the pending->settled
// transition credits; everything else is a no-op classification.
const settleDepositTx = db.transaction((paymentHash, amtPaidSat) => {
  const row = db.prepare(`SELECT * FROM ${LEDGER} WHERE payment_hash = ? AND direction = 'deposit'`).get(paymentHash);
  if (!row) return { status: 'unknown', row: null };
  if (row.status === 'settled' || row.status === 'settled_unseated') return { status: 'already_settled', row };
  if (!['pending', 'expired'].includes(row.status)) return { status: row.status, row };
  if (Number(amtPaidSat) !== row.amount_sats) {
    if (!Number.isSafeInteger(Number(amtPaidSat)) || Number(amtPaidSat) <= 0) throw new Error('Invalid settled amount');
    db.prepare(`UPDATE ${LEDGER} SET status='settled_unseated', amount_sats=?, settled_at=strftime('%s','now'), updated_at=strftime('%s','now') WHERE id=?`).run(Number(amtPaidSat), row.id);
    return { status: 'amount_mismatch', row: { ...row, amount_sats: Number(amtPaidSat), status: 'settled_unseated' } };
  }
  db.prepare(`UPDATE ${LEDGER} SET status='settled_unseated', settled_at=strftime('%s','now'), updated_at=strftime('%s','now') WHERE id=?`).run(row.id);
  return { status: 'settled', row: { ...row, status: 'settled_unseated' } };
});
function settleDeposit(paymentHash, amtPaidSat) { return settleDepositTx(paymentHash, amtPaidSat); }

// Insert a reserved withdrawal. Throws on UNIQUE(payment_hash,'withdrawal') — this
// is the replay/double-withdraw guard. Caller composes this with the account debit
// inside a single synchronous db.transaction.
function insertWithdrawalReserved({ userId, tableId, amountSats, paymentHash, bolt11, seatIndex }) {
  return db.prepare(`
    INSERT INTO ${LEDGER} (user_id, table_id, direction, amount_sats, payment_hash, bolt11, status, seat_index)
    VALUES (?, ?, 'withdrawal', ?, ?, ?, 'reserved', ?)
  `).run(userId, tableId, amountSats, paymentHash, bolt11 || null, seatIndex ?? null);
}

function updateLedgerStatus(id, status, opts = {}) {
  return db.prepare(`
    UPDATE ${LEDGER}
    SET status = ?, updated_at = strftime('%s','now'),
        fee_sats = COALESCE(?, fee_sats),
        settled_at = COALESCE(?, settled_at)
    WHERE id = ?
  `).run(status, opts.feeSats ?? null, opts.settledAt ?? null, id);
}

function getLedgerByHash(paymentHash, direction) {
  return db.prepare(`SELECT * FROM ${LEDGER} WHERE payment_hash = ? AND direction = ?`).get(paymentHash, direction);
}
// Compare-and-set status change. Returns true only when this call moved the row
// out of one of the expected states, so a caller acting on a stale read (after
// an await) can never overwrite a newer terminal state or repeat its side effect.
function transitionLedgerStatus(id, from, status, opts = {}) {
  const expected = Array.isArray(from) ? from : [from];
  if (!expected.length) return false;
  return db.prepare(`
    UPDATE ${LEDGER}
    SET status = ?, updated_at = strftime('%s','now'),
        fee_sats = COALESCE(?, fee_sats),
        settled_at = COALESCE(?, settled_at)
    WHERE id = ? AND status IN (${expected.map(() => '?').join(',')})
  `).run(status, opts.feeSats ?? null, opts.settledAt ?? null, id, ...expected).changes === 1;
}
function getLedgerById(id) {
  return db.prepare(`SELECT * FROM ${LEDGER} WHERE id = ?`).get(id);
}
// Non-terminal rows the reconciler must resolve on startup / periodically.
function getPendingLedger() {
  return db.prepare(`
    SELECT * FROM ${LEDGER}
    WHERE (direction='deposit' AND status='pending')
       OR (direction='withdrawal' AND status IN ('reserved','in_flight','failed'))
    ORDER BY created_at ASC
  `).all();
}
// An expired invoice can still settle an HTLC that was accepted before expiry.
// Recheck a rotating bounded batch so stream outages never hide a late deposit.
function getExpiredDeposits(limit = 25) {
  return db.prepare(`SELECT * FROM ${LEDGER} WHERE direction='deposit' AND status='expired' ORDER BY updated_at ASC, id ASC LIMIT ?`).all(limit);
}
function sumSettledDeposits() {
  return db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS t FROM ${LEDGER} WHERE direction='deposit'
    AND status IN ('settled','settled_unseated','credited','withdrawn','refunded','refund_pending','amount_mismatch')`).get().t;
}
function sumSucceededWithdrawals() {
  return db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS t FROM ${LEDGER} WHERE direction='withdrawal' AND status='succeeded'`).get().t;
}
// ---- Books check inputs (services/payments.js booksCheck) -------------------
// Every sat that arrived and is still the site's responsibility. A legacy
// deposit with status 'refunded' was paid back out again, so it nets to zero
// and is left out.
function sumDepositsReceived() {
  return db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS t FROM ${LEDGER} WHERE direction='deposit'
    AND status IN ('settled','settled_unseated','credited','withdrawn','refund_pending','amount_mismatch')`).get().t;
}
// What players spent on the site itself (usernames), in the site's own
// currency: no longer owed to anyone.
const IDENTIFIER_PRICE = MONEY_PREFIX ? 1000000 : 10000;
function sumIdentifierRevenue() {
  return db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS t FROM ${MONEY_PREFIX}identifier_purchases`).get().t;
}
// The receipt for a username. Call inside the transaction that debits the account.
function recordIdentifierPurchase(name, pubkey) {
  db.prepare(`INSERT INTO ${MONEY_PREFIX}identifier_purchases(name,pubkey,amount_sats) VALUES(?,?,?)`).run(name, pubkey, IDENTIFIER_PRICE);
}
function recordTableDeparture(userId, tableId, stack) {
  db.prepare(`INSERT INTO table_departures(user_id,table_id,stack,left_at) VALUES(?,?,?,?)
    ON CONFLICT(user_id,table_id) DO UPDATE SET stack=excluded.stack,left_at=excluded.left_at`)
    .run(userId, tableId, Math.max(0, Math.trunc(Number(stack) || 0)), Math.floor(Date.now() / 1000));
}
function clearTableDeparture(userId, tableId) {
  db.prepare('DELETE FROM table_departures WHERE user_id=? AND table_id=?').run(userId, tableId);
}
function getTableDeparture(userId, tableId) {
  return db.prepare('SELECT stack,left_at FROM table_departures WHERE user_id=? AND table_id=?').get(userId, tableId) || null;
}
// Mint fees players paid for cancelling ecash withdrawals. Paid to the mint, not
// to the site: no longer owed to anyone, and never counted as income.
function sumEcashCancelFees() {
  if (!MONEY_PREFIX) return 0;
  try { return db.prepare('SELECT COALESCE(SUM(cancel_fee_charged),0) AS t FROM xsl_ecash_withdrawals').get().t; }
  catch (_) { return 0; } // a site without the ecash tables
}
// Grains the house has taken as rake: no longer owed to anyone.
function sumRake() {
  if (!MONEY_PREFIX) return 0;
  return db.prepare('SELECT COALESCE(SUM(amount),0) AS t FROM xsl_rake').get().t;
}
// Accounts whose balance differs from the sum of their recorded transfers.
// Positive diffSats = the balance holds sats its history cannot explain.
const ACCOUNT_CREDIT_KINDS = ['deposit', 'recovered_credit', 'table_cashout', 'withdrawal_refunded'];
function accountHistoryMismatches(limit = 20) {
  const marks = ACCOUNT_CREDIT_KINDS.map(() => '?').join(',');
  return db.prepare(`
    SELECT u.user_id AS userId, COALESCE(c.amount_sats,0) AS balanceSats, COALESCE(h.net,0) AS historySats,
           COALESCE(c.amount_sats,0) - COALESCE(h.net,0) AS diffSats
    FROM (SELECT user_id FROM ${CREDITS} WHERE table_id=? UNION SELECT user_id FROM ${TRANSFERS}) u
    LEFT JOIN ${CREDITS} c ON c.user_id=u.user_id AND c.table_id=?
    LEFT JOIN (SELECT user_id, SUM(CASE WHEN kind IN (${marks}) THEN amount_sats ELSE -amount_sats END) AS net
               FROM ${TRANSFERS} GROUP BY user_id) h ON h.user_id=u.user_id
    WHERE COALESCE(c.amount_sats,0) <> COALESCE(h.net,0)
    ORDER BY ABS(COALESCE(c.amount_sats,0) - COALESCE(h.net,0)) DESC LIMIT ?
  `).all(ACCOUNT, ACCOUNT, ...ACCOUNT_CREDIT_KINDS, limit);
}
// Deposits we still hold for a player who isn't seated (owed back to them): not
// yet seated/claimed, or a refund in progress. Part of the solvency "owed" total.
function sumHeldDeposits() {
  return db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS t FROM ${LEDGER}
    WHERE direction='deposit' AND status IN ('settled_unseated','refund_pending','amount_mismatch')`).get().t;
}
function getRecentLedger(limit = 100) {
  return db.prepare(`SELECT * FROM ${LEDGER} ORDER BY created_at DESC, id DESC LIMIT ?`).all(Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500));
}
// Deposits that settled but the player wasn't seated (e.g. socket churned while
// paying). Claimed when the player reconnects / re-requests a buy-in.
function getUnseatedDeposits(userId, tableId) {
  return db.prepare(`SELECT * FROM ${LEDGER} WHERE user_id=? AND table_id=? AND direction='deposit' AND status='settled_unseated' ORDER BY created_at ASC`).all(userId, tableId);
}
// Settled-unseated deposits older than the grace window become internal credit.
// Never send them to a profile Lightning address; only a withdrawal sends funds.
function getRefundableDeposits(graceSec) {
  const cutoff = Math.floor(Date.now() / 1000) - (graceSec || 120);
  return db.prepare(`SELECT * FROM ${LEDGER} WHERE direction='deposit' AND status='settled_unseated' AND settled_at IS NOT NULL AND settled_at < ? ORDER BY created_at ASC`).all(cutoff);
}

// Funds that remain withdrawable without a live seat: idle exits and failed
// cash-outs. Never use players.current_chips (a play-money/statistics field).
function getWalletCredit(userId, tableId) {
  return db.prepare(`SELECT amount_sats FROM ${CREDITS} WHERE user_id=? AND table_id=?`).get(userId, tableId)?.amount_sats || 0;
}
function addWalletCredit(userId, tableId, amount) {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Invalid wallet credit');
  if (getWalletCredit(userId, tableId) > Number.MAX_SAFE_INTEGER - amount) throw new Error('Wallet balance exceeds safe integer range');
  db.prepare(`INSERT INTO ${CREDITS}(user_id,table_id,amount_sats) VALUES(?,?,?)
    ON CONFLICT(user_id,table_id) DO UPDATE SET amount_sats=amount_sats+excluded.amount_sats`).run(userId, tableId, amount);
}
function takeWalletCredit(userId, tableId, amount) {
  const r = db.prepare(`UPDATE ${CREDITS} SET amount_sats=amount_sats-? WHERE user_id=? AND table_id=? AND amount_sats>=?`).run(amount, userId, tableId, amount);
  if (amount && r.changes !== 1) throw new Error('Available funds changed — please retry');
}
function sumWalletCredits() {
  return db.prepare(`SELECT COALESCE(SUM(amount_sats),0) AS total FROM ${CREDITS}`).get().total;
}
function getWalletDeposits(userId, tableId) {
  return db.prepare(`SELECT payment_hash, amount_sats, status, created_at,
    (SELECT expires_at FROM ${INTENTS} WHERE ledger_id=${LEDGER}.id) AS expires_at,
    CASE WHEN status='pending' THEN bolt11 ELSE NULL END AS bolt11
    FROM ${LEDGER} WHERE user_id=? AND table_id=? AND direction='deposit'
    AND status IN ('pending','settled_unseated') ORDER BY id DESC LIMIT 5`).all(userId, tableId);
}

// A reserved namespace keeps account liabilities in the existing solvency sum.
const ACCOUNT = '__account__';
function recordAccountTransfer(userId, tableId, kind, amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid transfer amount');
  db.prepare(`INSERT INTO ${TRANSFERS}(user_id,table_id,kind,amount_sats) VALUES(?,?,?,?)`).run(userId, tableId, kind, amount);
}
// Lazy, transactional migration also collects late legacy refunds/deposits.
function getAccountBalance(userId) {
  return db.transaction(() => {
    const credits = db.prepare(`SELECT * FROM ${CREDITS} WHERE user_id=? AND table_id<>? AND amount_sats>0`).all(userId, ACCOUNT);
    for (const row of credits) {
      takeWalletCredit(userId, row.table_id, row.amount_sats);
      addWalletCredit(userId, ACCOUNT, row.amount_sats);
      recordAccountTransfer(userId, row.table_id, 'recovered_credit', row.amount_sats);
    }
    const deposits = db.prepare(`SELECT * FROM ${LEDGER} WHERE user_id=? AND direction='deposit' AND status='settled_unseated'`).all(userId);
    for (const row of deposits) {
      addWalletCredit(userId, ACCOUNT, row.amount_sats);
      updateLedgerStatus(row.id, 'credited');
      recordAccountTransfer(userId, row.table_id, 'deposit', row.amount_sats);
    }
    return getWalletCredit(userId, ACCOUNT);
  })();
}
function creditAccount(userId, tableId, kind, amount) {
  if (!amount) return;
  db.transaction(() => {
    addWalletCredit(userId, ACCOUNT, amount);
    recordAccountTransfer(userId, tableId, kind, amount);
  })();
}
function debitAccount(userId, tableId, kind, amount) {
  db.transaction(() => {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid transfer amount');
    if (getAccountBalance(userId) < amount) throw new Error(`Insufficient account balance. Deposit ${MONEY_UNIT} first.`);
    takeWalletCredit(userId, ACCOUNT, amount);
    recordAccountTransfer(userId, tableId, kind, amount);
  })();
}
function getAccountHistory(userId) {
  return db.prepare(`SELECT id,table_id,kind,amount_sats,created_at FROM ${TRANSFERS} WHERE user_id=? ORDER BY id DESC LIMIT 20`).all(userId);
}

// Cleanup abuse log, expired challenges, and expired sessions every hour.
// unref() so this timer alone won't keep the process alive — the running
// server is held open by its HTTP listener, while a bare `require` (tests,
// CLI scripts) can still exit cleanly.
setInterval(() => {
  cleanupAbuseLog();
  cleanupExpiredChallenges();
  cleanupExpiredSessions();
}, 3600000).unref();

module.exports = {
  MONEY_PREFIX, MONEY_UNIT,
  MONEY_TABLES: { ledger: LEDGER, transfers: TRANSFERS, credits: CREDITS, intents: INTENTS, feeBudgets: FEE_BUDGETS, events: EVENTS },
  recordPaymentEvent, paymentMetrics,
  getNostrProfile, saveNostrProfile, getNip05Claim,
  ACCOUNT, getAccountBalance, creditAccount, debitAccount, recordAccountTransfer, getAccountHistory,
  db,
  saveHand,
  upsertPlayer,
  updatePlayerStats,
  updatePlayerLeftAt,
  getPlayer,
  getHand,
  getHandPlayers: handId => db.prepare('SELECT * FROM hand_players WHERE hand_id = ? ORDER BY seat_index').all(handId),
  getPlayerHands,
  upsertTable,
  updateTablePlayerCount,
  logAction,
  isRateLimited,
  banPlayer,
  isBanned,
  banIp,
  isIpBanned,
  unbanIp,
  getPlayerIp,
  getBannedIps,
  cleanupAbuseLog,
  // NOSTR auth
  getPlayerByPubkey,
  upsertNostrPlayer,
  createChallenge,
  getAndUseChallenge,
  setSessionToken,
  revokeSession,
  getPlayerBySession,
  cleanupExpiredChallenges,
  cleanupExpiredSessions,
  // Badges (NIP-58)
  awardBadge,
  hasBadge,
  getPlayerBadges,
  invalidateBadgeCache,
  // Crash recovery & atomic settlement
  saveHandSnapshot,
  getHandSnapshot,
  getAllHandSnapshots,
  deleteHandSnapshot,
  settleHand,
  // Lightning real-money ledger
  createDepositRow,
  settleDeposit,
  insertWithdrawalReserved,
  updateLedgerStatus,
  transitionLedgerStatus,
  getLedgerByHash,
  getLedgerById,
  getPendingLedger,
  getExpiredDeposits,
  sumSettledDeposits,
  sumSucceededWithdrawals,
  sumDepositsReceived,
  sumIdentifierRevenue, recordIdentifierPurchase, IDENTIFIER_PRICE,
  recordTableDeparture, getTableDeparture, clearTableDeparture, sumEcashCancelFees,
  sumRake,
  accountHistoryMismatches,
  sumHeldDeposits,
  getRecentLedger,
  getUnseatedDeposits,
  getRefundableDeposits,
  getWalletCredit,
  addWalletCredit,
  takeWalletCredit,
  sumWalletCredits,
  getWalletDeposits,
};
