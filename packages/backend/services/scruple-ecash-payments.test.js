'use strict';

// The grains ledger is chosen when the database loads, so the switches are set
// before anything is required. Each test file runs in its own process.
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
  SCRUPLE_ECASH_NOTE_KEY: 'ab'.repeat(32),
  CORS_ORIGIN: 'http://localhost:3001',
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || 'test-admin-token',
});

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const db = require('../database');
const baseConfig = require('../config');
const { createScruplePayments } = require('./scruple-payments');
const { createScrupleEcashPayments } = require('./scruple-ecash-payments');
const { createNoChain } = require('./scruple-no-chain');
const { createFakeEcash } = require('./scruple-ecash-fake');
const { accountState } = require('./account-state');

let requestCounter = 0;
const rid = () => `request-${String(++requestCounter).padStart(6, '0')}`;

beforeEach(() => {
  db.db.exec(`DELETE FROM xsl_ecash_deposits; DELETE FROM xsl_ecash_withdrawals; DELETE FROM xsl_house_ecash_withdrawals;
    DELETE FROM xsl_withdrawal_txs; DELETE FROM xsl_deposit_addresses; DELETE FROM xsl_payment_events;
    DELETE FROM xsl_instant_credits; DELETE FROM xsl_rake; DELETE FROM xsl_state;
    DELETE FROM xsl_ledger_entries; DELETE FROM xsl_wallet_credits; DELETE FROM xsl_account_transfers;`);
});

// The site with ecash as its only rail: no chain. `float` is
// what the operator stocked the house ecash wallet with.
function setup({ float = 100000, overrides = {}, ecashOverrides = {} } = {}) {
  const config = { ...baseConfig, ...overrides, SCRUPLE: { ...baseConfig.SCRUPLE }, SCRUPLE_ECASH: { ...baseConfig.SCRUPLE_ECASH, ...ecashOverrides } };
  const mint = createFakeEcash({ federationId: FEDERATION, houseBalance: float });
  const alerts = [], deposits = [], refunds = [], updates = [];
  let clock = Date.now();
  let ecash = null;
  const chain = createNoChain({ network: 'mainnet' });
  const base = createScruplePayments({
    node: chain.node, teller: chain.teller, db, config, getGame: () => null,
    alert: m => alerts.push(m), now: () => clock,
    ecash: { walletGrains: () => ecash.walletGrains(), owns: id => ecash.owns(id) },
  });
  ecash = createScrupleEcashPayments({
    ecash: mint.api, db, config, base,
    onDeposit: row => deposits.push(row), onRefund: row => refunds.push(row),
    onWithdrawalUpdate: (userId, status) => updates.push({ userId, ...status }),
    alert: m => alerts.push(m), now: () => clock,
  });
  // One full pass the way the server runs it: ecash first, then the books.
  const pass = async () => { await ecash.maintain(); return base.maintain(); };
  return { config, mint, base, ecash, alerts, deposits, refunds, updates, pass, tick: ms => { clock += ms; } };
}
const balance = userId => db.getAccountBalance(userId);
const depositRow = key => db.db.prepare('SELECT * FROM xsl_ecash_deposits WHERE note_key=?').get(key);
const noteRow = requestId => db.db.prepare('SELECT * FROM xsl_ecash_withdrawals WHERE request_id=?').get(requestId);
const ledgerOf = requestId => db.getLedgerByHash(requestId, 'withdrawal');
// Put `amount` in a player's account. The player pays the mint's fee on a
// deposit, so the note is that much larger than what it credits.
const MINT_FEE = 1;
async function fund(ctx, userId, amount) {
  await ctx.ecash.requestDeposit({ userId, token: ctx.mint.playerNote(amount + MINT_FEE), requestId: rid() });
}

// ---------------------------------------------------------------- deposits

test('an ecash deposit credits what the mint passed on, at once; the player pays the mint fee', async () => {
  const ctx = setup();
  await ctx.pass();
  const token = ctx.mint.playerNote(50000);
  assert.deepEqual(await ctx.ecash.previewDeposit({ token }), { amountGrains: 49999, noteGrains: 50000, feeGrains: 1 }, 'said before anything is done');
  const result = await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  assert.deepEqual([result.status, result.amountGrains, result.noteGrains, result.feeGrains], ['credited', 49999, 50000, 1]);
  assert.equal(balance('alice'), 49999, 'the note, less the mint fee');
  assert.equal(ctx.mint.house, 100000 + 49999, 'exactly what the house received');
  const row = depositRow(ctx.mint.noteOf(token).key);
  assert.deepEqual([row.state, row.amount, row.received, row.fee, row.credited], ['DONE', 50000, 49999, 1, 49999]);
  assert.equal(ctx.deposits.length, 1);
  assert.equal(ctx.deposits[0].amount_sats, 49999);
  assert.equal(db.getAccountHistory('alice')[0].kind, 'deposit');
  const status = await ctx.pass();
  assert.equal(status.ok, true);
  const books = ctx.base.booksReport();
  assert.deepEqual([books.received, books.owed, books.differenceSats, books.unbackedAccountSats], [49999, 49999, 0, 0]);
  assert.equal(status.surplusGrains, 100000, 'a deposit costs the house nothing');
  assert.equal(ctx.ecash.report().swapFeesPaidGrains, 0);
});

test('the note itself is never stored for a deposit', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(20000);
  await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  const everything = JSON.stringify([db.db.prepare('SELECT * FROM xsl_ecash_deposits').all(), db.db.prepare('SELECT * FROM xsl_ledger_entries').all()]);
  assert.equal(everything.includes(token), false);
  assert.equal(everything.includes(token.slice(6, 30)), false);
});

test('the same note cannot be deposited twice, by anyone', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(30000);
  await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() }), /already deposited to your account/);
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'bob', token, requestId: rid() }), /already used/);
  assert.equal(balance('alice'), 29999);
  assert.equal(balance('bob'), 0);
  assert.equal(ctx.mint.calls.filter(c => c === 'receive').length, 1, 'the mint was asked once');
});

test('repeating a deposit request returns the same answer and credits once', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(30000);
  const requestId = rid();
  const first = await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId });
  const second = await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId });
  assert.deepEqual(second, first);
  assert.equal(balance('alice'), 29999);
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'bob', token, requestId }), /Invalid deposit request/);
  const other = ctx.mint.playerNote(1000);
  const pendingId = rid();
  ctx.mint.down = true;
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token: other, requestId: pendingId }));
  ctx.mint.down = false;
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token: ctx.mint.playerNote(2000), requestId: pendingId }), /different note/);
});

test('a note that was already spent is refused and nothing is credited', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(30000);
  ctx.mint.collect(token); // someone already imported it elsewhere
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() }), /This note was already used\./);
  assert.equal(balance('alice'), 0);
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'FAILED');
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM xsl_ledger_entries').get().n, 0);
  assert.equal(ctx.mint.house, 100000);
});

test('a lost reply from the mint: the deposit is finished on the next pass and credited once', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(40000);
  ctx.mint.loseNextReply = true; // the swap happens; the answer never arrives
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() }), /nothing has been credited yet/);
  assert.equal(balance('alice'), 0, 'not credited on a guess');
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'PENDING');
  assert.equal(ctx.mint.house, 100000 + 39999, 'the mint did take the note');
  await ctx.pass();
  assert.equal(balance('alice'), 39999);
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'DONE');
  await ctx.pass();
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() }), /already deposited/);
  assert.equal(balance('alice'), 39999, 'credited exactly once');
  assert.equal(ctx.mint.house, 100000 + 39999);
});

test('a lost reply from the mint: pasting the same note again also finishes it, once', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(40000);
  const requestId = rid();
  ctx.mint.loseNextReply = true;
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId }));
  const again = await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  assert.equal(again.status, 'credited');
  assert.equal(balance('alice'), 39999);
  await ctx.pass();
  assert.equal(balance('alice'), 39999);
  assert.equal(ctx.mint.house, 100000 + 39999);
  assert.equal((await ctx.pass()).ok, true);
});

test('mint down: nothing is taken and nothing credited; the note can be deposited afterwards', async () => {
  const ctx = setup();
  await ctx.pass();
  const token = ctx.mint.playerNote(40000);
  ctx.mint.down = true;
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() }), /could not be reached/);
  assert.equal(balance('alice'), 0);
  assert.equal(ctx.mint.noteOf(token).spent, false, 'the player still has the note');
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'PENDING');
  await ctx.pass(); // still down: stays pending, and the cashier keeps its last known balance
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'PENDING');
  ctx.mint.down = false;
  await ctx.pass(); // the helper never saw the note: nothing was taken
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'FAILED');
  assert.equal(balance('alice'), 0);
  const result = await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  assert.equal(result.status, 'credited');
  assert.equal(balance('alice'), 39999);
});

test('a helper that dies before the swap leaves the deposit retryable', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(40000);
  ctx.mint.crashBeforeNextSwap = true;
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() }));
  assert.equal(balance('alice'), 0);
  await ctx.pass();
  assert.equal(depositRow(ctx.mint.noteOf(token).key).state, 'FAILED');
  await ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  assert.equal(balance('alice'), 39999);
});

test('notes that are malformed, from another mint, locked or too small are refused before the mint is asked', async () => {
  const ctx = setup();
  const attempt = token => ctx.ecash.requestDeposit({ userId: 'alice', token, requestId: rid() });
  await assert.rejects(attempt('hello'), /should be one line starting with "scashA"/);
  await assert.rejects(attempt(''), /Paste an ecash note/);
  await assert.rejects(attempt('scashAnotarealnote'), /not a valid ecash note/);
  await assert.rejects(attempt(`scashA${'x'.repeat(9000)}`), /scashA/);
  await assert.rejects(attempt(ctx.mint.playerNote(5000, { foreign: true })), /different mint/);
  await assert.rejects(attempt(ctx.mint.playerNote(5000, { locked: true })), /locked to a key/);
  await assert.rejects(attempt(ctx.mint.playerNote(999)), /smallest ecash deposit is 1000 grains/);
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token: ctx.mint.playerNote(5000), requestId: 'x' }), /Invalid deposit request/);
  await assert.rejects(ctx.ecash.requestDeposit({ userId: '', token: ctx.mint.playerNote(5000), requestId: rid() }), /Sign in/);
  assert.equal(balance('alice'), 0);
  assert.equal(ctx.mint.calls.includes('receive'), false);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM xsl_ecash_deposits').get().n, 0);
});

test('a note with surrounding spaces or a line break pastes fine', async () => {
  const ctx = setup();
  const token = ctx.mint.playerNote(5000);
  await ctx.ecash.requestDeposit({ userId: 'alice', token: `  ${token}\n`, requestId: rid() });
  assert.equal(balance('alice'), 4999);
});

// -------------------------------------------------------------- withdrawals

test('an ecash withdrawal reserves the amount and hands back a note for exactly that amount; the house pays for making it', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const houseBefore = ctx.mint.house;
  const requestId = rid();
  const reserved = [];
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId, onReserved: s => reserved.push(s) });
  assert.deepEqual([result.kind, result.status, result.amountGrains, result.collectFeeGrains, result.noteGrains, result.makeFeeGrains], ['ecash', 'ready', 30000, 0, 30000, 0]);
  assert.equal(ctx.mint.noteOf(result.note).amount, 30000, 'the note holds exactly what left the account');
  assert.equal(ctx.mint.noteOf(result.note).amount - ctx.mint.fee, 29999, 'the mint keeps its fee from the wallet that imports it: the player\'s only cost');
  assert.equal(ctx.ecash.limits().coversCollectFee, false, 'and the page is told so');
  assert.equal(balance('alice'), 50000, 'only the amount left the account');
  assert.equal(ctx.mint.house, houseBefore - 30001, 'the house paid the mint for making the note');
  assert.equal(noteRow(requestId).collect_fee, 0, 'written down before the mint was asked');
  assert.deepEqual([reserved.length, reserved[0].status, reserved[0].note], [1, 'preparing', null]);
  assert.equal(ledgerOf(requestId).status, 'in_flight');
  assert.equal(noteRow(requestId).state, 'UNCLAIMED');
  assert.equal(ctx.mint.sends.values().next().value.token, null, 'the helper dropped its copy once ours was stored');
  // Uncollected: still owed, and still held, so the books and the wallet agree.
  const status = await ctx.pass();
  assert.equal(status.ok, true);
  assert.equal(status.owedGrains, 80000);
  assert.equal(ctx.ecash.walletGrains(), ctx.mint.house + 30000);
});

test('the stored note is encrypted, and only its owner is shown it', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  const stored = JSON.stringify(db.db.prepare('SELECT * FROM xsl_ecash_withdrawals').all()) + JSON.stringify(db.db.prepare('SELECT * FROM xsl_ledger_entries').all());
  assert.equal(stored.includes(result.note), false);
  assert.match(noteRow(requestId).note_enc, /^v1:/);
  assert.equal(ctx.ecash.playerNotes('alice')[0].note, result.note);
  assert.deepEqual(ctx.ecash.playerNotes('bob'), []);
  assert.equal(ctx.updates.every(u => u.note === null), true, 'broadcast updates never carry the note');
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'bob', amount: 30000, requestId }), /already submitted/);
  assert.equal(JSON.stringify(ctx.alerts).includes(result.note), false);
});

test('repeating a withdrawal request returns the same note and never makes a second one', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const first = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  const second = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  assert.equal(second.note, first.note);
  assert.equal(balance('alice'), 50000);
  assert.equal(ctx.mint.calls.filter(c => c === 'send').length, 1);
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30001, requestId }), /already submitted/);
});

test('once the player imports the note it is marked collected and our copy is deleted', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  await ctx.pass();
  assert.equal(noteRow(requestId).state, 'UNCLAIMED', 'not collected yet');
  ctx.mint.collect(note);
  const status = await ctx.pass();
  const row = noteRow(requestId);
  assert.deepEqual([row.state, row.note_enc], ['COLLECTED', null]);
  assert.equal(ledgerOf(requestId).status, 'succeeded');
  assert.equal(status.ok, true);
  assert.equal(status.owedGrains, 50000);
  const books = ctx.base.booksReport();
  assert.deepEqual([books.received, books.paidOut, books.owed, books.differenceSats], [80000, 30000, 50000, 0]);
  const listed = ctx.ecash.playerNotes('alice');
  assert.deepEqual([listed[0].status, listed[0].note], ['collected', null]);
  assert.equal(ctx.updates.at(-1).status, 'collected');
  assert.equal(ctx.ecash.report().swapFeesPaidGrains, 1, 'making the note is the one swap the house pays for');
});

test('mint down on a withdrawal: the amount stays reserved, is never refunded, and goes out later', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  const requestId = rid();
  ctx.mint.down = true;
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  assert.deepEqual([result.status, result.note], ['preparing', null]);
  assert.equal(balance('alice'), 50000);
  assert.equal(ledgerOf(requestId).status, 'reserved');
  await ctx.pass();
  assert.equal(balance('alice'), 50000, 'an unknown outcome is not a failure');
  assert.equal(ctx.refunds.length, 0);
  ctx.mint.down = false;
  await ctx.pass();
  assert.equal(noteRow(requestId).state, 'UNCLAIMED');
  const again = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  assert.equal(ctx.mint.noteOf(again.note).amount, 30000);
  assert.equal(ctx.mint.calls.filter(c => c === 'send').length >= 2, true);
  assert.equal([...ctx.mint.sends.values()].length, 1, 'one note was made');
});

test('a lost reply on a withdrawal: the retry gets the same note and the house pays once', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const houseBefore = ctx.mint.house;
  const requestId = rid();
  ctx.mint.loseNextReply = true; // the note is made; the answer never arrives
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  assert.equal(result.status, 'preparing');
  assert.equal(ctx.mint.house, houseBefore - 30001);
  await ctx.pass();
  const listed = ctx.ecash.playerNotes('alice')[0];
  assert.equal(listed.status, 'ready');
  assert.equal(ctx.mint.noteOf(listed.note).amount, 30000);
  assert.equal(ctx.mint.house, houseBefore - 30001, 'paid once');
  assert.equal(ctx.mint.sends.size, 1);
  assert.equal((await ctx.pass()).ok, true);
});

test('a note lost after the swap is held for the operator and never refunded automatically', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  ctx.mint.loseNextNote = true;
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  await ctx.pass();
  assert.equal(noteRow(requestId).state, 'REVIEW');
  assert.equal(ledgerOf(requestId).status, 'reserved', 'still owed to the player');
  assert.equal(balance('alice'), 50000);
  assert.equal(ctx.refunds.length, 0);
  assert.equal(ctx.alerts.some(a => /note was lost/.test(a) && /Operator review/.test(a)), true);
  const sends = ctx.mint.calls.filter(c => c === 'send').length;
  await ctx.pass();
  assert.equal(ctx.mint.calls.filter(c => c === 'send').length, sends, 'not retried on its own');
  assert.equal(ctx.ecash.report().review.count, 1);
});

test('a withdrawal refused before anything is sent is refunded in full', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  ctx.mint.refuseNextSend = true; // the helper refuses outright: nothing was sent
  const requestId = rid();
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 2000, requestId });
  assert.equal(result.status, 'failed');
  assert.equal(balance('alice'), 80000);
  assert.equal(ledgerOf(requestId).status, 'refunded');
  assert.equal(ctx.refunds.length, 1);
  assert.equal(db.getAccountHistory('alice')[0].kind, 'withdrawal_refunded');
});

test('a withdrawal waits when the house ecash wallet is short, and goes out once it is stocked', async () => {
  const ctx = setup({ float: 0 });
  // No float: a deposit leaves the house holding exactly what it owes. Here it holds a little less.
  await fund(ctx, 'alice', 50000);
  ctx.mint.house -= 2;
  await ctx.ecash.maintain(); // the site reads its ecash wallet: 49,998, and a note costs one more grain to make
  // Asked for more than the house ecash wallet can pay: refused at the door, nothing reserved.
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 50000, requestId: rid() }), /can pay up to 49997 grains as ecash right now/);
  assert.equal(balance('alice'), 50000);
  assert.equal(ctx.ecash.limits().payableGrains, 49997);
  // The wallet turns out to hold less than the site last read (it was stocked
  // down behind its back): the request is accepted, and then waits.
  ctx.mint.house -= 20000;
  const requestId = rid();
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 49997, requestId });
  assert.equal(result.status, 'waiting');
  assert.equal(ctx.alerts.some(a => /does not hold enough/.test(a)), true);
  ctx.mint.house += 20000;
  await ctx.ecash.maintain();
  assert.equal(noteRow(requestId).state, 'UNCLAIMED');
});

test('a withdrawal that is waiting for ecash can be cancelled: the amount returns, once, and no note is ever made', async () => {
  const ctx = setup({ float: 0 });
  await fund(ctx, 'alice', 50000);
  await ctx.ecash.maintain();
  ctx.mint.house -= 20000;
  const requestId = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 49997, requestId });
  assert.equal(balance('alice'), 3);
  assert.deepEqual([ctx.ecash.playerNotes('alice')[0].status, ctx.ecash.playerNotes('alice')[0].note], ['waiting', null]);
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'bob', requestId }), /not found/, 'only its owner');
  const cancelled = await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(balance('alice'), 50000, 'the full amount is back');
  assert.equal(ledgerOf(requestId).status, 'refunded');
  assert.deepEqual([noteRow(requestId).state, noteRow(requestId).last_error, noteRow(requestId).note_enc], ['FAILED', 'cancelled', null]);
  assert.equal((await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId })).status, 'cancelled', 'asking again changes nothing');
  assert.equal(balance('alice'), 50000);
  // Stocking the wallet afterwards makes no note for it.
  ctx.mint.house += 100000;
  await ctx.pass();
  assert.equal(ctx.mint.sends.size, 0);
  assert.equal(noteRow(requestId).state, 'FAILED');
  assert.equal(ctx.base.booksReport().differenceSats, 0);
  assert.equal(ctx.refunds.length, 0, 'a cancel is not announced as a failed payment');
});

test('the operator can release a waiting withdrawal for its player, and nothing else', async () => {
  const ctx = setup({ float: 0 });
  await fund(ctx, 'alice', 50000);
  await ctx.ecash.maintain();
  ctx.mint.house -= 20000;
  const requestId = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 49997, requestId });
  const released = await ctx.ecash.cancelWaitingWithdrawal(noteRow(requestId).ledger_id);
  assert.equal(released.status, 'cancelled');
  assert.equal(balance('alice'), 50000, 'back in her own account');
  await assert.rejects(ctx.ecash.cancelWaitingWithdrawal(noteRow(requestId).ledger_id), /Only a withdrawal that is waiting/);
  await assert.rejects(ctx.ecash.cancelWaitingWithdrawal(999999), /not found/);
  // A finished note is not the operator's to take back.
  ctx.mint.house += 20000;
  await ctx.ecash.maintain();
  const ready = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 10000, requestId: ready });
  await assert.rejects(ctx.ecash.cancelWaitingWithdrawal(noteRow(ready).ledger_id), /Only a withdrawal that is waiting/);
  assert.equal(balance('alice'), 40000);
});

test('a withdrawal whose outcome is not known cannot be cancelled as if nothing was sent', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  ctx.mint.loseNextReply = true; // the note was made; the answer never arrived
  assert.equal((await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId })).status, 'preparing');
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId }), /cannot be cancelled right now/);
  assert.equal(balance('alice'), 50000, 'nothing is refunded while a note may exist');
  assert.equal(ctx.ecash.playerNotes('alice')[0].status, 'preparing', 'not offered as cancellable');
  await ctx.pass();
  assert.equal(noteRow(requestId).state, 'UNCLAIMED');
});

test('withdrawal limits and balance are enforced before anything is reserved', async () => {
  const ctx = setup({ ecashOverrides: { maxWithdrawalGrains: 60000 } });
  await fund(ctx, 'alice', 80000);
  const attempt = (amount, requestId = rid()) => ctx.ecash.requestWithdrawal({ userId: 'alice', amount, requestId });
  await assert.rejects(attempt(999), /smallest ecash withdrawal is 1000 grains/);
  await assert.rejects(attempt(60001), /largest ecash withdrawal is 60000 grains/);
  await assert.rejects(attempt(1.5), /whole number/);
  await assert.rejects(attempt(-5), /whole number/);
  await assert.rejects(attempt(50000, 'bad id'), /Invalid withdrawal request/);
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'bob', amount: 5000, requestId: rid() }), /exceeds available/);
  assert.equal(balance('alice'), 80000);
  assert.equal(ctx.mint.calls.includes('send'), false);
  await attempt(60000);
  await assert.rejects(attempt(20001), /exceeds available/);
});

test('depositing a note we handed out works, and that withdrawal then counts as collected', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  assert.equal(ctx.mint.noteOf(note).amount, 30000);
  assert.equal((await ctx.ecash.previewDeposit({ token: note })).amountGrains, 29999, 'shown as what it will credit');
  const houseBefore = ctx.mint.house;
  const deposited = await ctx.ecash.requestDeposit({ userId: 'bob', token: note, requestId: rid() });
  assert.equal(deposited.amountGrains, 29999);
  assert.equal(balance('bob'), 29999, 'the note less the mint fee for taking it in, which bob pays');
  assert.equal(ctx.mint.house, houseBefore + 29999);
  const status = await ctx.pass();
  assert.equal(noteRow(requestId).state, 'COLLECTED');
  assert.equal(status.ok, true);
  assert.equal(status.owedGrains, 79999);
  assert.equal(ctx.base.booksReport().differenceSats, 0);
  assert.equal(ctx.ecash.report().swapFeesPaidGrains, 1, 'three swaps; the house paid for one, making the note');
});

test('a withdrawal from when the house added the collecting fee keeps it: same note on a retry, and only the amount is credited if it comes back', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  const requestId = rid();
  ctx.mint.down = true;
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  assert.deepEqual([noteRow(requestId).state, noteRow(requestId).collect_fee], ['RESERVED', 0], 'a new withdrawal gets no extra, written down before the send');
  // A row left by the earlier release, which made the note one swap fee bigger.
  db.db.prepare('UPDATE xsl_ecash_withdrawals SET collect_fee=1 WHERE request_id=?').run(requestId);
  ctx.mint.down = false;
  await ctx.pass();
  const listed = ctx.ecash.playerNotes('alice')[0];
  assert.deepEqual([listed.status, listed.collectFeeGrains], ['ready', 1]);
  assert.equal(ctx.mint.noteOf(listed.note).amount, 30001);
  assert.equal((await ctx.ecash.previewDeposit({ token: listed.note })).amountGrains, 30000, 'shown as what it will credit');
  const houseBefore = ctx.mint.house;
  await ctx.ecash.requestDeposit({ userId: 'bob', token: listed.note, requestId: rid() });
  assert.equal(balance('bob'), 30000, 'the extra inside the note goes back to the house, not to bob');
  assert.equal(ctx.mint.house, houseBefore + 30000);
  assert.equal((await ctx.pass()).ok, true);
  assert.equal(ctx.base.booksReport().differenceSats, 0);
});

// ------------------------------------------------------- books and switches

test('the house ecash balance backs what players are owed; a shortfall trips the breaker', async () => {
  const ctx = setup({ float: 1000 });
  await fund(ctx, 'alice', 50000);
  let status = await ctx.pass();
  assert.deepEqual([status.ok, status.walletGrains, status.owedGrains, status.ecashGrains], [true, 51000, 50000, 51000]);
  ctx.mint.house -= 2000; // grains leave the house wallet that no withdrawal explains
  status = await ctx.pass();
  assert.equal(status.ok, false);
  assert.equal(ctx.base.breakerState().tripped, false, 'one look is not enough');
  await ctx.pass();
  assert.equal(ctx.base.breakerState().tripped, true);
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token: ctx.mint.playerNote(5000), requestId: rid() }), /temporarily paused/);
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 5000, requestId: rid() }), /temporarily paused/);
});

test('without a float a deposit leaves the house exactly covered; paying it all out needs the grain a note costs to make', async () => {
  const ctx = setup({ float: 0 });
  await fund(ctx, 'alice', 50000);
  const status = await ctx.pass();
  assert.deepEqual([status.ok, status.surplusGrains], [true, 0], 'a deposit costs the house nothing');
  assert.equal(ctx.ecash.limits().payableGrains, 49999, 'the house pays the mint to make a note, and has no float to pay it from');
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 50000, requestId: rid() }), /can pay up to 49999 grains/);
});

test('the books are not judged until the house ecash wallet has been read', async () => {
  const ctx = setup();
  ctx.mint.down = true;
  await assert.rejects(ctx.ecash.maintain(), /cannot be read/);
  await assert.rejects(ctx.base.maintain(), /has not been read yet/);
  assert.equal(ctx.base.breakerState().tripped, false);
  ctx.mint.down = false;
  assert.equal((await ctx.pass()).ok, true);
});

test('the on-chain withdrawal loop leaves ecash withdrawals alone', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  ctx.mint.down = true;
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId: rid() });
  ctx.alerts.length = 0;
  await ctx.base.maintain();
  assert.equal(ctx.alerts.some(a => /no payment details|operator review/i.test(a)), false);
});

test('with the ecash switch off nothing is accepted', async () => {
  const ctx = setup({ overrides: { SCRUPLE_ECASH_ENABLED: false } });
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token: ctx.mint.playerNote(5000), requestId: rid() }), /temporarily paused/);
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 5000, requestId: rid() }), /temporarily paused/);
  assert.equal(ctx.mint.calls.length, 0);
});

test('a migrating mint pauses new deposits and withdrawals', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  ctx.mint.status = 'MIGRATING';
  await ctx.ecash.maintain();
  assert.equal(ctx.ecash.limits().depositsEnabled, false);
  await assert.rejects(ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 5000, requestId: rid() }), /temporarily paused/);
  assert.equal(ctx.alerts.some(a => /MIGRATING/.test(a)), true);
});

test('start-up refuses a mint on another network, another federation, a migrating one or an unsafe quorum', async () => {
  const ctx = setup();
  assert.equal((await ctx.ecash.verifyMint()).federationId, FEDERATION);
  ctx.mint.network = 'testnet';
  await assert.rejects(ctx.ecash.verifyMint(), /the mint is on testnet, this instance on mainnet/);
  ctx.mint.network = 'mainnet';
  ctx.mint.federationId = 'c'.repeat(64);
  await assert.rejects(ctx.ecash.verifyMint(), /expected 92799512/);
  ctx.mint.federationId = FEDERATION;
  ctx.mint.status = 'MIGRATING';
  await assert.rejects(ctx.ecash.verifyMint(), /status is MIGRATING/);
  ctx.mint.status = 'ACTIVE';
  const info = ctx.mint.api.info;
  ctx.mint.api.info = async () => ({ ...(await info()), threshold: 2, guardiansTotal: 4 });
  await assert.rejects(ctx.ecash.verifyMint(), /quorum \(2 of 4\) is not safe/);
  ctx.mint.api.info = info;
  ctx.mint.down = true;
  await assert.rejects(ctx.ecash.verifyMint());
});

test('the wallet view shows the ecash limits and the player\'s uncollected notes', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId: rid() });
  await ctx.pass();
  const state = accountState({ db, config: ctx.config, games: new Map(), payments: ctx.base, accountPayments: ctx.base, ecashPayments: ctx.ecash, userId: 'alice', tableId: 'silo1m' });
  assert.equal(state.availableSats, 50000);
  assert.equal(state.scruple.onchain, false);
  assert.deepEqual([state.ecash.depositsEnabled, state.ecash.withdrawalsEnabled, state.ecash.minDepositGrains], [true, true, 1000]);
  assert.deepEqual([state.ecash.notes.length, state.ecash.notes[0].note, state.ecash.notes[0].status], [1, note, 'ready']);
  const other = accountState({ db, config: ctx.config, games: new Map(), payments: ctx.base, accountPayments: ctx.base, ecashPayments: ctx.ecash, userId: 'bob', tableId: 'silo1m' });
  assert.deepEqual(other.ecash.notes, []);
});

test('the operator report adds up', async () => {
  const ctx = setup({ float: 1000 });
  await fund(ctx, 'alice', 80000);
  await fund(ctx, 'bob', 20000);
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId: rid() });
  await ctx.ecash.requestWithdrawal({ userId: 'bob', amount: 10000, requestId: rid() });
  ctx.mint.collect(note);
  await ctx.pass();
  const r = ctx.ecash.report();
  assert.deepEqual([r.deposits.count, r.deposits.grains, r.withdrawals.count, r.withdrawals.grains], [2, 100000, 2, 40000]);
  assert.deepEqual([r.uncollected.count, r.uncollected.grains], [1, 10000]);
  assert.equal(r.swapFeesPaidGrains, 2, 'the house paid for making two notes; the deposits cost it nothing');
  assert.equal(r.houseGrains, 1000 + 100000 - 40000 - 2);
  assert.equal(r.walletGrains, r.houseGrains + 10000);
  assert.equal(r.mintStatus, 'ACTIVE');
});

// ------------------------------------------------------- cancelling a withdrawal

test('an uncollected withdrawal can be cancelled: the note stops working and the amount returns, less the mint\'s two fees', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  const houseBefore = ctx.mint.house;
  const result = await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  assert.deepEqual([result.status, result.amountGrains, result.note], ['cancelled', 30000, null]);
  // The player pays what the round trip cost at the mint: 1 to make the note, 1 to take it back.
  assert.deepEqual([result.cancelFeeGrains, result.refundedGrains], [2, 29998]);
  assert.equal(balance('alice'), 79998, 'the amount is back, less the mint\'s fees');
  assert.equal(noteRow(requestId).cancel_fee_charged, 2);
  assert.equal(ledgerOf(requestId).status, 'refunded');
  assert.deepEqual([noteRow(requestId).state, noteRow(requestId).last_error, noteRow(requestId).note_enc], ['FAILED', 'cancelled', null]);
  assert.equal(ctx.mint.house, houseBefore + 29999, 'the house took the note back (30,000), less the mint fee');
  assert.equal(ctx.refunds.length, 0, 'a cancel is not announced as a failed payment');
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'bob', token: note, requestId: rid() }), /cancelled/, 'the cancelled note is worthless');
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'alice', token: note, requestId: rid() }), /cancelled/, 'to its owner as well');
  await assert.rejects(ctx.ecash.previewDeposit({ token: note }), /cancelled/);
  assert.equal(balance('alice'), 79998);
  assert.equal(balance('bob'), 0);
  const status = await ctx.pass();
  assert.equal(status.ok, true);
  assert.equal(status.owedGrains, 79998);
  assert.equal(ctx.base.booksReport().differenceSats, 0, 'the fees she paid are revenue, so the books still balance');
  assert.deepEqual(db.accountHistoryMismatches(), []);
  assert.equal(noteRow(requestId).state, 'FAILED', 'a cancelled note is never counted as collected');
  const r = ctx.ecash.report();
  assert.deepEqual([r.cancelledWithdrawals.count, r.cancelledWithdrawals.grains, r.withdrawals.count, r.uncollected.count], [1, 30000, 0, 0]);
  assert.equal(r.swapFeesPaidGrains, 0, 'the deposit, making the note, and taking it back: all three paid by the player');
  assert.equal(ctx.ecash.playerNotes('alice').length, 0);
  assert.deepEqual([ctx.updates.at(-1).userId, ctx.updates.at(-1).status], ['alice', 'cancelled'], 'her screen is told it was cancelled');
});

test('cancelling twice, or cancelling someone else\'s withdrawal, credits nothing extra', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'bob', requestId }), /not found/);
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId: rid() }), /not found/);
  assert.equal(noteRow(requestId).cancel_requested_at, null);
  await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  const again = await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  assert.equal(again.status, 'cancelled');
  assert.equal(balance('alice'), 79998, 'the fees are charged once');
  assert.equal(ctx.refunds.length, 0, 'a cancel is not announced as a failed payment');
});

test('a note a wallet has already collected cannot be cancelled', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  ctx.mint.collect(note); // the wallet got there first; the site has not noticed yet
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId }), /already been collected/);
  assert.equal(balance('alice'), 50000, 'nothing is refunded');
  assert.equal(noteRow(requestId).cancel_requested_at, null);
  await ctx.pass();
  assert.equal(noteRow(requestId).state, 'COLLECTED');
  assert.equal(ledgerOf(requestId).status, 'succeeded');
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId }), /already been collected/);
  assert.equal(balance('alice'), 50000);
  assert.equal(ctx.refunds.length, 0);
});

test('a lost reply while cancelling: never marked collected, refunded once by the next pass', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  const houseBefore = ctx.mint.house;
  ctx.mint.loseNextReply = true; // the mint took the note back; the answer never arrives
  const result = await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  assert.deepEqual([result.status, result.note], ['cancelling', null]);
  assert.equal(balance('alice'), 50000, 'not refunded until the swap is known to have happened');
  assert.deepEqual([ctx.ecash.playerNotes('alice')[0].status, ctx.ecash.playerNotes('alice')[0].note], ['cancelling', null], 'the note is hidden while it is being cancelled');
  await ctx.pass(); // the note shows as spent at the mint, but it was the house that spent it
  assert.deepEqual([noteRow(requestId).state, noteRow(requestId).last_error], ['FAILED', 'cancelled']);
  assert.equal(ledgerOf(requestId).status, 'refunded');
  assert.equal(balance('alice'), 79998);
  assert.equal(ctx.mint.house, houseBefore + 29999, 'taken back once, less the mint fee');
  await ctx.pass();
  assert.equal(balance('alice'), 79998);
  assert.equal(ctx.refunds.length, 0, 'a cancel is not announced as a failed payment');
  assert.equal(ctx.base.booksReport().differenceSats, 0);
});

test('mint down while cancelling: the withdrawal stays as it was until the mint answers', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  ctx.mint.down = true;
  const result = await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  assert.equal(result.status, 'cancelling');
  assert.equal(balance('alice'), 50000);
  ctx.mint.down = false;
  await ctx.pass();
  assert.equal(balance('alice'), 79998);
  assert.equal(noteRow(requestId).last_error, 'cancelled');
});

test('withdrawing and cancelling over and over costs the player, never the house', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  const spare = () => ctx.mint.house - balance('alice');
  const before = spare();
  for (let i = 0; i < 20; i++) {
    const requestId = rid();
    await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
    await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId });
  }
  assert.equal(balance('alice'), 80000 - 40, 'two grains a round, paid by the player');
  assert.equal(spare(), before, 'the house is exactly where it started');
  const status = await ctx.pass();
  assert.equal(status.ok, true);
  assert.equal(ctx.base.booksReport().differenceSats, 0);
});

test('the wallet view carries the mint\'s swap fee once the house wallet has been read', async () => {
  const ctx = setup();
  await ctx.pass();
  assert.equal(ctx.ecash.limits().swapFeeGrains, 1);
});

test('a note deposited back into the site cannot then be cancelled for a second credit', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  await ctx.ecash.requestDeposit({ userId: 'bob', token: note, requestId: rid() });
  assert.equal(balance('bob'), 29999);
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId }), /already been collected/);
  assert.equal(balance('alice'), 50000, 'the withdrawal was paid to bob; alice is not refunded as well');
  assert.equal(noteRow(requestId).cancel_requested_at, null);
  const status = await ctx.pass();
  assert.equal(noteRow(requestId).state, 'COLLECTED');
  assert.deepEqual([status.ok, status.owedGrains], [true, 79999]);
  assert.equal(ctx.refunds.length, 0);
});

test('a deposit that was waiting when its note was cancelled credits nothing', async () => {
  const ctx = setup();
  await fund(ctx, 'alice', 80000);
  const requestId = rid();
  const { note } = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId });
  // Bob's deposit of the note is recorded while the mint is down, then fails for now.
  ctx.mint.down = true;
  await assert.rejects(ctx.ecash.requestDeposit({ userId: 'bob', token: note, requestId: rid() }), /could not be reached/);
  ctx.mint.down = false;
  // While that deposit is pending, the note counts as handed over: no cancel.
  await assert.rejects(ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId }), /already been collected/);
  await ctx.pass();
  assert.equal(balance('alice') + balance('bob'), 50000 + (balance('bob') ? 30000 : 0), 'the 30,000 is credited at most once');
  assert.equal(ctx.base.booksReport().differenceSats, 0);
});

// ---------------------------------------------------------------- the line

test('payments run one at a time, and each waiting player is told their place as the line moves', async () => {
  const ctx = setup();
  const players = ['a1'.repeat(32), 'b2'.repeat(32), 'c3'.repeat(32)];
  for (const p of players) await fund(ctx, p, 20000);
  const told = players.map(() => []);
  const results = await Promise.all(players.map((userId, i) =>
    ctx.ecash.requestWithdrawal({ userId, amount: 5000, requestId: rid(), onQueue: ahead => told[i].push(ahead) })));
  assert.deepEqual(results.map(r => r.status), ['ready', 'ready', 'ready']);
  assert.deepEqual(told, [[], [1, 0], [2, 1, 0]], 'the first is never kept waiting; the others count down to their turn');
  assert.deepEqual(players.map(balance), [15000, 15000, 15000]);
});

test('a place-in-line report that throws never affects the payment', async () => {
  const ctx = setup();
  const [first, second] = ['d4'.repeat(32), 'e5'.repeat(32)];
  await fund(ctx, first, 20000); await fund(ctx, second, 20000);
  const [a, b] = await Promise.all([
    ctx.ecash.requestWithdrawal({ userId: first, amount: 5000, requestId: rid() }),
    ctx.ecash.requestWithdrawal({ userId: second, amount: 5000, requestId: rid(), onQueue: () => { throw new Error('socket gone'); } }),
  ]);
  assert.deepEqual([a.status, b.status, balance(first), balance(second)], ['ready', 'ready', 15000, 15000]);
  assert.equal(ctx.refunds.length, 0);
});

// ------------------------------------------------------- the owner's spare

const houseRowOf = requestId => db.db.prepare('SELECT * FROM xsl_house_ecash_withdrawals WHERE request_id=?').get(requestId);
// A site with a 100,000 float where alice holds 80,000, checked once.
async function ownerSetup(options) {
  const ctx = setup(options);
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  return ctx;
}

test('the owner can take out the spare, less the fee reserve, as a note worth the full amount', async () => {
  const ctx = await ownerSetup();
  // Spare is the 100,000 float (alice's deposit cost the house nothing); 10,000 stays for fees; an owner note costs two fees.
  assert.deepEqual(ctx.ecash.houseAvailable(), { availableGrains: 89998, spareGrains: 100000, reserveGrains: 10000, reason: null });
  const houseBefore = ctx.mint.house;
  const taken = await ctx.ecash.requestHouseWithdrawal({ amount: 50000, requestId: 'owner-request-0001' });
  assert.deepEqual([taken.status, taken.amountGrains, taken.collectFeeGrains], ['ready', 50000, 1]);
  assert.equal(ctx.mint.noteOf(taken.note).amount, 50001, 'the note also covers the mint fee for importing it');
  assert.equal(ctx.mint.house, houseBefore - 50002);
  assert.equal(balance('alice'), 80000, 'no player balance is touched');
  assert.equal(ctx.ecash.houseAvailable().availableGrains, 39996, 'counted at once, before any new check');
  ctx.tick(1000);
  const status = await ctx.pass();
  assert.deepEqual([status.ok, status.owedGrains, status.surplusGrains], [true, 80000, 49998]);
  assert.equal(ctx.base.booksReport().differenceSats, 0, 'the books are about players and do not move');
  const report = ctx.ecash.report();
  assert.deepEqual([report.house.taken.count, report.house.taken.grains, report.house.availableGrains], [1, 50000, 39996]);
  assert.deepEqual([report.house.withdrawals[0].status, report.house.withdrawals[0].note], ['ready', null], 'the list never carries the note');
  assert.equal(report.swapFeesPaidGrains, 2, 'making the owner\'s note, and the fee inside it');
  assert.equal(JSON.stringify(ctx.alerts).includes('scashA'), false);
});

test('the owner can never take more than the spare: what players are owed stays covered', async () => {
  const ctx = await ownerSetup();
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 89999, requestId: 'owner-request-0002' }), /Only 89998 grains can be taken out/);
  assert.equal(houseRowOf('owner-request-0002'), undefined, 'nothing was recorded');
  assert.equal(ctx.mint.calls.includes('send'), false, 'the mint was never asked');
  // Exactly what is available goes through, and the site is still covered afterwards.
  await ctx.ecash.requestHouseWithdrawal({ amount: 89998, requestId: 'owner-request-0003' });
  const status = await ctx.pass();
  assert.deepEqual([status.ok, status.owedGrains, status.surplusGrains], [true, 80000, 10000]);
  assert.equal(ctx.ecash.houseAvailable().availableGrains, 0);
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 1000, requestId: 'owner-request-0004' }), /Only 0 grains/);
});

test('with no spare there is nothing to take, however much the wallet holds', async () => {
  const ctx = setup({ float: 5 });
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  assert.equal(ctx.ecash.houseAvailable().availableGrains, 0);
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 1000, requestId: 'owner-request-0005' }), /Only 0 grains/);
});

test('two owner withdrawals in a row: the second sees what the first took, before any new check', async () => {
  const ctx = await ownerSetup();
  await ctx.ecash.requestHouseWithdrawal({ amount: 50000, requestId: 'owner-request-0006' });
  assert.equal(ctx.ecash.houseAvailable().availableGrains, 39996);
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 50000, requestId: 'owner-request-0007' }), /Only 39996 grains/);
  await ctx.ecash.requestHouseWithdrawal({ amount: 39996, requestId: 'owner-request-0008' });
  assert.equal((await ctx.pass()).surplusGrains, 10000);
});

test('repeating an owner request returns the same note and never makes a second one', async () => {
  const ctx = await ownerSetup();
  const first = await ctx.ecash.requestHouseWithdrawal({ amount: 20000, requestId: 'owner-request-0009' });
  const again = await ctx.ecash.requestHouseWithdrawal({ amount: 20000, requestId: 'owner-request-0009' });
  assert.equal(again.note, first.note);
  assert.equal(ctx.mint.calls.filter(c => c === 'send').length, 1);
  assert.equal(ctx.ecash.houseNote('owner-request-0009').note, first.note, 'it can be shown again');
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 30000, requestId: 'owner-request-0009' }), /different amount/);
  assert.throws(() => ctx.ecash.houseNote('owner-request-none'), /not found/);
});

test('mint down on an owner withdrawal: it waits, counts against the spare, and goes out later', async () => {
  const ctx = await ownerSetup();
  ctx.mint.down = true;
  const waiting = await ctx.ecash.requestHouseWithdrawal({ amount: 50000, requestId: 'owner-request-0010' });
  assert.deepEqual([waiting.status, waiting.note], ['preparing', null]);
  assert.equal(houseRowOf('owner-request-0010').collect_fee, 1, 'the note\'s size is fixed before the mint is asked');
  assert.equal(ctx.ecash.houseAvailable().availableGrains, 39996, 'already spoken for');
  ctx.mint.down = false;
  await ctx.pass();
  assert.equal(houseRowOf('owner-request-0010').state, 'UNCLAIMED');
  assert.equal(ctx.mint.noteOf(ctx.ecash.houseNote('owner-request-0010').note).amount, 50001);
  assert.equal((await ctx.pass()).surplusGrains, 49998);
});

test('a lost reply on an owner withdrawal: the house pays once and the note is found', async () => {
  const ctx = await ownerSetup();
  const houseBefore = ctx.mint.house;
  ctx.mint.loseNextReply = true;
  assert.equal((await ctx.ecash.requestHouseWithdrawal({ amount: 50000, requestId: 'owner-request-0011' })).status, 'preparing');
  await ctx.pass();
  assert.equal(ctx.ecash.houseNote('owner-request-0011').status, 'ready');
  assert.equal(ctx.mint.house, houseBefore - 50002, 'paid once');
  assert.equal((await ctx.pass()).ok, true);
});

test('once the owner\'s wallet imports the note it is marked collected and our copy is deleted', async () => {
  const ctx = await ownerSetup();
  const { note } = await ctx.ecash.requestHouseWithdrawal({ amount: 20000, requestId: 'owner-request-0012' });
  ctx.mint.collect(note);
  await ctx.pass();
  const row = houseRowOf('owner-request-0012');
  assert.deepEqual([row.state, row.note_enc], ['COLLECTED', null]);
  assert.deepEqual([ctx.ecash.houseNote('owner-request-0012').status, ctx.ecash.houseNote('owner-request-0012').note], ['collected', null]);
});

test('nothing can be taken while payments are paused, the wallet is unchecked, or the last check is old', async () => {
  const fresh = setup();
  await fund(fresh, 'alice', 80000);
  await assert.rejects(fresh.ecash.requestHouseWithdrawal({ amount: 1000, requestId: 'owner-request-0013' }), /has not been checked yet/);
  const ctx = await ownerSetup();
  ctx.tick(3 * 60 * 1000);
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 1000, requestId: 'owner-request-0014' }), /too old/);
  await ctx.pass();
  ctx.base.tripBreaker('test');
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 1000, requestId: 'owner-request-0015' }), /Payments are paused/);
  ctx.base.resetBreaker();
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 999, requestId: 'owner-request-0016' }), /smallest ecash note is 1000/);
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 1000.5, requestId: 'owner-request-0017' }), /whole number/);
  await assert.rejects(ctx.ecash.requestHouseWithdrawal({ amount: 1000, requestId: 'x' }), /Invalid request/);
});

test('an owner note deposited back into the site credits the amount, not the fee inside it', async () => {
  const ctx = await ownerSetup();
  const { note } = await ctx.ecash.requestHouseWithdrawal({ amount: 20000, requestId: 'owner-request-0018' });
  await ctx.ecash.requestDeposit({ userId: 'bob', token: note, requestId: rid() });
  assert.equal(balance('bob'), 20000);
  const status = await ctx.pass();
  assert.deepEqual([status.ok, status.owedGrains], [true, 100000]);
  assert.equal(houseRowOf('owner-request-0018').state, 'COLLECTED');
});

test('the operator is warned when the spare runs low, well before the breaker', async () => {
  const ctx = setup({ float: 12000 });
  await fund(ctx, 'alice', 80000);
  await ctx.pass();
  await ctx.pass();
  assert.equal(ctx.alerts.some(a => /LOW SPARE/.test(a)), false, '12,000 spare is above the 10,000 warning level');
  ctx.mint.house -= 3000; // the spare falls to 9,000
  await ctx.pass();
  await ctx.pass();
  const warnings = ctx.alerts.filter(a => /LOW SPARE/.test(a));
  assert.equal(warnings.length, 1, 'told once, not on every pass');
  assert.match(warnings[0], /holds 89000 grains and players are owed 80000, leaving only 9000 spare/);
  assert.equal((await ctx.pass()).ok, true, 'payments are still open: this is only a warning');
});

// ------------------------------------------------- who pays the mint

test('money going round and round costs the house one grain a withdrawal, and nothing else', async () => {
  const ctx = setup({ float: 500 });
  await fund(ctx, 'alice', 100000);
  await ctx.pass();
  // What the house holds beyond what it owes: its float.
  const spare = () => ctx.mint.house - balance('alice') - balance('bob');
  assert.equal(spare(), 500, 'a deposit costs the house nothing');
  let holder = 'alice';
  for (let round = 1; round <= 15; round++) {
    // Withdraw nearly everything, and have the other player deposit the note straight back.
    const { note } = await ctx.ecash.requestWithdrawal({ userId: holder, amount: balance(holder) - 100, requestId: rid() });
    holder = holder === 'alice' ? 'bob' : 'alice';
    await ctx.ecash.requestDeposit({ userId: holder, token: note, requestId: rid() });
    assert.equal(spare(), 500 - round, 'the note-making swap, and only that');
  }
  // Each round the players paid the mint 1 grain (the deposit) and the house 1 (the note).
  assert.equal(balance('alice') + balance('bob'), 100000 - 15);
  const status = await ctx.pass();
  assert.deepEqual([status.ok, status.surplusGrains], [true, 485]);
  assert.equal(ctx.base.booksReport().differenceSats, 0);
  assert.deepEqual(db.accountHistoryMismatches(), []);
  assert.deepEqual([ctx.ecash.report().swapFeesPaidGrains, ctx.ecash.report().playerMintFeesGrains], [15, 16]);
});

test('the site takes nothing on payments: no grain a player pays is kept, and none is booked as income', async () => {
  const ctx = setup({ float: 1000 });
  await fund(ctx, 'alice', 100000);                                                   // alice pays the mint 1
  const kept = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId: rid() });   // the house pays the mint 1
  ctx.mint.collect(kept.note);
  const undone = rid();
  await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 20000, requestId: undone });
  await ctx.ecash.cancelWithdrawal({ userId: 'alice', requestId: undone });            // alice pays the mint 2
  const status = await ctx.pass();
  const books = ctx.base.booksReport();
  assert.deepEqual([books.revenue, books.mintFees, books.differenceSats], [0, 2, 0], 'the cancel fees are not income');
  const report = ctx.ecash.report();
  assert.equal(report.playerMintFeesGrains, 3, 'the deposit, and the cancelled note twice');
  assert.equal(report.swapFeesPaidGrains, 1, 'the house paid for making the one note that was collected');
  assert.equal(balance('alice'), 100000 - 30000 - 2);
  // The house is down exactly the one swap it chose to cover; it kept nothing of alice's.
  assert.deepEqual([status.ok, status.surplusGrains], [true, 999]);
  assert.equal(ctx.mint.house, 999 + balance('alice'));
  assert.equal(ctx.mint.feesPaid, 4, 'the mint collected every fee: three from the player, one from the house');
});

test('if making a note takes more than one swap, the operator is told and the report shows what the house paid', async () => {
  const ctx = setup({ float: 1000 });
  await fund(ctx, 'alice', 80000);
  await ctx.pass();            // the site reads the fee: 1
  ctx.mint.fee = 3;            // this note costs more to make (a wallet in many small notes needs several swaps)
  const result = await ctx.ecash.requestWithdrawal({ userId: 'alice', amount: 30000, requestId: rid() });
  assert.deepEqual([result.status, result.noteGrains], ['ready', 30000], 'the player still gets the full amount');
  assert.equal(ctx.alerts.some(a => /making the note cost the house 3 grains at the mint instead of the usual 1/.test(a)), true);
  assert.equal(ctx.ecash.report().swapFeesPaidGrains, 3);
});
