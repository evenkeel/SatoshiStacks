'use strict';
// Hands reach Nostr only when a player chooses to share one, signed by that
// player. The server posts nothing by itself.
process.env.SATOSHISTACKS_DB_PATH = ':memory:';
process.env.ADMIN_TOKEN = 'test-hand-share-only';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const { npubEncode, decode } = require('nostr-tools/nip19');
const db = require('./database');
const nostr = require('./services/nostr');
const PokerGame = require('./poker-game');
const { createHandShareRoutes, MAX_COMMENT } = require('./routes/hand-share');
const apiRoutes = require('./routes/api');

let server, origin, published = [], relays = 1, clock = Date.now();
before(async () => {
  const app = express(); app.use(express.json({ limit: '16kb' }));
  app.use('/api/my/hands', createHandShareRoutes({ publish: async event => { published.push(event); return relays; }, now: () => clock }));
  app.use('/api', apiRoutes);
  server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.on('error', reject); });
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => (server ? new Promise(resolve => server.close(resolve)) : undefined));

function player(name) {
  const key = generateSecretKey(), pubkey = getPublicKey(key), token = Buffer.from(generateSecretKey()).toString('hex');
  db.upsertNostrPlayer(pubkey, npubEncode(pubkey));
  db.setSessionToken(pubkey, token, Math.floor(Date.now() / 1000) + 3600);
  return { key, pubkey, token, name };
}
let handSeq = 0;
function hand(players) {
  const handId = `SS-test-${++handSeq}`;
  const history = ['SatoshiStacks Hand', '*** HOLE CARDS ***', `${players[0].name}: raises to 2000`, `${players[1].name}: folds`, '*** SUMMARY ***', 'Total pot 3000'].join('\n');
  const result = db.settleHand({
    hand_id: handId, table_id: 'station100', started_at: 1700000000, completed_at: 1700000060, small_blind: 50, big_blind: 100,
    button_seat: 0, pot_total: 3000, rake: 0, community_cards: [], hand_history: history, events: [],
    players: players.map((p, i) => ({ user_id: p.pubkey, username: p.name, seat_index: i, starting_stack: 10000, ending_stack: 10000, total_bet: 100,
      hole_cards: i === 0 ? ['As', 'Ad'] : ['7c', '2d'], final_hand: null, position: i ? 'BB' : 'SB', actions: [], won_amount: 0 })),
  }, players.map(p => ({ user_id: p.pubkey, username: p.name, hands_won: 0, net_result: 0, current_chips: 10000 })));
  assert.equal(result.success, true, result.error);
  return handId;
}
async function call(path, token, body) {
  const response = await fetch(origin + path, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { 'x-session-token': token } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, data: await response.json(), headers: response.headers };
}
const sharePath = handId => `/api/my/hands/${handId}/share`;
const sign = (owner, template, { comment, ...overrides } = {}) => finalizeEvent({ kind: 1, created_at: Math.floor(clock / 1000),
  tags: template.tags, content: comment ? `${comment}\n\n${template.content}` : template.content, ...overrides }, owner.key);

test('the server never posts a hand by itself', () => {
  assert.equal(nostr.publishHandHistory, undefined);
  assert.equal(db.updateHandNostrEventId, undefined);
  const game = new PokerGame('station100');
  assert.equal(game.onPublishHandHistory, undefined);
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('./poker-game'), 'utf8'), /onPublishHandHistory/);
  assert.doesNotMatch(require('node:fs').readFileSync(require.resolve('./socket-handlers'), 'utf8'), /publishHandHistory/);
  game.clearActionTimer();
});

test('a player can share a hand they played: their own cards, their own signature', async () => {
  const alice = player('Alice'), bob = player('Bob');
  const handId = hand([alice, bob]);
  const template = (await call(sharePath(handId), alice.token)).data;
  assert.equal(template.success, true);
  assert.match(template.content, /Dealt to Alice \[As Ad\]/);
  assert.doesNotMatch(template.content, /7c|2d/, 'another player\'s unseen cards are never in the note');
  assert.deepEqual(template.tags, [['t', 'poker'], ['t', 'hand-history'], ['t', 'satoshistacks'], ['subject', 'Poker hand at Station 100']]);
  assert.ok(!template.tags.some(tag => tag[0] === 'p'), 'nobody else is tagged');

  const before = published.length;
  const event = sign(alice, template);
  const result = await call(sharePath(handId), alice.token, { signedEvent: event });
  assert.equal(result.status, 200);
  assert.deepEqual([result.data.published, result.data.eventId], [1, event.id]);
  assert.equal(decode(result.data.note).data, event.id);
  assert.equal(published.length, before + 1);
  assert.equal(published.at(-1).pubkey, alice.pubkey, 'the note is the player\'s, not the site\'s');
  assert.equal(result.headers.get('cache-control'), 'no-store');

  // Bob's view of the same hand shows Bob's cards instead.
  const bobs = (await call(sharePath(handId), bob.token)).data;
  assert.match(bobs.content, /Dealt to Bob \[7c 2d\]/);
  assert.doesNotMatch(bobs.content, /As Ad/);
});

test('a short comment of the player\'s own may go in front', async () => {
  const alice = player('Alice'), bob = player('Bob');
  const handId = hand([alice, bob]);
  const template = (await call(sharePath(handId), alice.token)).data;
  assert.equal(template.maxComment, MAX_COMMENT);
  assert.equal((await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template, { comment: 'Aces held. Barely.' }) })).status, 200);
  assert.match(published.at(-1).content, /^Aces held\. Barely\.\n\nSatoshiStacks Hand|^Aces held\. Barely\.\n\nHand ID/);
  const long = await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template, { comment: 'x'.repeat(MAX_COMMENT + 1) }) });
  assert.equal(long.status, 400);
  assert.match(long.data.error, /280 characters/);
  assert.equal((await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template, { comment: '   ' }) })).status, 400);
});

test('nothing else gets through: wrong signer, changed text, extra tags, other kinds, stale signatures', async () => {
  const alice = player('Alice'), bob = player('Bob'), mallory = player('Mallory');
  const handId = hand([alice, bob]);
  const template = (await call(sharePath(handId), alice.token)).data;
  const before = published.length;
  const refused = async (signedEvent, token = alice.token) => {
    const result = await call(sharePath(handId), token, { signedEvent });
    assert.ok([400, 404].includes(result.status), `expected a refusal, got ${result.status}`);
    return result;
  };
  await refused(sign(bob, template));                                             // signed by someone else
  await refused(sign(alice, template, { content: 'Buy my coin https://spam.example' }));
  await refused(sign(alice, template, { content: template.content + '\n\nappended' }));
  await refused(sign(alice, template, { tags: [...template.tags, ['p', bob.pubkey]] })); // tagging another player
  await refused(sign(alice, template, { tags: [] }));
  await refused(sign(alice, template, { kind: 0 }));
  await refused(sign(alice, template, { created_at: Math.floor(clock / 1000) - 3600 }));
  await refused({ ...sign(alice, template), sig: '00'.repeat(64) });              // forged signature
  await refused(undefined);
  await refused('not an event');
  // Someone who was not in the hand cannot even get its text.
  assert.equal((await call(sharePath(handId), mallory.token)).status, 404);
  await refused(sign(mallory, template), mallory.token);
  // Signed out, an unknown hand, a malformed id.
  assert.equal((await call(sharePath(handId))).status, 401);
  assert.equal((await call(sharePath('SS-no-such-hand'), alice.token)).status, 404);
  assert.equal((await call('/api/my/hands/' + encodeURIComponent('../../etc') + '/share', alice.token)).status, 404);
  assert.equal(published.length, before, 'none of it reached a relay');
});

test('sharing is rate limited, and a note no relay took is reported honestly', async () => {
  const alice = player('Alice'), bob = player('Bob');
  const handId = hand([alice, bob]);
  const template = (await call(sharePath(handId), alice.token)).data;
  relays = 0;
  const failed = await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template) });
  assert.equal(failed.status, 502);
  assert.match(failed.data.error, /No Nostr relay accepted/);
  relays = 2;
  for (let i = 0; i < 4; i++) assert.equal((await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template, { comment: `take ${i}` }) })).status, 200);
  const limited = await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template, { comment: 'one more' }) });
  assert.equal(limited.status, 429);
  clock += 61000;
  assert.equal((await call(sharePath(handId), alice.token, { signedEvent: sign(alice, template, { comment: 'later' }) })).status, 200);
  relays = 1;
});

test('the list of a player\'s own hands still works beside the share route', async () => {
  const alice = player('Alice'), bob = player('Bob');
  const handId = hand([alice, bob]);
  const mine = await call('/api/my/hands', alice.token);
  assert.equal(mine.status, 200);
  assert.ok(mine.data.hands.some(h => h.handId === handId && h.personal));
});
