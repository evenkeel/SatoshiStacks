#!/usr/bin/env node
'use strict';
// One-off: asks Nostr relays to delete the hand histories that the site's own
// key used to post automatically (that feature is gone). Run on the server:
//
//   cd /opt/satoshistacks-releases/<release> && node scripts/request-hand-note-deletion.cjs [event id ...]
//
// It reads the site's key from packages/backend/.env (never prints it), looks
// on each relay for hand-history notes written by that key, adds any event ids
// given on the command line, and publishes a NIP-09 deletion request (kind 5).
// Relays are free to ignore deletion requests; the script reports what each
// relay said and what it still returns afterwards. Pass --dry-run to only look.
const fs = require('fs');
const path = require('path');
const backend = path.join(__dirname, '..', 'packages', 'backend');
const req = name => require(require.resolve(name, { paths: [backend] }));
const { finalizeEvent, getPublicKey } = req('nostr-tools/pure');
const { decode } = req('nostr-tools/nip19');
const WebSocket = req('ws');
const config = { RELAYS: ['wss://relay.damus.io', 'wss://relay.nostr.band', 'wss://nos.lol', 'wss://relay.primal.net'] };

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const given = args.filter(a => /^[0-9a-f]{64}$/.test(a));
const env = fs.readFileSync(path.join(backend, '.env'), 'utf8');
const nsec = (env.match(/^NOSTR_SERVER_NSEC=(.+)$/m) || [])[1]?.trim();
if (!nsec) { console.error('No NOSTR_SERVER_NSEC in the .env file.'); process.exit(1); }
const secret = decode(nsec).data;
const pubkey = getPublicKey(secret);

function ask(url, send, { until, timeoutMs = 8000 }) {
  return new Promise(resolve => {
    const got = [];
    let ws, done = false;
    const finish = reason => { if (done) return; done = true; clearTimeout(timer); try { ws.close(); } catch (_) {} resolve({ url, got, reason }); };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    try {
      ws = new WebSocket(url);
      ws.on('open', () => ws.send(JSON.stringify(send)));
      ws.on('message', data => { let m; try { m = JSON.parse(data.toString()); } catch (_) { return; } got.push(m); if (until(m)) finish('answered'); });
      ws.on('error', error => finish(`error: ${error.message}`));
      ws.on('close', () => finish('closed'));
    } catch (error) { finish(`error: ${error.message}`); }
  });
}
// Hand-history notes by the site's key that a relay still serves.
async function find(url) {
  const sub = 'hands' + Math.random().toString(36).slice(2, 8);
  const filters = [{ authors: [pubkey], kinds: [1], '#t': ['hand-history'], limit: 1000 }];
  const reply = await ask(url, ['REQ', sub, ...filters], { until: m => m[0] === 'EOSE' || m[0] === 'CLOSED' });
  return { url, reason: reply.reason, ids: reply.got.filter(m => m[0] === 'EVENT' && m[2]?.pubkey === pubkey && m[2].kind === 1).map(m => m[2].id) };
}
// Does a relay still serve any of these exact notes?
async function still(url, ids) {
  const sub = 'check' + Math.random().toString(36).slice(2, 8);
  const reply = await ask(url, ['REQ', sub, { ids, authors: [pubkey] }], { until: m => m[0] === 'EOSE' || m[0] === 'CLOSED' });
  return { url, reason: reply.reason, ids: reply.got.filter(m => m[0] === 'EVENT').map(m => m[2].id) };
}

(async () => {
  console.log(`Site key: ${pubkey.slice(0, 12)}…`);
  const found = await Promise.all(config.RELAYS.map(find));
  for (const r of found) console.log(`  ${r.url}: ${r.ids.length} hand note(s) found (${r.reason})`);
  const ids = [...new Set([...given, ...found.flatMap(r => r.ids)])];
  console.log(`Notes to delete: ${ids.length}${given.length ? ` (${given.length} given on the command line)` : ''}`);
  for (const id of ids) console.log(`  ${id}`);
  if (!ids.length || dryRun) { console.log(dryRun ? 'Dry run: nothing was published.' : 'Nothing to delete.'); process.exit(0); }

  const batches = [];
  for (let i = 0; i < ids.length; i += 100) batches.push(ids.slice(i, i + 100));
  for (const batch of batches) {
    const event = finalizeEvent({ kind: 5, created_at: Math.floor(Date.now() / 1000),
      tags: [...batch.map(id => ['e', id]), ['k', '1']], content: 'Hand histories are no longer posted by the site.' }, secret);
    console.log(`Deletion request ${event.id} for ${batch.length} note(s):`);
    const replies = await Promise.all(config.RELAYS.map(url => ask(url, ['EVENT', event], { until: m => m[0] === 'OK' && m[1] === event.id })));
    for (const r of replies) {
      const ok = r.got.find(m => m[0] === 'OK' && m[1] === event.id);
      console.log(`  ${r.url}: ${ok ? (ok[2] ? 'accepted' : `refused (${ok[3] || 'no reason given'})`) : `no answer (${r.reason})`}`);
    }
  }
  await new Promise(resolve => setTimeout(resolve, 4000));
  console.log('Still served after the request:');
  for (const r of await Promise.all(config.RELAYS.map(url => still(url, ids)))) console.log(`  ${r.url}: ${r.ids.length} of ${ids.length} (${r.reason})`);
  process.exit(0);
})().catch(error => { console.error('Failed:', error.message); process.exit(1); });
