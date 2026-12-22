#!/usr/bin/env node
'use strict';
/**
 * Moves the ecash notes the LOCAL test copy has made but nobody has used yet
 * into the LIVE site's house wallet, with no copying or pasting: the uncollected
 * withdrawal notes kept by the local site, and the note made by "Empty LOCAL
 * house wallet". Each note goes to the server over SSH and is never shown.
 * Safe to run again: a note that already arrived is not counted twice.
 *
 *   DRY_RUN=1 node scripts/move-local-to-live.cjs    only lists what would move
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, '.ecash-local');
const RUN = path.join(__dirname, 'run-local-ecash.cjs');
const DRY = process.env.DRY_RUN === '1';
const grains = n => `${Number(n).toLocaleString('en-US')} grains`;
const last = out => { try { return JSON.parse(String(out || '').trim().split('\n').pop()); } catch (_) { return null; } };
const teller = (command, body) => last(spawnSync(process.execPath, [RUN, 'teller', command], { input: body === undefined ? undefined : JSON.stringify(body), encoding: 'utf8' }).stdout);

console.log(`\nMove the LOCAL test copy's unused notes into the LIVE house wallet${DRY ? ' (dry run: nothing moves)' : ''}\n`);
const notes = [];

// 1. Withdrawal notes the local site still holds (encrypted with its own key).
const secrets = Object.fromEntries(fs.readFileSync(path.join(DIR, 'instance.env'), 'utf8').split('\n').filter(l => l.includes('=')).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
const key = Buffer.from(secrets.SCRUPLE_ECASH_NOTE_KEY, 'hex');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(ROOT, 'packages/backend')] }));
const db = new Database(path.join(DIR, 'local.db'), { readonly: true });
for (const row of db.prepare("SELECT amount, note_enc FROM xsl_ecash_withdrawals WHERE state='UNCLAIMED' AND note_enc IS NOT NULL AND cancel_requested_at IS NULL").all()) {
  const [version, iv, tag, body] = String(row.note_enc).split(':');
  if (version !== 'v1') continue;
  const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  notes.push({ what: `your withdrawal of ${grains(row.amount)} from the local site`, token: Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8') });
}
db.close();

// 2. The note "Empty LOCAL house wallet" made, if it has been run.
try {
  const memo = JSON.parse(fs.readFileSync(path.join(DIR, 'empty-house-wallet.json'), 'utf8'));
  const sent = teller('send', memo);
  if (sent && sent.ok && sent.token) notes.push({ what: `the float taken out of the local house wallet (${grains(memo.amount)})`, token: sent.token });
} catch (_) { /* never run */ }

if (!notes.length) { console.log('There are no unused notes in the local copy. Nothing to move.\n'); process.exit(0); }
let failed = 0;
for (const note of notes) {
  const worth = teller('decode', { token: note.token });
  console.log(`- ${note.what}${worth && worth.ok ? `: a note of ${grains(worth.amount)}` : ''}`);
  if (DRY) continue;
  const run = spawnSync('ssh', ['satoshistacks', '/root/stock-scruple-ecash-wallet.sh'], { input: `${note.token}\n`, encoding: 'utf8' });
  const lines = String(run.stdout || '').split('\n').filter(l => /^(Added|The house wallet now holds|Not added|That does not look)/.test(l));
  console.log(lines.length ? lines.map(l => `    ${l}`).join('\n') : '    No answer from the server. Nothing is lost: run this again.');
  if (run.status !== 0) failed += 1;
}
console.log(DRY ? '\nDry run only.\n' : failed ? '\nSome notes did not arrive. Nothing is lost: run this again in a minute.\n' : '\nDone. You can close this window.\n');
