'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createScrupleEcash } = require('./scruple-ecash');

const FED = '927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5';
const NOTE = 'scashAexampleNoteThatIsWorthMoney0123456789';

// Stands in for the helper binary: records how it was called and answers.
function fakeRun(answer) {
  const calls = [];
  const run = (file, args, options, done) => {
    const call = { file, args, options, stdin: undefined };
    calls.push(call);
    const { error = null, stdout = '' } = typeof answer === 'function' ? answer(call) : answer;
    setImmediate(() => done(error, stdout));
    return { stdin: { end(data) { call.stdin = data; } } };
  };
  return { run, calls };
}
const make = (answer, env = { PATH: '/usr/bin', SCRUPLE_ECASH_PASSPHRASE: 'pass', SCRUPLE_PASSPHRASE: 'hot-wallet-pass', ADMIN_TOKEN: 'secret', SCRUPLE_ECASH_NOTE_KEY: 'ab'.repeat(32) }) => {
  const fake = fakeRun(answer);
  const ecash = createScrupleEcash({ tellerPath: '/opt/ecash-teller', walletDir: '/w/ecash', mintUrl: 'https://mint.example',
    federationId: FED, network: 'mainnet', timeoutMs: 5000, run: fake.run, env });
  return { ecash, calls: fake.calls };
};
const WALLET_FLAGS = ['--network', 'mainnet', '--mint', 'https://mint.example', '--federation', FED, '--wallet-dir', '/w/ecash'];

test('the helper is given the ecash wallet passphrase and nothing else from the site', async () => {
  const { ecash, calls } = make({ stdout: '{"ok":true,"balance":5000,"pending_send":0,"notes":2,"swap_fee_grains":1,"status":"ACTIVE","lost_sends":0}\n' });
  assert.deepEqual(await ecash.balance(), { balance: 5000, pendingSend: 0, notes: 2, swapFeeGrains: 1, status: 'ACTIVE', lostSends: 0 });
  assert.equal(calls[0].file, '/opt/ecash-teller');
  assert.deepEqual(calls[0].args, ['balance', ...WALLET_FLAGS]);
  assert.deepEqual(calls[0].options.env, { PATH: '/usr/bin', SCRUPLE_ECASH_PASSPHRASE: 'pass' });
  assert.equal(calls[0].options.timeout, 5000);
});

test('a note goes to the helper on stdin and never on the command line', async () => {
  const { ecash, calls } = make(call => ({ stdout: call.args[0] === 'decode'
    ? '{"ok":true,"note_key":"aa","amount":5000,"notes":1}'
    : '{"ok":true,"note_key":"aa","amount":5000,"received":4999,"fee":1,"reused":false}' }));
  assert.deepEqual(await ecash.decode(NOTE), { noteKey: 'aa', amount: 5000, notes: 1 });
  assert.deepEqual(await ecash.receive(NOTE), { noteKey: 'aa', amount: 5000, received: 4999, fee: 1, reused: false });
  assert.deepEqual(calls[0].args, ['decode', '--network', 'mainnet', '--federation', FED]);
  assert.deepEqual(calls[1].args, ['receive', ...WALLET_FLAGS]);
  for (const call of calls) {
    assert.equal(call.args.join(' ').includes(NOTE), false);
    assert.deepEqual(JSON.parse(call.stdin), { token: NOTE });
  }
});

test('a send carries its reference, and the note comes back with what is needed to watch it', async () => {
  const { ecash, calls } = make({ stdout: JSON.stringify({ ok: true, reference: 'e7-abc', reused: true, token: NOTE, amount: 30000, fee: 1, tree_id: 0, nullifier: 'cd'.repeat(32) }) });
  assert.deepEqual(await ecash.send({ reference: 'e7-abc', amount: 30000 }), { token: NOTE, amount: 30000, fee: 1, treeId: 0, nullifier: 'cd'.repeat(32), reused: true });
  assert.deepEqual(calls[0].args, ['send', ...WALLET_FLAGS]);
  assert.deepEqual(JSON.parse(calls[0].stdin), { reference: 'e7-abc', amount: 30000 });
});

test('checkstate, receive-status, forget and info speak the helper\'s field names', async () => {
  const answers = {
    checkstate: { ok: true, states: [{ tree_id: 0, nullifier: 'aa', state: 'SPENT' }] },
    'receive-status': { ok: true, note_key: 'kk', amount: 9, received: 8, fee: 1, reused: true },
    forget: { ok: true, forgotten: true },
    info: { ok: true, federation_id: FED, network: 'mainnet', status: 'ACTIVE', threshold: 3, guardians_total: 4, swap_fee_grains: 1 },
  };
  const { ecash, calls } = make(call => ({ stdout: JSON.stringify(answers[call.args[0]]) }));
  assert.deepEqual(await ecash.checkstate([{ treeId: 0, nullifier: 'aa' }]), [{ treeId: 0, nullifier: 'aa', state: 'SPENT' }]);
  assert.deepEqual(JSON.parse(calls[0].stdin), { notes: [{ tree_id: 0, nullifier: 'aa' }] });
  assert.deepEqual(await ecash.receiveStatus('kk'), { noteKey: 'kk', amount: 9, received: 8, fee: 1, reused: true });
  assert.deepEqual(JSON.parse(calls[1].stdin), { note_key: 'kk' });
  assert.deepEqual(await ecash.forget('e7-abc'), { forgotten: true });
  assert.deepEqual(calls[2].args, ['forget', '--network', 'mainnet', '--wallet-dir', '/w/ecash']);
  assert.deepEqual(await ecash.info(), { federationId: FED, network: 'mainnet', status: 'ACTIVE', threshold: 3, guardiansTotal: 4, swapFeeGrains: 1 });
  assert.deepEqual(calls[3].args, ['info', '--mint', 'https://mint.example']);
});

test('a definite refusal carries its code; the last line of output is the answer', async () => {
  const { ecash } = make({ error: Object.assign(new Error('exit 1'), { code: 1 }), stdout: 'noise\n{"ok":false,"code":"ALREADY_SPENT","error":"that note has already been used"}\n' });
  await assert.rejects(ecash.receive(NOTE), error => error.code === 'ALREADY_SPENT' && /already been used/.test(error.message));
});

test('a crash, a timeout or an unreadable reply is UNKNOWN, and the note is not in the error', async () => {
  for (const answer of [
    { error: Object.assign(new Error(`Command failed: /opt/ecash-teller receive ${NOTE}`), { killed: true }), stdout: '' },
    { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), stdout: '' },
    { stdout: 'panicked at ...' },
    { stdout: '{"ok":false}' },
    { stdout: '' },
  ]) {
    const { ecash } = make(answer);
    await assert.rejects(ecash.receive(NOTE), error => error.code === 'UNKNOWN' && !error.message.includes(NOTE) && /gave no usable reply/.test(error.message));
  }
});

// The real helper, where it has been built. Everything here is offline: no
// wallet is opened and the mint is never contacted.
const BUILT = path.resolve(__dirname, '../../../tools/scruple-ecash-teller/target/release/scruple-ecash-teller');
test('the built helper refuses malformed notes and a network that is not named in full', { skip: !fs.existsSync(BUILT) && 'helper not built' }, async () => {
  const real = network => createScrupleEcash({ tellerPath: BUILT, walletDir: path.join(os.tmpdir(), 'ecash-teller-does-not-exist'), mintUrl: 'https://mint.invalid', federationId: FED, network, timeoutMs: 20000 });
  await assert.rejects(real('mainnet').decode('scashAnotanote'), error => error.code === 'BAD_TOKEN');
  await assert.rejects(real('mainnet').decode('hello'), error => error.code === 'BAD_TOKEN');
  await assert.rejects(real('main').decode('scashAnotanote'), error => error.code === 'BAD_REQUEST' && /must be mainnet, testnet or devnet/.test(error.message));
  await assert.rejects(real('').balance(), error => error.code === 'BAD_REQUEST');
});

// Live tests against the real mint. They need the built helper and a stocked
// house wallet, and they spend REAL grains (two swap fees), so they only run
// when asked for:  ECASH_LIVE_TEST=1 ECASH_LIVE_WALLET_DIR=<dir> npm test
const live = process.env.ECASH_LIVE_TEST === '1' && fs.existsSync(BUILT) && process.env.ECASH_LIVE_WALLET_DIR;
test('LIVE mint: the mint is the federation this site was built for', { skip: !live && 'set ECASH_LIVE_TEST=1 and ECASH_LIVE_WALLET_DIR' }, async () => {
  const ecash = createScrupleEcash({ tellerPath: BUILT, walletDir: process.env.ECASH_LIVE_WALLET_DIR, mintUrl: 'https://scruple.grownostr.org', federationId: FED, network: 'mainnet' });
  const info = await ecash.info();
  assert.deepEqual([info.federationId, info.network, info.status], [FED, 'mainnet', 'ACTIVE']);
  assert.equal(3 * info.threshold > 2 * info.guardiansTotal, true);
});
test('LIVE mint: a note made by the house wallet can be deposited once, and then shows as spent', { skip: !live && 'set ECASH_LIVE_TEST=1 and ECASH_LIVE_WALLET_DIR' }, async () => {
  const ecash = createScrupleEcash({ tellerPath: BUILT, walletDir: process.env.ECASH_LIVE_WALLET_DIR, mintUrl: 'https://scruple.grownostr.org', federationId: FED, network: 'mainnet' });
  const before = (await ecash.balance()).balance;
  assert.ok(before >= 3000, 'the live wallet needs at least 3,000 grains');
  const reference = `live-${Date.now()}`;
  const sent = await ecash.send({ reference, amount: 2000 });
  assert.deepEqual([sent.amount, sent.fee, sent.reused], [2000, 1, false]);
  const again = await ecash.send({ reference, amount: 2000 });
  assert.deepEqual([again.token, again.reused], [sent.token, true], 'the same reference returns the same note');
  assert.equal((await ecash.checkstate([{ treeId: sent.treeId, nullifier: sent.nullifier }]))[0].state, 'UNSPENT');
  const decoded = await ecash.decode(sent.token);
  assert.equal(decoded.amount, 2000);
  const received = await ecash.receive(sent.token);
  assert.deepEqual([received.noteKey, received.amount, received.received, received.fee, received.reused], [decoded.noteKey, 2000, 1999, 1, false]);
  assert.equal((await ecash.receive(sent.token)).reused, true, 'a second receive is answered from the record');
  assert.equal((await ecash.checkstate([{ treeId: sent.treeId, nullifier: sent.nullifier }]))[0].state, 'SPENT');
  assert.equal((await ecash.balance()).balance, before - 2, 'out and back cost the two swap fees');
  assert.equal((await ecash.forget(reference)).forgotten, true);
});
