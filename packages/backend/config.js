/**
 * Centralized configuration for SatoshiStacks
 * All constants, env vars, and tuning values in one place.
 */

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '.env') });

// The admin token can pause the site and withdraw the house's spare money: a
// short one can be guessed. (deploy-app.sh generates 64 hex characters.)
if (process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.length < 16) {
  console.error('FATAL: ADMIN_TOKEN is too short. Use at least 16 characters; `openssl rand -hex 32` makes a good one.');
  process.exit(1);
}
if (!process.env.ADMIN_TOKEN) {
  console.error('FATAL: ADMIN_TOKEN environment variable is not set. Refusing to start with insecure admin access. Set ADMIN_TOKEN in your .env file.');
  process.exit(1);
}

// ==================== LIGHTNING / REAL MONEY ====================
// Master switch. When false (the default), EVERY table behaves as play-money and
// NO Lightning infra is required — the live play-money site is unaffected. Only
// when REALMONEY_ENABLED=true does a table flagged `realMoney` accept real sats.
const REALMONEY_ENABLED = process.env.REALMONEY_ENABLED === 'true';
// Kill switch for outbound payments (default ON; set to 'false' to freeze cash-outs).
const WITHDRAWALS_ENABLED = process.env.WITHDRAWALS_ENABLED !== 'false';
function integerSetting(name, fallback, min, max = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}: expected an integer from ${min} to ${max}`);
  return value;
}

const LIGHTNING = {
  network: process.env.LIGHTNING_NETWORK || 'regtest', // regtest | signet | mainnet
  host: process.env.LND_HOST || '127.0.0.1',
  port: process.env.LND_PORT || 10009,
  macaroonPath: process.env.LND_MACAROON_PATH || null,
  tlsCertPath: process.env.LND_TLS_CERT_PATH || null,
  ownPubkey: process.env.LND_OWN_PUBKEY || null, // self-pay-loop guard
  hotWalletCapSats: parseInt(process.env.HOT_WALLET_CAP_SATS || '0', 10),
  maxWithdrawalSats: parseInt(process.env.MAX_WITHDRAWAL_SATS || '0', 10),
  withdrawalFeeLimitSats: integerSetting('WITHDRAWAL_FEE_LIMIT_SATS', 500, 0),
  withdrawalFeeBaseSats: integerSetting('WITHDRAWAL_FEE_BASE_SATS', 50, 0),
  withdrawalFeeRatePpm: integerSetting('WITHDRAWAL_FEE_RATE_PPM', 2000, 0, 1000000),
  feeReserveSats: integerSetting('ROUTING_FEE_RESERVE_SATS', 5000, 0),
  maxPaymentPaths: integerSetting('LIGHTNING_MAX_PAYMENT_PATHS', 8, 1, 16),
  paymentTimeoutSec: integerSetting('LIGHTNING_PAYMENT_TIMEOUT_SEC', 60, 1, 300),
  readTimeoutMs: integerSetting('LND_READ_TIMEOUT_MS', 10000, 100, 60000),
  invoiceExpirySec: parseInt(process.env.INVOICE_EXPIRY_SEC || '600', 10),
  // Largest single deposit invoice. An unpaid invoice counts against the
  // hot-wallet cap until it expires, so one request must not consume it all.
  maxDepositSats: integerSetting('MAX_DEPOSIT_SATS', 100000, 1),
};

// ==================== SCRUPLE / REAL MONEY ====================
// Second master switch. When true, tables whose currency is 'grains' take real
// Scruple (XSL): each player gets a personal on-chain deposit address and can
// withdraw to any Scruple address. The site keeps ONE real-money ledger at a
// time, so this cannot be combined with REALMONEY_ENABLED (Lightning); the
// Lightning code is untouched and comes back by flipping the two switches.
const SCRUPLE_ENABLED = process.env.SCRUPLE_ENABLED === 'true';
const SCRUPLE = {
  network: process.env.SCRUPLE_NETWORK || 'mainnet', // mainnet | testnet | devnet
  rpc: process.env.SCRUPLE_RPC || '127.0.0.1:18332',
  cookieFile: process.env.SCRUPLE_COOKIE_FILE || null,   // <node data dir>/.cookie
  walletPath: process.env.SCRUPLE_WALLET_PATH || null,   // hot wallet file
  tellerPath: process.env.SCRUPLE_TELLER_PATH || null,   // scruple-teller binary
  // Blocks a deposit must be buried under before it is credited (1 = first block).
  depositConfirmations: integerSetting('SCRUPLE_DEPOSIT_CONFIRMATIONS', 2, 1, 1000),
  // Small deposits are credited as soon as the node has held them in its
  // mempool for a few seconds with no competing transaction. Scruple's mempool
  // rules (first-seen, output-preserving fee bumps, double-spend proofs) stop an
  // ordinary sender from taking such a payment back; a miner still can, by
  // putting a conflicting payment straight into a block. The two limits below
  // bound what that could ever cost: one deposit, and all unburied ones together.
  instantDeposits: process.env.SCRUPLE_INSTANT_DEPOSITS !== 'false',
  // 0 = no limit of its own. Unset, the unburied total is bounded by the
  // hot-wallet cap if there is one, and otherwise not at all.
  instantDepositMaxGrains: integerSetting('SCRUPLE_INSTANT_DEPOSIT_MAX_GRAINS', 0, 0),
  instantExposureCapGrains: integerSetting('SCRUPLE_INSTANT_EXPOSURE_CAP_GRAINS', 0, 0),
  instantDelayMs: integerSetting('SCRUPLE_INSTANT_DELAY_MS', 10000, 0, 600000),
  // Blocks after which a withdrawal is final. Until then it is re-sent if the network drops it.
  withdrawalConfirmations: integerSetting('SCRUPLE_WITHDRAWAL_CONFIRMATIONS', 2, 1, 1000),
  // A coin pays a withdrawal only once it is this deep in the chain.
  spendConfirmations: integerSetting('SCRUPLE_SPEND_CONFIRMATIONS', 2, 1, 1000),
  // Optional limits; 0 = none. With a cap, new deposits are refused (the
  // address is hidden) once the site owes that much in total.
  hotWalletCapGrains: integerSetting('SCRUPLE_HOT_WALLET_CAP_GRAINS', 0, 0),
  maxWithdrawalGrains: integerSetting('SCRUPLE_MAX_WITHDRAWAL_GRAINS', 0, 0),
  // Smallest withdrawal. The network refuses outputs under 5,000 grains.
  minWithdrawalGrains: integerSetting('SCRUPLE_MIN_WITHDRAWAL_GRAINS', 10000, 5000),
  // Flat network fee taken out of each withdrawal. It pays the miner fee, so the
  // hot wallet never shrinks below what players are owed.
  withdrawalFeeGrains: integerSetting('SCRUPLE_WITHDRAWAL_FEE_GRAINS', 1000, 0),
  feeRate: integerSetting('SCRUPLE_FEE_RATE', 1, 1, 1000), // grains per byte
  // House rake on the real-money table: this many hundredths of a percent of
  // each pot that sees a flop, never more than the cap. 250 = 2.5%; the cap is
  // two big blinds at Silo 1M. (Card rooms commonly take about 5%, capped near
  // three big blinds.) Players see both figures in the table menu.
  rakeBps: integerSetting('SCRUPLE_RAKE_BPS', 250, 0, 1000),
  rakeCapGrains: integerSetting('SCRUPLE_RAKE_CAP_GRAINS', 20000, 0),
  // A hand dealt to fewer players than this is not raked. 3 = heads-up play is
  // free (owner's decision, 2026-12-24: with two players nearly every pot sees a
  // flop, and the rake cost each of them more than a good player wins).
  rakeMinPlayers: integerSetting('SCRUPLE_RAKE_MIN_PLAYERS', 3, 0, 6),
  pollMs: integerSetting('SCRUPLE_POLL_MS', 10000, 500, 600000),
  rpcTimeoutMs: integerSetting('SCRUPLE_RPC_TIMEOUT_MS', 10000, 100, 60000),
  tellerTimeoutMs: integerSetting('SCRUPLE_TELLER_TIMEOUT_MS', 120000, 1000, 600000),
};
const GRAINS_PER_SCRUPLE = 100000000;
const SCRUPLE_DUST_GRAINS = 5000;

// ==================== SCRUPLE ECASH (cashier only) ====================
// A second way in and out of the same Scruple account: the player hands in an
// ecash note to deposit, and is handed one to withdraw. Off by default; with it
// off nothing below is read. The mint must be on this instance's own network
// (SCRUPLE_NETWORK): the server asks it at start-up and refuses to run otherwise.
const SCRUPLE_ECASH_ENABLED = process.env.SCRUPLE_ECASH_ENABLED === 'true';
// Ecash is the only way in and out. On-chain deposits and withdrawals were
// removed (owner's decision, 2026-12-23): there is no node, no hot wallet and
// no deposit address. The setting is kept only so an old .env that still asks
// for the chain is refused out loud instead of being silently ignored.
if (process.env.SCRUPLE_ONCHAIN_ENABLED === 'true') {
  console.error('FATAL: SCRUPLE_ONCHAIN_ENABLED=true, but on-chain deposits and withdrawals have been removed. Ecash is the only rail: remove the setting (or set it to false).');
  process.exit(1);
}
const SCRUPLE_ONCHAIN_ENABLED = false;
const SCRUPLE_ECASH = {
  mintUrl: process.env.SCRUPLE_ECASH_MINT_URL || null,
  federationId: (process.env.SCRUPLE_ECASH_FEDERATION_ID || '').toLowerCase() || null,
  walletDir: process.env.SCRUPLE_ECASH_WALLET_DIR || null,     // house ecash wallet folder
  tellerPath: process.env.SCRUPLE_ECASH_TELLER_PATH || null,   // scruple-ecash-teller binary
  // 64 hex characters. Encrypts the withdrawal notes kept until they are collected.
  noteKey: process.env.SCRUPLE_ECASH_NOTE_KEY || null,
  // The mint takes its swap fee out of every note, so a note must be worth more than that.
  minDepositGrains: integerSetting('SCRUPLE_ECASH_MIN_DEPOSIT_GRAINS', 1000, 2),
  minWithdrawalGrains: integerSetting('SCRUPLE_ECASH_MIN_WITHDRAWAL_GRAINS', 1000, 2),
  maxWithdrawalGrains: integerSetting('SCRUPLE_ECASH_MAX_WITHDRAWAL_GRAINS', 0, 0), // 0 = none
  // Spare house money the owner cannot take out from the admin page: it stays to
  // pay the mint's fees, so an owner withdrawal can never leave the site short.
  houseReserveGrains: integerSetting('SCRUPLE_ECASH_HOUSE_RESERVE_GRAINS', 10000, 0),
  // How often uncollected notes are checked and unfinished requests retried.
  pollMs: integerSetting('SCRUPLE_ECASH_POLL_MS', 30000, 500, 600000),
  tellerTimeoutMs: integerSetting('SCRUPLE_ECASH_TELLER_TIMEOUT_MS', 120000, 1000, 600000),
};

if (SCRUPLE_ECASH_ENABLED) {
  const stop = (message) => { console.error(`FATAL: ${message}`); process.exit(1); };
  if (!SCRUPLE_ENABLED) stop('SCRUPLE_ECASH_ENABLED=true needs SCRUPLE_ENABLED=true: ecash is a way in and out of the Scruple account.');
  const required = {
    SCRUPLE_ECASH_MINT_URL: SCRUPLE_ECASH.mintUrl,
    SCRUPLE_ECASH_FEDERATION_ID: SCRUPLE_ECASH.federationId,
    SCRUPLE_ECASH_WALLET_DIR: SCRUPLE_ECASH.walletDir,
    SCRUPLE_ECASH_TELLER_PATH: SCRUPLE_ECASH.tellerPath,
    SCRUPLE_ECASH_NOTE_KEY: SCRUPLE_ECASH.noteKey,
  };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) stop(`SCRUPLE_ECASH_ENABLED=true but missing ecash config: ${missing.join(', ')}.`);
  if (!/^https:\/\//.test(SCRUPLE_ECASH.mintUrl)) stop('SCRUPLE_ECASH_MINT_URL must be an https:// address.');
  if (!/^[0-9a-f]{64}$/.test(SCRUPLE_ECASH.federationId)) stop('SCRUPLE_ECASH_FEDERATION_ID must be 64 hex characters.');
  if (!/^[0-9a-fA-F]{64}$/.test(SCRUPLE_ECASH.noteKey)) stop('SCRUPLE_ECASH_NOTE_KEY must be 64 hex characters (32 random bytes).');
}
if (SCRUPLE_ENABLED && !SCRUPLE_ECASH_ENABLED) {
  console.error('WARNING: SCRUPLE_ENABLED=true without SCRUPLE_ECASH_ENABLED=true. Ecash is the only way to deposit or withdraw, so the cashier has no way in or out until it is switched on.');
}

if (SCRUPLE_ENABLED) {
  if (REALMONEY_ENABLED) {
    console.error('FATAL: SCRUPLE_ENABLED and REALMONEY_ENABLED cannot both be true. The site keeps one real-money ledger at a time.');
    process.exit(1);
  }
  if (!['mainnet', 'testnet', 'devnet'].includes(SCRUPLE.network)) {
    console.error('FATAL: SCRUPLE_NETWORK must be mainnet, testnet or devnet.');
    process.exit(1);
  }
  // Both limits are optional: 0 (or unset) means none. Players may then hold
  // and withdraw any amount. If both are set, a full balance must fit in one withdrawal.
  if (SCRUPLE.hotWalletCapGrains > 0 && SCRUPLE.maxWithdrawalGrains > 0 && SCRUPLE.maxWithdrawalGrains < SCRUPLE.hotWalletCapGrains) {
    console.error('FATAL: SCRUPLE_MAX_WITHDRAWAL_GRAINS must cover SCRUPLE_HOT_WALLET_CAP_GRAINS so a full balance can always exit.');
    process.exit(1);
  }
  if (SCRUPLE.minWithdrawalGrains - SCRUPLE.withdrawalFeeGrains < SCRUPLE_DUST_GRAINS) {
    console.error('FATAL: SCRUPLE_MIN_WITHDRAWAL_GRAINS minus SCRUPLE_WITHDRAWAL_FEE_GRAINS must be at least 5000 grains (the network dust floor).');
    process.exit(1);
  }
  if (!process.env.CORS_ORIGIN || process.env.CORS_ORIGIN === '*') {
    console.error('FATAL: real-money mode requires an explicit CORS_ORIGIN.');
    process.exit(1);
  }
}

// Startup guard: a real-money node must have its Lightning wiring + exposure caps
// configured. This NEVER trips on the default play-money deploy (REALMONEY_ENABLED unset).
if (REALMONEY_ENABLED) {
  if (LIGHTNING.feeReserveSats < LIGHTNING.withdrawalFeeLimitSats) throw new Error('ROUTING_FEE_RESERVE_SATS must cover at least one maximum withdrawal routing fee');
  const required = {
    LND_MACAROON_PATH: LIGHTNING.macaroonPath,
    LND_TLS_CERT_PATH: LIGHTNING.tlsCertPath,
    LND_OWN_PUBKEY: LIGHTNING.ownPubkey,
  };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) {
    console.error(`FATAL: REALMONEY_ENABLED=true but missing Lightning config: ${missing.join(', ')}. Refusing to start a real-money node without LND wiring.`);
    process.exit(1);
  }
  if (![LIGHTNING.hotWalletCapSats, LIGHTNING.maxWithdrawalSats, LIGHTNING.invoiceExpirySec].every(n => Number.isSafeInteger(n) && n > 0) ||
      !Number.isSafeInteger(LIGHTNING.withdrawalFeeLimitSats) || LIGHTNING.withdrawalFeeLimitSats < 0) {
    console.error('FATAL: REALMONEY_ENABLED=true requires HOT_WALLET_CAP_SATS and MAX_WITHDRAWAL_SATS (>0) to bound node exposure.');
    process.exit(1);
  }
  if (LIGHTNING.maxWithdrawalSats < LIGHTNING.hotWalletCapSats) {
    console.error('FATAL: MAX_WITHDRAWAL_SATS must cover HOT_WALLET_CAP_SATS so a full balance can always exit.');
    process.exit(1);
  }
  if (!process.env.CORS_ORIGIN || process.env.CORS_ORIGIN === '*') {
    console.error('FATAL: real-money mode requires an explicit CORS_ORIGIN.');
    process.exit(1);
  }
}

// What the running code is: the release's commit when deployed, else this
// start-up. Pages compare it with what they loaded and offer to reload.
let RELEASE_VERSION = `dev-${Date.now()}`;
try { RELEASE_VERSION = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'RELEASE_SHA'), 'utf8').trim().slice(0, 12) || RELEASE_VERSION; } catch (_) { /* not a deployed release */ }

module.exports = {
  RELEASE_VERSION,
  REALMONEY_ENABLED,
  WITHDRAWALS_ENABLED,
  DEPOSITS_ENABLED: process.env.DEPOSITS_ENABLED !== 'false',
  LIGHTNING,
  SCRUPLE_ENABLED,
  SCRUPLE,
  GRAINS_PER_SCRUPLE,
  SCRUPLE_DUST_GRAINS,
  SCRUPLE_ECASH_ENABLED,
  SCRUPLE_ONCHAIN_ENABLED,
  SCRUPLE_ECASH,
  // The one currency this process holds real money in: 'grains' (Scruple),
  // 'sats' (Lightning) or null (every table is play money).
  MONEY_CURRENCY: SCRUPLE_ENABLED ? 'grains' : REALMONEY_ENABLED ? 'sats' : null,
  tableCurrency(tableId) {
    return (typeof tableId === 'string' && Object.hasOwn(this.TABLE_CONFIGS, tableId) && this.TABLE_CONFIGS[tableId].currency) || 'sats';
  },
  // True only when this table is flagged for real money AND its currency is the
  // one whose master switch is on. A sats table on a Scruple site (or the
  // reverse) is a play-money table.
  isRealMoney(tableId) {
    return !!this.MONEY_CURRENCY && typeof tableId === 'string' && Object.hasOwn(this.TABLE_CONFIGS, tableId)
      && !!this.TABLE_CONFIGS[tableId].realMoney && this.tableCurrency(tableId) === this.MONEY_CURRENCY;
  },
  PORT: process.env.PORT || 3001,
  HOST: process.env.HOST || '127.0.0.1',
  CORS_ORIGIN: process.env.CORS_ORIGIN || '*',
  ADMIN_TOKEN: process.env.ADMIN_TOKEN,
  NOSTR_SERVER_NSEC: process.env.NOSTR_SERVER_NSEC || null,
  // Operator alerts (services/alerts.js). Both optional; set at least one for real money.
  ALERT_NTFY_URL: process.env.ALERT_NTFY_URL || null,
  ALERT_NOSTR_NPUB: process.env.ALERT_NOSTR_NPUB || null,

  // Game rules
  NUM_SEATS: 6,

  // Table definitions
  TABLE_CONFIGS: Object.assign(Object.create(null), {
    station100: {
      id: 'station100', route: '/station100', name: 'Station 100', emoji: '',
      smallBlind: 50, bigBlind: 100, minBuyin: 5000, maxBuyin: 10000,
      mode: 'open', minPlayersToStart: 2, realMoney: true, currency: 'sats',
    },
    // Scruple tables ("silos"): every amount is in grains (100,000,000 grains =
    // 1 XSL). The number in the name is the largest buy-in.
    silo1m: {
      id: 'silo1m', route: '/silo1m', name: 'Silo 1M', emoji: '',
      smallBlind: 5000, bigBlind: 10000, minBuyin: 200000, maxBuyin: 1000000,
      mode: 'open', minPlayersToStart: 2, realMoney: true, currency: 'grains',
    },
  }),
  // Tables that no longer exist. Their address goes to the successor, and what
  // a saved table state still holds for players goes back to their accounts
  // on start-up (services/retired-tables.js).
  RETIRED_TABLES: Object.assign(Object.create(null), {
    silo1000: { route: '/silo1000', currency: 'grains', successor: 'silo1m' }, // "Silo 1000", blinds 500/1,000, until 2026-12-13
  }),
  DEFAULT_TABLE: SCRUPLE_ENABLED ? 'silo1m' : 'station100',
  // The rake a table takes. Only a table playing for real Scruple is raked.
  tableRake(tableId) {
    return this.SCRUPLE_ENABLED && this.isRealMoney(tableId)
      ? { bps: this.SCRUPLE.rakeBps, cap: this.SCRUPLE.rakeCapGrains, minPlayers: this.SCRUPLE.rakeMinPlayers } : { bps: 0, cap: 0, minPlayers: 0 };
  },

  // Anti-rathole
  RATHOLE_WINDOW_MS: 2 * 60 * 60 * 1000, // 2 hours

  // Timeouts
  DISCONNECT_GRACE_MS: 60000,   // 60s before auto-sit-out
  SOCKET_CLEANUP_MS: 10000,     // 10s before cleaning socket mapping

  // Rate limiting
  AUTH_RATE_LIMIT: { maxRequests: 10, windowSec: 60 },
  ACTION_RATE_LIMIT: { maxActions: 10, windowSec: 10 },
  JOIN_RATE_LIMIT: { maxActions: 10, windowSec: 10 },
  // Two players on one network may not sit at the same table. Set
  // ONE_SEAT_PER_NETWORK=false to allow it (a meetup playing from one venue).
  ONE_SEAT_PER_NETWORK: process.env.ONE_SEAT_PER_NETWORK !== 'false',
  WITHDRAWAL_RATE_LIMIT: { maxActions: 5, windowSec: 60 },
  ADMIN_RATE_LIMIT: { maxRequests: 30, windowSec: 60 },

  // Observer name generation
  OBSERVER_ADJECTIVES: ['Curious', 'Lucky', 'Swift', 'Cosmic', 'Zen', 'Bold', 'Neon', 'Pixel', 'Lunar', 'Solar', 'Turbo', 'Ultra'],
  OBSERVER_NOUNS: ['Satoshi', 'Whale', 'Hodler', 'Degen', 'Ape', 'Llama', 'Fox', 'Wolf', 'Eagle', 'Panda', 'Tiger', 'Bear'],

  // NOSTR relays
  RELAYS: [
    'wss://relay.damus.io',
    'wss://relay.nostr.band',
    'wss://nos.lol',
    'wss://relay.primal.net'
  ],

  // NIP-58 badge definitions
  BADGE_DEFINITIONS: [
    { id: 'card-player', name: 'Card Player', description: 'Played 1000 hands on SatoshiStacks', icon: '🃏', d_tag: 'card-player' },
    { id: 'royal-flush', name: 'Royal Flush', description: 'Hit a Royal Flush on SatoshiStacks', icon: '👑', d_tag: 'royal-flush' }
  ],
};
