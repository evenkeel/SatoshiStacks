'use strict';
// Buying a name@satoshistacks.com identifier where accounts hold Scruple:
// 1,000,000 grains from the account balance (which is paid in as ecash), with
// a receipt the books count as the site's revenue.
Object.assign(process.env, {
  SATOSHISTACKS_DB_PATH: ':memory:',
  SCRUPLE_ENABLED: 'true', REALMONEY_ENABLED: 'false', SCRUPLE_NETWORK: 'devnet',
  SCRUPLE_COOKIE_FILE: '/nonexistent/.cookie', SCRUPLE_WALLET_PATH: '/nonexistent/wallet.json', SCRUPLE_TELLER_PATH: '/nonexistent/scruple-teller',
  SCRUPLE_HOT_WALLET_CAP_GRAINS: '10000000', SCRUPLE_MAX_WITHDRAWAL_GRAINS: '10000000',
  CORS_ORIGIN: 'http://localhost:3001', ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'test-admin-token',
});
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const { npubEncode } = require('nostr-tools/nip19');
const db = require('./database');
const { createProfileRoutes } = require('./routes/profile');

const PRICE = 1000000;
let server, origin;
before(async () => {
  const app = express(); app.use(express.json());
  app.use('/profile', createProfileRoutes({ publish: async () => 1, canPurchase: () => true }));
  server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => server ? new Promise(resolve => server.close(resolve)) : undefined);

function player(grains) {
  const key = generateSecretKey(), pubkey = getPublicKey(key), token = Buffer.from(generateSecretKey()).toString('hex');
  db.upsertNostrPlayer(pubkey, npubEncode(pubkey)); db.setSessionToken(pubkey, token, Math.floor(Date.now() / 1000) + 3600);
  if (grains) db.creditAccount(pubkey, db.ACCOUNT, 'deposit', grains);
  return { key, pubkey, token };
}
const sign = (owner, profile, created_at = Math.floor(Date.now() / 1000)) => finalizeEvent({ kind: 0, created_at, tags: [], content: JSON.stringify(profile) }, owner.key);
async function request(token, body) {
  const response = await fetch(origin + '/profile', { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'x-session-token': token }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: await response.json() };
}
const buy = (owner, name, amountSats = PRICE) => request(owner.token, { signedEvent: sign(owner, { name: 'Grain Player', nip05: `${name}@satoshistacks.com` }), previousEventId: null, claimName: name, purchase: { confirmed: true, amountSats } });

test('the editor is told the price in grains and that it is on offer', async () => {
  const owner = player(250000);
  const { data } = await request(owner.token);
  assert.equal(data.priceSats, PRICE);
  assert.equal(data.currency, 'grains');
  assert.equal(data.purchasesOffered, true);
  assert.equal(data.availableSats, 250000);
});

test('an identifier costs 1,000,000 grains from the account balance, once, with a receipt the books count', async () => {
  const owner = player(1500000);
  const result = await buy(owner, 'grainy');
  assert.equal(result.status, 200);
  assert.equal(result.data.chargedSats, PRICE);
  assert.equal(result.data.availableSats, 500000);
  assert.match(result.data.message, /Purchased grainy@satoshistacks\.com for 1,000,000 gr\. Account balance: 500,000 gr\./);
  assert.equal(db.getAccountBalance(owner.pubkey), 500000);
  assert.equal(db.db.prepare('SELECT amount_sats FROM xsl_identifier_purchases WHERE pubkey=?').get(owner.pubkey).amount_sats, PRICE);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM identifier_purchases').get().n, 0, 'the sats receipts are a different ledger');
  assert.equal(db.getAccountHistory(owner.pubkey).filter(row => row.kind === 'identifier_purchase' && row.amount_sats === PRICE).length, 1);
  // The grains left the player's balance and became revenue: nothing is owed that no deposit explains.
  assert.equal(db.sumIdentifierRevenue(), PRICE);
  assert.deepEqual(db.accountHistoryMismatches(), []);
  // Saving the profile again never charges a second time.
  const again = await request(owner.token, { signedEvent: sign(owner, { name: 'Grain Player 2', nip05: 'grainy@satoshistacks.com' }, result.data.event.created_at + 1), previousEventId: result.data.event.id, claimName: 'grainy' });
  assert.equal(again.data.chargedSats, 0);
  assert.equal(db.getAccountBalance(owner.pubkey), 500000);
});

test('too small a balance, or the old 10,000 price, buys nothing', async () => {
  const short = player(999999);
  const refused = await buy(short, 'shorty');
  assert.equal(refused.status, 402);
  assert.match(refused.data.error, /Add ecash to your account first\. A username costs 1,000,000 gr\./);
  const cheap = player(2000000);
  assert.equal((await buy(cheap, 'cheapo', 10000)).status, 402);
  for (const who of [short, cheap]) assert.equal(db.getNip05Claim(who.pubkey), null);
  assert.equal(db.getAccountBalance(short.pubkey), 999999);
  assert.equal(db.getAccountBalance(cheap.pubkey), 2000000);
  assert.equal(db.sumIdentifierRevenue(), PRICE, 'only the one sale above');
});
