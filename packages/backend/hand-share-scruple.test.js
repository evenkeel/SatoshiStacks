'use strict';
// Sharing a hand played at the real Scruple table. The hand is dealt and
// settled by the real engine at Silo 1M (blinds 5,000/10,000, rake on), then
// shared through the same route the live site uses.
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
const { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } = require('nostr-tools/pure');
const { npubEncode } = require('nostr-tools/nip19');
const db = require('./database');
const config = require('./config');
const PokerGame = require('./poker-game');
const { createHandShareRoutes } = require('./routes/hand-share');
const apiRoutes = require('./routes/api');
console.log = () => {};

let server, origin, published = [], game;
before(async () => {
  const app = express(); app.use(express.json({ limit: '16kb' }));
  app.use('/api/my/hands', createHandShareRoutes({ publish: async event => { published.push(event); return 3; } }));
  app.use('/api', apiRoutes);
  server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  if (game) { game.clearActionTimer(); game.clearRunoutTimeouts(); clearTimeout(game.handStartTimeout); for (const t of game.sitOutKickTimers.values()) clearTimeout(t); }
  return server ? new Promise(resolve => server.close(resolve)) : undefined;
});
function player(name) {
  const key = generateSecretKey(), pubkey = getPublicKey(key), token = Buffer.from(generateSecretKey()).toString('hex');
  db.upsertNostrPlayer(pubkey, npubEncode(pubkey));
  db.setSessionToken(pubkey, token, Math.floor(Date.now() / 1000) + 3600);
  return { key, pubkey, token, name };
}
async function call(path, token, body) {
  const response = await fetch(origin + path, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-session-token': token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: await response.json() };
}

test('a hand played at Silo 1M can be shared by a player who was in it', async () => {
  assert.equal(config.isRealMoney('silo1m'), true);
  const alice = player('Alice'), bob = player('Bob'), watcher = player('Watcher');
  const table = config.TABLE_CONFIGS.silo1m, rake = config.tableRake('silo1m');
  game = new PokerGame('silo1m', { smallBlind: table.smallBlind, bigBlind: table.bigBlind, minBuyin: table.minBuyin, maxBuyin: table.maxBuyin,
    realMoney: true, rakeBps: rake.bps, rakeCap: rake.cap });
  game.startActionTimer = () => {}; game.deductTimeBank = () => {};
  game.addPlayer(alice.pubkey, 'Alice', { initialStack: table.maxBuyin, preferredSeat: 0 });
  game.addPlayer(bob.pubkey, 'Bob', { initialStack: table.maxBuyin, preferredSeat: 1 });
  clearTimeout(game.handStartTimeout); game.handStartTimeout = null;
  // The real engine deals, both check it down, and the hand is settled to the database.
  game.startNewHand();
  let guard = 0;
  while (game.handInProgress && game.currentPlayerIndex >= 0 && guard++ < 50) {
    const p = game.players[game.currentPlayerIndex];
    if (!game.processAction(p.userId, 'check').valid) assert.ok(game.processAction(p.userId, 'call').valid);
  }
  assert.equal(game.handInProgress, false);
  const handId = game.getHandId();
  assert.equal(db.getHand(handId).table_id, 'silo1m');
  assert.equal(game.handRake, 500); // 2.5% of the 20,000 pot

  const path = `/api/my/hands/${handId}/share`;
  const template = (await call(path, alice.token)).data;
  assert.equal(template.success, true);
  assert.deepEqual(template.tags, [['t', 'poker'], ['t', 'hand-history'], ['t', 'scruplestacks'], ['subject', 'Poker hand at Silo 1M']]);
  const aliceCards = game.players[0].holeCards, bobCards = game.players[1].holeCards;
  assert.ok(template.content.includes(`Dealt to Alice [${aliceCards.join(' ')}]`), 'the sharer\'s own hole cards are in the note');
  assert.match(template.content, /\(5000\/10000\)/);
  assert.match(template.content, /Total pot 20000 \| Rake 500/);
  assert.ok(template.content.includes(handId));
  assert.ok(!template.content.includes(`Dealt to Bob`), 'the other player is not shown as dealt');
  // Bob's cards appear only if they were shown at showdown, never as "Dealt to".
  if (game.players[1].mucked) assert.ok(!template.content.includes(bobCards.join(' ')));

  const event = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: template.tags, content: `gg\n\n${template.content}` }, alice.key);
  const result = await call(path, alice.token, { signedEvent: event });
  assert.equal(result.status, 200);
  assert.deepEqual([result.data.published, result.data.eventId], [3, event.id]);
  assert.equal(published.length, 1);
  assert.equal(published[0].pubkey, alice.pubkey);
  assert.equal(verifyEvent(published[0]), true);

  // Bob can share his own view; someone who only watched cannot.
  const bobs = (await call(path, bob.token)).data;
  assert.ok(bobs.content.includes(`Dealt to Bob [${bobCards.join(' ')}]`));
  assert.equal((await call(path, watcher.token)).status, 404);
  // Sharing moved no money and recorded nothing against the hand.
  assert.equal(db.sumRake(), 500);
  assert.equal(db.getHand(handId).nostr_event_id, null);
});
