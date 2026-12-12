'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createScrupleNode } = require('./scruple-node');

// A stand-in for the node's RPC: same envelope, same cookie header.
const COOKIE = 'c0ffee';
const seen = [];
let handler = () => ({ ok: true, result: null });
let server, node, port;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.headers['x-scruple-cookie'] !== COOKIE) { res.writeHead(401); res.end('{"ok":false,"error":"unauthorized"}'); return; }
      const call = JSON.parse(body);
      seen.push(call);
      const reply = handler(call, req);
      if (reply === 'hang') return; // never answers
      if (reply === 'garbage') { res.writeHead(200); res.end('<html>not json</html>'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  node = createScrupleNode({ rpc: `127.0.0.1:${port}`, cookieFile: '/cookie', timeoutMs: 300, readFile: () => `${COOKIE}\n` });
});
after(() => { server.closeAllConnections?.(); server.close(); });

const bytes = hex => [...Buffer.from(hex, 'hex')];
const TXID = 'ab'.repeat(32), ADDR = 'cd'.repeat(32);

test('info is read into plain fields', async () => {
  handler = () => ({ ok: true, result: { network: 'Devnet', height: 12, header_height: 12, tip_hash: 'ff', txindex: true,
    connected_peers: 3, pruned_below_height: 0, coinbase_maturity: 2, dust_floor: 5000, mempool_len: 1 } });
  assert.deepEqual(await node.info(), { network: 'devnet', height: 12, headerHeight: 12, tipHash: 'ff', txindex: true,
    connectedPeers: 3, prunedBelowHeight: 0, coinbaseMaturity: 2, dustFloor: 5000, mempoolLen: 1 });
  assert.deepEqual(seen.at(-1), { method: 'info', params: {} });
});

test('coins are keyed by transaction id and output number', async () => {
  handler = () => ({ ok: true, result: [{ mature: true, outpoint: { height: 7, tx_index: 1, out_index: 2 },
    utxo: { is_coinbase: false, txid: bytes(TXID), output: { addr_hash: bytes(ADDR), addr_version: 1, amount: 50000 } } }] });
  const coins = await node.utxos([ADDR]);
  assert.deepEqual([...coins.values()], [{ key: `${TXID}:2`, txid: TXID, outIndex: 2, height: 7, txIndex: 1, addrHash: ADDR, addrVersion: 1, amount: 50000, mature: true, coinbase: false }]);
  assert.deepEqual(seen.at(-1), { method: 'utxos', params: { addr_hashes: [ADDR] } });
  await assert.rejects(() => node.utxos(['not-a-hash']), /Invalid Scruple address hash/);
});

test('a long address list is asked for in batches the node accepts', async () => {
  handler = () => ({ ok: true, result: [] });
  const hashes = Array.from({ length: 2300 }, (_, i) => i.toString(16).padStart(64, '0'));
  const start = seen.length;
  await node.utxos(hashes);
  assert.deepEqual(seen.slice(start).map(c => c.params.addr_hashes.length), [1000, 1000, 300]);
});

test('a bad amount from the node is refused rather than trusted', async () => {
  handler = () => ({ ok: true, result: [{ mature: true, outpoint: { height: 7, tx_index: 1, out_index: 0 },
    utxo: { is_coinbase: false, txid: bytes(TXID), output: { addr_hash: bytes(ADDR), addr_version: 1, amount: 1.5 } } }] });
  await assert.rejects(() => node.utxos([ADDR]), /invalid amount/);
});

test('a transaction is confirmed, waiting, or definitely absent; anything else is unknown', async () => {
  handler = () => ({ ok: true, result: { status: 'confirmed', confirmations: 3, block_height: 9, fee: 339, raw_hex: 'aabb', inputs: [{ height: 12, tx_index: 1, out_index: 0, amount: 20339 }], outputs: [{ index: 0, addr_hash: ADDR, addr_version: 1, amount: 20000 }] } });
  assert.deepEqual(await node.getTx(TXID), { status: 'confirmed', confirmations: 3, blockHeight: 9, fee: 339, doubleSpendDetected: false,
    outputs: [{ index: 0, addrHash: ADDR, addrVersion: 1, amount: 20000 }], inputs: ['12:1:0'], rawHex: 'aabb' });
  handler = () => ({ ok: true, result: { status: 'mempool', confirmations: 0, block_height: null, fee: 339, double_spend_detected: true, outputs: [] } });
  assert.equal((await node.getTx(TXID)).status, 'mempool');
  assert.equal((await node.getTx(TXID)).doubleSpendDetected, true);
  handler = () => ({ ok: false, error: `transaction not found: ${TXID}` });
  assert.deepEqual(await node.getTx(TXID), { status: 'not_found' });
  handler = () => ({ ok: false, error: 'txindex is disabled' });
  await assert.rejects(() => node.getTx(TXID), /txindex is disabled/);
  handler = () => 'hang';
  await assert.rejects(() => node.getTx(TXID), /timed out/);
  await assert.rejects(() => node.getTx('xyz'), /Invalid transaction id/);
});

test('the mempool is listed as transaction ids', async () => {
  handler = () => ({ ok: true, result: { count: 2, bytes: 680, txs: [{ txid: TXID, fee: 340, bytes: 340 }, { txid: 'not-an-id' }] } });
  assert.deepEqual(await node.mempool(), [TXID]);
  assert.deepEqual(seen.at(-1), { method: 'mempool', params: {} });
  handler = () => ({ ok: true, result: { count: 0, bytes: 0, txs: [] } });
  assert.deepEqual(await node.mempool(), []);
});

test('a refused broadcast is an answer; a lost one is not', async () => {
  handler = () => ({ ok: true, result: { txid: TXID, fee: 339, bytes: 339, fast_fluff: true } });
  assert.deepEqual(await node.submitTx('00ff'), { accepted: true, txid: TXID, fee: 339 });
  assert.deepEqual(seen.at(-1), { method: 'submit_tx', params: { tx_hex: '00ff', fast_fluff: true } });
  handler = () => ({ ok: false, error: 'invalid transaction: missing or already-spent UTXO' });
  assert.deepEqual(await node.submitTx('00ff'), { accepted: false, error: 'invalid transaction: missing or already-spent UTXO' });
  handler = () => 'hang';
  await assert.rejects(() => node.submitTx('00ff'), /timed out/);
  handler = () => 'garbage';
  await assert.rejects(() => node.submitTx('00ff'), /unreadable reply/);
});

test('the cookie is read fresh for every call, and a rejected or missing cookie is an error', async () => {
  let cookie = 'stale';
  const restarted = createScrupleNode({ rpc: `http://127.0.0.1:${port}`, cookieFile: '/cookie', timeoutMs: 300, readFile: () => cookie });
  handler = () => ({ ok: true, result: { network: 'devnet' } });
  await assert.rejects(() => restarted.info(), /rejected the cookie/);
  cookie = COOKIE;
  assert.equal((await restarted.info()).network, 'devnet');
  cookie = '';
  await assert.rejects(() => restarted.info(), /cookie file is empty/);
  const missing = createScrupleNode({ rpc: `127.0.0.1:${port}`, cookieFile: '/cookie', readFile: () => { throw new Error('ENOENT'); } });
  await assert.rejects(() => missing.info(), /cookie unavailable/);
});

test('a node that is not running is an error, not an empty answer', async () => {
  const down = createScrupleNode({ rpc: '127.0.0.1:1', cookieFile: '/cookie', timeoutMs: 300, readFile: () => COOKIE });
  await assert.rejects(() => down.info());
  await assert.rejects(() => down.utxos([ADDR]));
});
