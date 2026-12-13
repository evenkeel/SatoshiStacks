#!/usr/bin/env node
'use strict';
/**
 * Runs the local TESTNET ecash copy of the site: Scruple accounts and tables,
 * ecash as the only way in and out, no node and no on-chain wallet.
 *
 *   node scripts/run-testnet-ecash.cjs              start the site on http://localhost:3411
 *   node scripts/run-testnet-ecash.cjs teller ...   run the ecash helper against this
 *                                                   instance's house wallet, for example
 *       node scripts/run-testnet-ecash.cjs teller balance
 *       echo '{"amount":200000}' | node scripts/run-testnet-ecash.cjs teller fund-address
 *       echo '{"quote_id":"..."}' | node scripts/run-testnet-ecash.cjs teller fund-claim
 *
 * Everything it keeps (database, house ecash wallet, its own admin token and
 * note key) lives in .testnet/, which is git-ignored. Those files hold a seed
 * and keys: never commit, print or copy them. It never uses the mainnet site's
 * database, wallet, alert channels or Nostr identity. Use Node 24 (.nvmrc).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, '.testnet');
const WALLET = path.join(DIR, 'ecash-wallet');
const MINT = 'https://testmint.scruple.money';
const FEDERATION = 'b5786e95336b32259468f7fd2ccf0dfed3619d51896bffcddd17a5f4f0028d5f';
const TELLER = path.join(ROOT, 'tools/scruple-ecash-teller/target/release/scruple-ecash-teller');

if (!fs.existsSync(TELLER)) {
  console.error('The ecash helper is not built. Build it with the rustup toolchain:\n'
    + '  cd tools/scruple-ecash-teller && T=~/.rustup/toolchains/stable-aarch64-apple-darwin/bin && RUSTC=$T/rustc $T/cargo build --release');
  process.exit(1);
}
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });

// This instance's own secrets, made once.
const envFile = path.join(DIR, 'instance.env');
if (!fs.existsSync(envFile)) {
  fs.writeFileSync(envFile, `ADMIN_TOKEN=${crypto.randomBytes(24).toString('hex')}\nSCRUPLE_ECASH_NOTE_KEY=${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
}
const secrets = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));

const walletFlags = ['--network', 'testnet', '--mint', MINT, '--federation', FEDERATION, '--wallet-dir', WALLET];
const tellerEnv = { PATH: process.env.PATH || '', SCRUPLE_ECASH_PASSPHRASE: process.env.SCRUPLE_ECASH_PASSPHRASE || '' };

if (process.argv[2] === 'teller') {
  const command = process.argv[3];
  const flags = command === 'info' ? ['--mint', MINT]
    : command === 'decode' ? ['--network', 'testnet', '--federation', FEDERATION]
    : command === 'forget' ? ['--network', 'testnet', '--wallet-dir', WALLET]
    : walletFlags;
  const run = spawnSync(TELLER, [command, ...flags], { stdio: 'inherit', env: tellerEnv });
  process.exit(run.status ?? 1);
}

// The house ecash wallet, made on first run. Its 24 words stay inside the file.
if (!fs.existsSync(path.join(WALLET, 'wallet.json'))) {
  const made = spawnSync(TELLER, ['init', ...walletFlags], { stdio: ['ignore', 'ignore', 'inherit'], env: tellerEnv });
  if (made.status !== 0) { console.error('The house ecash wallet could not be created (is the mint reachable?).'); process.exit(1); }
}

const PORT = process.env.PORT || '3411';
Object.assign(process.env, {
  PORT,
  NODE_ENV: 'production',
  CORS_ORIGIN: `http://localhost:${PORT}`,
  SATOSHISTACKS_DB_PATH: path.join(DIR, 'testnet.db'),
  REALMONEY_ENABLED: 'false',
  SCRUPLE_ENABLED: 'true',
  SCRUPLE_NETWORK: 'testnet',
  SCRUPLE_ONCHAIN_ENABLED: 'false',
  SCRUPLE_ECASH_ENABLED: 'true',
  SCRUPLE_ECASH_MINT_URL: MINT,
  SCRUPLE_ECASH_FEDERATION_ID: FEDERATION,
  SCRUPLE_ECASH_WALLET_DIR: WALLET,
  SCRUPLE_ECASH_TELLER_PATH: TELLER,
  ADMIN_TOKEN: secrets.ADMIN_TOKEN,
  SCRUPLE_ECASH_NOTE_KEY: secrets.SCRUPLE_ECASH_NOTE_KEY,
  // Never the live site's Nostr identity, alert channels or on-chain wallet.
  // (Set, but empty: the backend's own .env cannot fill them in.)
  NOSTR_SERVER_NSEC: '',
  ALERT_NTFY_URL: '',
  ALERT_NOSTR_NPUB: '',
  SCRUPLE_PASSPHRASE: '',
});
process.chdir(ROOT);
require(path.join(ROOT, 'packages/backend/server.js'));
