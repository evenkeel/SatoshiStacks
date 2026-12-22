#!/usr/bin/env node
'use strict';
/**
 * Runs a local copy of the site on the REAL Scruple ecash mint (mainnet):
 * Scruple accounts and tables, ecash as the only way in and out, no node and no
 * on-chain wallet. The grains are real. Keep the amounts small.
 *
 *   node scripts/run-local-ecash.cjs              start the site on http://localhost:3411
 *   node scripts/run-local-ecash.cjs teller ...   run the ecash helper against this
 *                                                 instance's house wallet, for example
 *       node scripts/run-local-ecash.cjs teller balance
 *       echo '{"amount":200000}' | node scripts/run-local-ecash.cjs teller fund-address
 *       echo '{"quote_id":"..."}' | node scripts/run-local-ecash.cjs teller fund-claim
 *   node scripts/run-local-ecash.cjs wallet ...   a PLAYER's wallet, to try the site from
 *                                                 the outside (the upstream scruple-cash
 *                                                 program, kept in .ecash-local/), for example
 *       node scripts/run-local-ecash.cjs wallet balance
 *       node scripts/run-local-ecash.cjs wallet receive "scashA..."     collect a withdrawal note
 *       node scripts/run-local-ecash.cjs wallet send --amount 25000     make a note to deposit
 *
 * Everything it keeps (database, house ecash wallet, its own admin token, note
 * key and wallet passphrase) lives in .ecash-local/, which is git-ignored. Those
 * files hold seeds and keys to real grains: never commit, print or copy them,
 * and back the folder up before deleting anything. It never uses the live
 * site's database, wallet, alert channels or Nostr identity. Use Node 24 (.nvmrc).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, '.ecash-local');
const WALLET = path.join(DIR, 'ecash-wallet');
const NETWORK = 'mainnet';
const MINT = 'https://scruple.grownostr.org';
const FEDERATION = '927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5';
const PIN = 'e5d110f767152b6f9f623cbc5cfd0d077105ac23'; // the same upstream commit as tools/scruple-ecash-teller/Cargo.toml
const TELLER = path.join(ROOT, 'tools/scruple-ecash-teller/target/release/scruple-ecash-teller');

// A player's wallet: the upstream wallet program at the same pinned commit
// as the helper, built into .ecash-local/ and never shared with any other project.
if (process.argv[2] === 'wallet') {
  const TOOL = path.join(DIR, 'player-tool/bin/scruple-cash');
  const PLAYER = path.join(DIR, 'player-wallet');
  if (!fs.existsSync(TOOL)) {
    console.error('The player wallet is not built. Build it with the rustup toolchain (from the project folder):\n'
      + '  T=~/.rustup/toolchains/stable-aarch64-apple-darwin/bin && RUSTC=$T/rustc $T/cargo install --locked \\\n'
      + `    --git https://github.com/scruple-money/scruple-mint --rev ${PIN} \\\n`
      + '    scruple-cash-wallet --bin scruple-cash --root .ecash-local/player-tool');
    process.exit(1);
  }
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const args = process.argv.slice(3);
  const base = ['--network', NETWORK, '--wallet-dir', PLAYER];
  const run = (list, stdio = 'inherit') => spawnSync(TOOL, [...base, ...list], { stdio, env: { PATH: process.env.PATH || '' } });
  // First use: make the wallet (its 24 words go to a private file, not the screen) and join the mint.
  if (!fs.existsSync(path.join(PLAYER, 'wallet.json'))) {
    fs.mkdirSync(PLAYER, { recursive: true, mode: 0o700 });
    const made = run(['init'], ['ignore', 'pipe', 'inherit']);
    if (made.status !== 0) { console.error('The player wallet could not be created.'); process.exit(1); }
    fs.writeFileSync(path.join(PLAYER, 'seed-words.txt'), made.stdout, { mode: 0o600 });
    if (run(['join', MINT], ['ignore', 'ignore', 'inherit']).status !== 0) { console.error('The player wallet could not join the mint (is it reachable?).'); process.exit(1); }
    console.error('Made a new player wallet in .ecash-local/player-wallet. Its 24 words are in seed-words.txt there: real grains, keep them private.');
  }
  // send needs the federation; add it unless given.
  const full = args[0] === 'send' && !args.includes('--fed-id') ? [...args, '--fed-id', FEDERATION] : args;
  // send and receive answer with pages of signatures: show only what matters.
  if (args[0] !== 'send' && args[0] !== 'receive') process.exit(run(full).status ?? 1);
  const done = run(full, ['inherit', 'pipe', 'inherit']);
  let reply = null;
  try { reply = JSON.parse(done.stdout.toString()); } catch (_) { /* not JSON: an error message */ }
  if (done.status !== 0 || !reply) { process.stdout.write(done.stdout); process.exit(done.status ?? 1); }
  if (args[0] === 'send') {
    const note = Object.values(reply).find(v => typeof v === 'string' && v.startsWith('scashA'));
    console.log(`Note for ${reply.amount_grains} grains (mint fee ${reply.fee_grains}, ${reply.change_grains} left in this wallet as change).`);
    console.log('Paste this whole line into the site\'s Deposit ecash box:\n');
    console.log(note);
  } else {
    console.log(`Received ${reply.amount_grains} grains into this wallet.`);
  }
  process.exit(0);
}

if (!fs.existsSync(TELLER)) {
  console.error('The ecash helper is not built. Build it with the rustup toolchain:\n'
    + '  cd tools/scruple-ecash-teller && T=~/.rustup/toolchains/stable-aarch64-apple-darwin/bin && RUSTC=$T/rustc $T/cargo build --release');
  process.exit(1);
}
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });

// This instance's own secrets, made once. The passphrase encrypts the house
// wallet file, so a copy of the wallet folder alone is no use to anyone.
const envFile = path.join(DIR, 'instance.env');
if (!fs.existsSync(envFile)) {
  fs.writeFileSync(envFile, `ADMIN_TOKEN=${crypto.randomBytes(24).toString('hex')}\nSCRUPLE_ECASH_NOTE_KEY=${crypto.randomBytes(32).toString('hex')}\nSCRUPLE_ECASH_PASSPHRASE=${crypto.randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
}
const secrets = Object.fromEntries(fs.readFileSync(envFile, 'utf8').split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));

const walletFlags = ['--network', NETWORK, '--mint', MINT, '--federation', FEDERATION, '--wallet-dir', WALLET];
const PASSPHRASE = process.env.SCRUPLE_ECASH_PASSPHRASE || secrets.SCRUPLE_ECASH_PASSPHRASE || '';
const tellerEnv = { PATH: process.env.PATH || '', SCRUPLE_ECASH_PASSPHRASE: PASSPHRASE };

if (process.argv[2] === 'teller') {
  const command = process.argv[3];
  const flags = command === 'info' ? ['--mint', MINT]
    : command === 'decode' ? ['--network', NETWORK, '--federation', FEDERATION]
    : command === 'forget' ? ['--network', NETWORK, '--wallet-dir', WALLET]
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
  SATOSHISTACKS_DB_PATH: path.join(DIR, 'local.db'),
  REALMONEY_ENABLED: 'false',
  SCRUPLE_ENABLED: 'true',
  SCRUPLE_NETWORK: NETWORK,
  SCRUPLE_ONCHAIN_ENABLED: 'false',
  SCRUPLE_ECASH_ENABLED: 'true',
  SCRUPLE_ECASH_MINT_URL: MINT,
  SCRUPLE_ECASH_FEDERATION_ID: FEDERATION,
  SCRUPLE_ECASH_WALLET_DIR: WALLET,
  SCRUPLE_ECASH_TELLER_PATH: TELLER,
  ADMIN_TOKEN: secrets.ADMIN_TOKEN,
  SCRUPLE_ECASH_NOTE_KEY: secrets.SCRUPLE_ECASH_NOTE_KEY,
  SCRUPLE_ECASH_PASSPHRASE: PASSPHRASE,
  // Never the live site's Nostr identity, alert channels or on-chain wallet.
  // (Set, but empty: the backend's own .env cannot fill them in.)
  NOSTR_SERVER_NSEC: '',
  ALERT_NTFY_URL: '',
  ALERT_NOSTR_NPUB: '',
  SCRUPLE_PASSPHRASE: '',
});
process.chdir(ROOT);
require(path.join(ROOT, 'packages/backend/server.js'));
