'use strict';

// Ecash at the cashier, end to end over a real socket: the page's events in,
// the page's events out. The mint and the helper are the FakeMint.
const FEDERATION = '927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5';
Object.assign(process.env, {
  SATOSHISTACKS_DB_PATH: ':memory:',
  SCRUPLE_ENABLED: 'true',
  REALMONEY_ENABLED: 'false',
  SCRUPLE_NETWORK: 'mainnet',
  SCRUPLE_ONCHAIN_ENABLED: 'false',
  SCRUPLE_ECASH_ENABLED: 'true',
  SCRUPLE_ECASH_MINT_URL: 'https://mint.invalid',
  SCRUPLE_ECASH_FEDERATION_ID: FEDERATION,
  SCRUPLE_ECASH_WALLET_DIR: '/nonexistent/ecash-wallet',
  SCRUPLE_ECASH_TELLER_PATH: '/nonexistent/scruple-ecash-teller',
  SCRUPLE_ECASH_NOTE_KEY: 'cd'.repeat(32),
  CORS_ORIGIN: 'http://localhost:3001',
  ADMIN_TOKEN: 'ecash-flow-test-only',
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Server } = require('socket.io');
const { io: connect } = require('socket.io-client');
const db = require('./database');
const config = require('./config');
const { setup } = require('./socket-handlers');
const { createScruplePayments } = require('./services/scruple-payments');
const { createScrupleEcashPayments } = require('./services/scruple-ecash-payments');
const { createNoChain } = require('./services/scruple-no-chain');
const { createFakeEcash } = require('./services/scruple-ecash-fake');
const nostr = require('./services/nostr');

function next(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.off(event, receive); reject(new Error(`Timed out waiting for ${event}`)); }, 3000);
    function receive(value) { clearTimeout(timer); resolve(value); }
    socket.once(event, receive);
  });
}
const request = (socket, event, payload, response) => { const pending = next(socket, response); socket.emit(event, payload); return pending; };

test('a player deposits a note, sees the balance, withdraws a note and sees it collected', async () => {
  nostr.scheduleLiveActivityUpdate = () => {};
  const server = http.createServer();
  const io = new Server(server);
  const mint = createFakeEcash({ federationId: FEDERATION, houseBalance: 50000 });
  let base = null, ecash = null, ecashOn = true, handlers = null;
  const chain = createNoChain({ network: 'mainnet' });
  handlers = setup(io, new Map(), new Map(), new Map(), new Map(), () => {}, new Map(), () => base, () => base, () => (ecashOn ? ecash : null));
  base = createScruplePayments({ node: chain.node, teller: chain.teller, db, config, getGame: () => null, alert: () => {},
    ecash: { walletGrains: () => ecash.walletGrains(), owns: id => ecash.owns(id) } });
  ecash = createScrupleEcashPayments({ ecash: mint.api, db, config, base, alert: () => {},
    onDeposit: row => handlers.accountDepositConfirmed(row), onRefund: row => handlers.refundToPlayer(row),
    onWithdrawalUpdate: (userId, status) => handlers.ecashUpdated(userId, status) });
  const alice = 'a'.repeat(64), bob = 'b'.repeat(64);
  for (const [id, token] of [[alice, 'alice-session'], [bob, 'bob-session']]) {
    db.upsertNostrPlayer(id, 'npub-test', 'Player', null);
    db.setSessionToken(id, token, Math.floor(Date.now() / 1000) + 3600);
  }
  const clients = [];
  try {
    await ecash.maintain();
    await base.maintain();
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const origin = `http://127.0.0.1:${server.address().port}`;
    const client = async () => { const s = connect(origin, { transports: ['websocket'], forceNew: true }); clients.push(s); await next(s, 'connect'); return s; };
    const a = await client(), b = await client();
    const mine = { tableId: 'silo1m', sessionToken: 'alice-session' };
    await request(a, 'observe-table', mine, 'observer-joined');
    await request(b, 'observe-table', { tableId: 'silo1m', sessionToken: 'bob-session' }, 'observer-joined');

    // The wallet view says this site is ecash only, and on-chain requests are refused.
    let state = await request(a, 'wallet-state-request', mine, 'wallet-state');
    assert.deepEqual([state.scruple.onchain, state.ecash.depositsEnabled, state.ecash.withdrawalsEnabled, state.ecash.notes.length], [false, true, true, 0]);
    assert.match((await request(a, 'account-deposit-request', mine, 'error')).message, /Deposit with ecash/);
    assert.match((await request(a, 'cashout-request', { ...mine, address: 'txsl1pwhatever', amount: 20000, requestId: 'onchain-request-1' }, 'error')).message, /Withdraw as ecash/);

    // Nobody deposits without signing in, and a malformed packet is refused outright.
    assert.match((await request(b, 'ecash-deposit-request', { tableId: 'silo1m', token: mint.playerNote(5000), requestId: 'request-anon-1' }, 'auth-error')).message, /Sign in/);
    assert.match((await request(b, 'ecash-deposit-request', null, 'error')).message, /Invalid request payload/);

    // Paste: the amount shows before anything is deposited.
    const note = mint.playerNote(60000);
    assert.deepEqual(await request(a, 'ecash-note-check', { ...mine, token: note, checkId: 'check-1' }, 'ecash-note-checked'), { checkId: 'check-1', ok: true, amountGrains: 59999, noteGrains: 60000, feeGrains: 1 });
    const bad = await request(a, 'ecash-note-check', { ...mine, token: 'scashAnope', checkId: 'check-2' }, 'ecash-note-checked');
    assert.deepEqual([bad.checkId, bad.ok], ['check-2', false]);
    assert.match(bad.message, /not a valid ecash note/);
    assert.equal(db.getAccountBalance(alice), 0, 'checking a note deposits nothing');

    // Deposit: credited less the mint's fee, and the page is told.
    const confirmed = next(a, 'account-deposit-confirmed');
    const deposited = await request(a, 'ecash-deposit-request', { ...mine, token: note, requestId: 'deposit-request-1' }, 'ecash-deposit-result');
    assert.deepEqual(deposited, { status: 'credited', requestId: 'deposit-request-1', amountGrains: 59999, noteGrains: 60000, feeGrains: 1 });
    assert.equal((await confirmed).amountSats, 59999);
    state = await request(a, 'wallet-state-request', mine, 'wallet-state');
    assert.equal(state.availableSats, 59999);

    // The same note again, by anyone, is refused on the ecash error event with its request id.
    const again = await request(b, 'ecash-deposit-request', { tableId: 'silo1m', sessionToken: 'bob-session', token: note, requestId: 'deposit-request-2' }, 'ecash-deposit-error');
    assert.deepEqual([again.requestId, db.getAccountBalance(bob)], ['deposit-request-2', 0]);
    assert.match(again.message, /already used/);

    // Withdraw: the note comes back to its owner only.
    const withdrawn = await request(a, 'ecash-cashout-request', { ...mine, amount: 25000, requestId: 'cashout-request-1' }, 'ecash-cashout-result');
    assert.deepEqual([withdrawn.kind, withdrawn.status, withdrawn.amountGrains, withdrawn.requestId], ['ecash', 'ready', 25000, 'cashout-request-1']);
    assert.deepEqual([withdrawn.noteGrains, withdrawn.makeFeeGrains], [25000, 0]);
    assert.equal(mint.noteOf(withdrawn.note).amount, 25000, 'exactly the amount: the house pays for making it, and the mint keeps its fee when the wallet imports it');
    assert.equal(db.getAccountBalance(alice), 34999);
    const repeat = await request(a, 'ecash-cashout-request', { ...mine, amount: 25000, requestId: 'cashout-request-1' }, 'ecash-cashout-result');
    assert.equal(repeat.note, withdrawn.note, 'a repeated request returns the same note');
    assert.equal(db.getAccountBalance(alice), 34999);
    const tooMuch = await request(a, 'ecash-cashout-request', { ...mine, amount: 999999, requestId: 'cashout-request-2' }, 'ecash-cashout-error');
    assert.match(tooMuch.message, /exceeds available/);

    // It stays in the account panel (for its owner) until the wallet collects it.
    state = await request(a, 'wallet-state-request', mine, 'wallet-state');
    assert.deepEqual([state.ecash.notes.length, state.ecash.notes[0].status, state.ecash.notes[0].note], [1, 'ready', withdrawn.note]);
    assert.deepEqual(state.payments, [], 'an ecash note is not listed as an on-chain withdrawal');
    assert.equal(state.pendingWithdrawalSats, 25000);
    const others = await request(b, 'wallet-state-request', { tableId: 'silo1m', sessionToken: 'bob-session' }, 'wallet-state');
    assert.deepEqual(others.ecash.notes, []);

    // The player's wallet imports it: the page hears "collected", without the note.
    mint.collect(withdrawn.note);
    const update = next(a, 'ecash-update');
    await ecash.maintain();
    assert.deepEqual([(await update).status, (await update).note], ['collected', null]);
    state = await request(a, 'wallet-state-request', mine, 'wallet-state');
    assert.deepEqual([state.ecash.notes[0].status, state.ecash.notes[0].note, state.pendingWithdrawalSats, state.availableSats], ['collected', null, 0, 34999]);
    assert.equal((await base.maintain()).ok, true);

    // One payment at a time: a withdrawal asked for while the house wallet is busy
    // hears its place in line, then that its turn has come, then gets its note.
    const places = [];
    a.on('ecash-queue', place => places.push(place));
    const readBalance = mint.api.balance;
    let release = null;
    mint.api.balance = async () => { await new Promise(resolve => { release = resolve; }); return readBalance.call(mint.api); };
    const busy = ecash.maintain(); // holds the house wallet until released
    const result = next(a, 'ecash-cashout-result');
    const told = next(a, 'ecash-queue');
    a.emit('ecash-cashout-request', { ...mine, amount: 5000, requestId: 'cashout-request-line' });
    assert.deepEqual(await told, { requestId: 'cashout-request-line', ahead: 1 });
    mint.api.balance = readBalance;
    release();
    await busy;
    const queued = await result;
    assert.equal(queued.status, 'ready');
    assert.deepEqual(places, [{ requestId: 'cashout-request-line', ahead: 1 }, { requestId: 'cashout-request-line', ahead: 0 }]);
    // Taken back: the account is as it was, less the mint's two fees for the round trip.
    const undone = await request(a, 'ecash-cashout-cancel', { ...mine, requestId: 'cashout-request-line' }, 'ecash-cancel-result');
    assert.equal(undone.status, 'cancelled');
    assert.equal(undone.cancelFeeGrains, 2);
    assert.equal(places.length, 2, 'nothing waits in an empty line');
    a.off('ecash-queue');

    // With the switch off the events answer that ecash is not available, and the wallet view has no ecash block.
    ecashOn = false;
    assert.match((await request(a, 'ecash-cashout-request', { ...mine, amount: 5000, requestId: 'cashout-request-3' }, 'ecash-cashout-error')).message, /not available on this site/);
    assert.match((await request(a, 'ecash-deposit-request', { ...mine, token: mint.playerNote(5000), requestId: 'deposit-request-3' }, 'ecash-deposit-error')).message, /not available on this site/);
    state = await request(a, 'wallet-state-request', mine, 'wallet-state');
    assert.equal('ecash' in state, false);
    assert.equal(state.scruple.onchain, false, 'there is no on-chain rail to fall back on');
    assert.equal(db.getAccountBalance(alice), 34997);
  } finally {
    for (const s of clients) s.close();
    await new Promise(resolve => io.close(resolve));
  }
});
