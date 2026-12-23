'use strict';
// Nothing on the page is loaded from another server: a compromised CDN could
// otherwise read a session token or a typed private key and withdraw with it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const here = (...parts) => path.join(__dirname, ...parts);

test('every script and stylesheet on the page comes from this site', () => {
  for (const page of ['index.html', 'under-construction.html']) {
    const html = fs.readFileSync(here('..', page), 'utf8');
    const sources = [...html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)="([^"]+)"/g)].map(m => m[1]);
    assert.ok(sources.length > 0 || page !== 'index.html');
    for (const source of sources) assert.match(source, /^\/(?!\/)/, `${page}: ${source}`);
  }
  const loader = fs.readFileSync(here('nip46-loader.js'), 'utf8');
  assert.doesNotMatch(loader, /https?:\/\//);
  assert.match(loader, /from '\/js\/vendor\/nostr-tools\.js\?v=/);
  const server = fs.readFileSync(here('..', '..', 'backend', 'server.js'), 'utf8');
  assert.match(server, /scriptSrc: \["'self'"\],/);
  assert.doesNotMatch(server, /cdnjs|esm\.sh|googleapis|gstatic/);
});

test('the bundled libraries are the ones the page expects', async () => {
  const qr = fs.readFileSync(here('vendor', 'qrcode.min.js'));
  const sri = 'sha512-' + crypto.createHash('sha512').update(qr).digest('base64');
  assert.match(fs.readFileSync(here('vendor', 'README.md'), 'utf8'), new RegExp(sri.replace(/[+/=]/g, '\\$&')), 'qrcode.min.js is the published cdnjs file');
  const nostr = await import(here('vendor', 'nostr-tools.js'));
  for (const name of ['generateSecretKey', 'getPublicKey', 'finalizeEvent', 'decode', 'nsecEncode', 'npubEncode', 'BunkerSigner', 'createNostrConnectURI', 'parseBunkerInput', 'SimplePool']) {
    assert.equal(typeof nostr[name], 'function', name);
  }
  // The bundle and the server's own nostr-tools agree on a key.
  const { getPublicKey } = require('nostr-tools/pure');
  const secret = nostr.generateSecretKey();
  assert.equal(nostr.getPublicKey(secret), getPublicKey(secret));
});
