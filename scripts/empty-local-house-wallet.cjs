#!/usr/bin/env node
'use strict';
/**
 * Takes everything out of the LOCAL test copy's house ecash wallet as one note,
 * shown on this screen only. Asking again shows the same note: it is never made
 * twice. Withdraw your own account balance on the local site first; this takes
 * what is left (the float). Double-click "Empty LOCAL house wallet.command".
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const RUN = path.join(__dirname, 'run-local-ecash.cjs');
const MEMO = path.join(__dirname, '..', '.ecash-local', 'empty-house-wallet.json');
const teller = (command, body) => {
  const done = spawnSync(process.execPath, [RUN, 'teller', command], { input: body === undefined ? undefined : JSON.stringify(body), encoding: 'utf8' });
  try { return JSON.parse(String(done.stdout || '').trim().split('\n').pop()); } catch (_) { return null; }
};
const grains = n => `${Number(n).toLocaleString('en-US')} grains`;

console.log('\nEmpty the LOCAL test house wallet into one ecash note (real grains)\n');
let memo = null;
try { memo = JSON.parse(fs.readFileSync(MEMO, 'utf8')); } catch (_) { /* first time */ }
if (!memo) {
  const b = teller('balance');
  if (!b || !b.ok) { console.log('The house wallet could not be read. Nothing was done.\n'); process.exit(1); }
  const amount = b.balance - b.swap_fee_grains;
  if (amount < 1000) { console.log(`The house wallet holds ${grains(b.balance)}: nothing worth taking out.\n`); process.exit(0); }
  memo = { reference: `empty-${Date.now()}`, amount };
  fs.writeFileSync(MEMO, JSON.stringify(memo), { mode: 0o600 }); // written down before the mint is asked
  console.log(`The house wallet holds ${grains(b.balance)}. Making a note for ${grains(amount)} (the mint keeps ${grains(b.swap_fee_grains)})...`);
} else {
  console.log(`A note for ${grains(memo.amount)} was already made. Here it is again:`);
}
const sent = teller('send', memo);
if (!sent || !sent.ok || !sent.token) {
  console.log(`\nThe note could not be made${sent && sent.error ? `: ${sent.error}` : ''}. Nothing is lost: run this again in a minute.\n`);
  process.exit(1);
}
console.log('\nThis note is money. Copy the whole line below and paste it where it should go:\n');
console.log(sent.token);
console.log(`\n${grains(memo.amount)}. Running this again shows the same note. You can close this window once you have used it.\n`);
