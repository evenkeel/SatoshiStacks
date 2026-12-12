'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScrupleTeller } = require('./scruple-teller');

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
const make = (answer, env = { PATH: '/usr/bin', SCRUPLE_PASSPHRASE: 'pass', ADMIN_TOKEN: 'secret', NOSTR_SERVER_NSEC: 'nsec1secret' }) => {
  const fake = fakeRun(answer);
  const teller = createScrupleTeller({ tellerPath: '/opt/teller', walletPath: '/w/hot.json', rpc: '127.0.0.1:18332',
    cookieFile: '/n/.cookie', network: 'mainnet', timeoutMs: 5000, run: fake.run, env });
  return { teller, calls: fake.calls };
};

test('the helper is given the wallet passphrase and nothing else from the site', async () => {
  const { teller, calls } = make({ stdout: '{"ok":true,"index":4,"addr_hash":"aa","address":"xsl1p..."}\n' });
  assert.deepEqual(await teller.address(), { index: 4, addrHash: 'aa', address: 'xsl1p...' });
  assert.equal(calls[0].file, '/opt/teller');
  assert.deepEqual(calls[0].args, ['address', '--wallet', '/w/hot.json', '--network', 'mainnet', '--rpc', '127.0.0.1:18332', '--cookie-file', '/n/.cookie']);
  assert.deepEqual(calls[0].options.env, { PATH: '/usr/bin', SCRUPLE_PASSPHRASE: 'pass' });
  assert.equal(calls[0].options.timeout, 5000);
});

test('the passphrase never appears on the command line', async () => {
  const { teller, calls } = make({ stdout: '{"ok":true,"keys":[{"index":0,"change":false,"addr_hash":"aa","address":"xsl1pa"},{"index":1,"change":true,"addr_hash":"bb","address":"xsl1pb"}]}' });
  assert.deepEqual(await teller.addresses(), [{ index: 0, change: false, addrHash: 'aa', address: 'xsl1pa' }, { index: 1, change: true, addrHash: 'bb', address: 'xsl1pb' }]);
  assert.deepEqual(calls[0].args, ['addresses', '--wallet', '/w/hot.json', '--network', 'mainnet']);
  assert.ok(!calls[0].args.join(' ').includes('pass'));
});

test('a payment request goes in on stdin and the signed transaction comes back', async () => {
  const { teller, calls } = make({ stdout: JSON.stringify({ ok: true, reused: false, txid: 'ab'.repeat(32), tx_hex: '00ff', fee: 339,
    send_amount: 39000, wallet_status: 'pending', inputs: [{ key: 'aa:0', amount: 50000 }, { key: 'bb:1', amount: 7000 }] }) });
  const result = await teller.prepare({ reference: 'w7', to: 'xsl1pdest', amount: 39000, feeRate: 1, allowed: ['aa:0', 'bb:1'], maxFee: 1000, feeCeiling: 1500 });
  assert.deepEqual(result, { reused: false, txid: 'ab'.repeat(32), txHex: '00ff', fee: 339, sendAmount: 39000, walletStatus: 'pending', inputKeys: ['aa:0', 'bb:1'] });
  assert.equal(calls[0].args[0], 'prepare');
  assert.deepEqual(JSON.parse(calls[0].stdin), { reference: 'w7', to: 'xsl1pdest', amount: 39000, fee_rate: 1, allowed: ['aa:0', 'bb:1'], max_fee: 1000, fee_ceiling: 1500 });
});

test('a definite refusal carries its reason code', async () => {
  for (const code of ['BAD_ADDRESS', 'BELOW_DUST', 'INSUFFICIENT_FUNDS', 'DUST_CHANGE', 'FEE_TOO_HIGH', 'WALLET_LOCKED']) {
    const { teller } = make({ error: Object.assign(new Error('Command failed'), { code: 1 }), stdout: JSON.stringify({ ok: false, code, error: `because ${code}` }) });
    await assert.rejects(() => teller.parse('whatever'), error => error.code === code && error.message === `because ${code}`);
  }
});

test('a crash, a timeout or an unreadable reply is an unknown outcome', async () => {
  for (const answer of [
    { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), stdout: '' },
    { error: Object.assign(new Error('timed out'), { killed: true }), stdout: '' },
    { stdout: 'panicked at src/main.rs' },
    { stdout: '{"ok":false}' },
    { stdout: '' },
  ]) {
    const { teller } = make(answer);
    await assert.rejects(() => teller.prepare({ reference: 'w1', to: 'x', amount: 1 }), error => error.code === 'UNKNOWN');
  }
});
