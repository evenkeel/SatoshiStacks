#!/usr/bin/env node
'use strict';
/**
 * Puts an ecash note into the local site's HOUSE wallet as float: house money
 * that is not credited to any player. Asks for the note, so it never has to be
 * typed into a command. Double-click "Stock house wallet.command" to run it.
 */
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const RUN = path.join(__dirname, 'run-local-ecash.cjs');
const teller = (command, body) => {
  const done = spawnSync(process.execPath, [RUN, 'teller', command], { input: body === undefined ? undefined : JSON.stringify(body), encoding: 'utf8' });
  try { return JSON.parse(String(done.stdout || '').trim().split('\n').pop()); } catch (_) { return null; }
};
const grains = n => `${Number(n).toLocaleString('en-US')} grains`;

const ask = readline.createInterface({ input: process.stdin, output: process.stdout });
console.log('\nStock the Satoshi Stacks house wallet (local site, real grains)\n');
console.log('In the Scruple app, send ecash to get a note that starts with scashA.');
ask.question('Paste the note here and press Return:\n\n> ', (answer) => {
  ask.close();
  const token = answer.replace(/\s+/g, '');
  if (!token.startsWith('scashA')) { console.log('\nThat does not look like an ecash note (it should start with scashA). Nothing was done.\n'); return; }
  console.log('\nTaking the note to the mint. This takes a few seconds...');
  const reply = teller('receive', { token });
  if (!reply) { console.log('\nNo answer from the helper. Nothing is known to have been taken; try again in a minute with the same note.\n'); return; }
  if (!reply.ok) {
    const why = { BAD_TOKEN: 'that is not a valid ecash note', WRONG_FEDERATION: 'that note is from a different mint', ALREADY_SPENT: 'that note has already been used',
      LOCKED_NOTE: 'that note is locked to a key', MINT_UNAVAILABLE: 'the mint could not be reached; try the same note again in a minute' }[reply.code] || reply.error || reply.code;
    console.log(`\nNot added: ${why}.\n`);
    return;
  }
  const balance = teller('balance');
  console.log(reply.reused ? '\nThis note was already added earlier. Nothing new was taken.' : `\nAdded ${grains(reply.received)} to the house wallet (the mint kept ${grains(reply.fee)} as its fee).`);
  if (balance && balance.ok) console.log(`The house wallet now holds ${grains(balance.balance)}.`);
  console.log('\nDone. You can close this window.\n');
});
