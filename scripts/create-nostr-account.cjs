#!/usr/bin/env node
'use strict';
// Creates a brand-new Nostr account and its signed profile, without ever
// showing the secret key on screen or in a log.
//
//   node scripts/create-nostr-account.cjs --name Hootie --nip05 hootie@satoshistacks.com \
//        --secret-file /path/outside/the/repo/KEY.txt --profile-file /path/profile-event.json
//
// The secret key (nsec) is written ONLY to --secret-file (mode 600, never
// overwritten). The owner opens that file, saves the key in a password
// manager, and deletes the file. What this prints, and what goes in
// --profile-file, is public: the account's npub and its signed profile, ready
// to be sent to relays once the NIP-05 name resolves.
const fs = require('fs');
const path = require('path');
const backend = path.join(__dirname, '..', 'packages', 'backend');
const req = name => require(require.resolve(name, { paths: [backend] }));
const { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } = req('nostr-tools/pure');
const { nsecEncode, npubEncode } = req('nostr-tools/nip19');

const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const name = opt('name'), nip05 = opt('nip05'), secretFile = opt('secret-file'), profileFile = opt('profile-file');
if (!name || !nip05 || !secretFile || !profileFile) { console.error('usage: --name NAME --nip05 name@domain --secret-file FILE --profile-file FILE [--about TEXT] [--website URL]'); process.exit(1); }
if (!/^[a-z0-9._-]+@[a-z0-9.-]+$/.test(nip05)) { console.error('The NIP-05 name must be lowercase, like hootie@example.com.'); process.exit(1); }
const repo = path.join(__dirname, '..') + path.sep;
if (path.resolve(secretFile).startsWith(repo)) { console.error('Keep the secret file outside the repository.'); process.exit(1); }

const secret = generateSecretKey(); // nostr-tools' CSPRNG-backed generator
const pubkey = getPublicKey(secret);
const profile = { name, display_name: name, about: opt('about') || '', website: opt('website') || '', nip05 };
const event = finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify(profile) }, secret);
if (!verifyEvent(event)) throw new Error('profile signature did not verify');

fs.writeFileSync(secretFile, [
  `Nostr account: ${name} (${nip05})`,
  '',
  'SECRET KEY. Whoever has this can post as this account. It cannot be changed or recovered.',
  'Save it in your password manager, then delete this file.',
  '',
  nsecEncode(secret),
  '',
  `Public key (safe to share): ${npubEncode(pubkey)}`,
  '',
].join('\n'), { mode: 0o600, flag: 'wx' });
secret.fill(0);
fs.writeFileSync(profileFile, JSON.stringify(event, null, 2) + '\n');
console.log(JSON.stringify({ name, nip05, npub: npubEncode(pubkey), pubkey, profileEventId: event.id, secretFile: path.resolve(secretFile) }, null, 2));
