'use strict';
/**
 * Scruple node client — a thin adapter over the node's cookie-authenticated
 * JSON-RPC (see https://docs.scruple.money/rpc.html). It is NOT JSON-RPC 2.0:
 *   request  {"method":"...","params":{...}}
 *   response {"ok":true,"result":...} | {"ok":false,"error":"..."}   (HTTP 200 either way)
 *
 * The cookie file is rewritten every time the node starts, so it is read again
 * for each call instead of being cached across a node restart.
 *
 * Nothing here signs or holds keys. Signing belongs to tools/scruple-teller.
 */
const fs = require('fs');
const http = require('http');

const MAX_ADDR_HASH_FILTER = 1000;
const HEX64 = /^[0-9a-f]{64}$/;

function hexFromBytes(value) {
  if (typeof value === 'string') return value.toLowerCase();
  if (Array.isArray(value)) return Buffer.from(value).toString('hex');
  throw new Error('Unexpected hash encoding from Scruple node');
}

function createScrupleNode({ rpc, cookieFile, timeoutMs = 10000, request = http.request, readFile = fs.readFileSync }) {
  const target = new URL(/^https?:\/\//.test(rpc) ? rpc : `http://${rpc}`);

  function cookie() {
    const raw = String(readFile(cookieFile, 'utf8')).trim();
    if (!raw) throw new Error('Scruple RPC cookie file is empty');
    return raw;
  }

  function call(method, params = {}) {
    return new Promise((resolve, reject) => {
      let token;
      try { token = cookie(); } catch (error) { reject(new Error(`Scruple RPC cookie unavailable: ${error.message}`)); return; }
      const body = JSON.stringify({ method, params });
      const req = request({
        hostname: target.hostname, port: target.port || 18332, path: '/', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          'X-Scruple-Cookie': token, Connection: 'close' },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 64 * 1024 * 1024) { req.destroy(new Error('Scruple RPC reply too large')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode === 401) { reject(new Error('Scruple RPC rejected the cookie (node restarted?)')); return; }
          let reply;
          try { reply = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch (_) { reject(new Error(`Scruple RPC ${method}: unreadable reply (HTTP ${res.statusCode})`)); return; }
          if (reply && reply.ok === true) resolve(reply.result);
          // A method-level error is a definite answer from the node, unlike a
          // transport failure. Callers that care tell them apart by `rpcError`.
          else reject(Object.assign(new Error(String(reply?.error || `Scruple RPC ${method} failed`)), { rpcError: true }));
        });
        res.on('error', reject);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`Scruple RPC ${method} timed out`)));
      req.on('error', reject);
      req.end(body);
    });
  }

  async function info() {
    const i = await call('info');
    return {
      network: String(i.network || '').toLowerCase(),
      height: i.height, headerHeight: i.header_height, tipHash: i.tip_hash,
      txindex: !!i.txindex, connectedPeers: i.connected_peers || 0,
      prunedBelowHeight: i.pruned_below_height || 0,
      coinbaseMaturity: i.coinbase_maturity, dustFloor: i.dust_floor,
      mempoolLen: i.mempool_len || 0,
    };
  }

  // Confirmed, unspent coins at the given address hashes. Each coin is keyed by
  // "<txid>:<output index>": the node's own pointer (height, position in block)
  // moves when the chain reorganizes, a transaction id does not.
  async function utxos(addrHashes) {
    const out = new Map();
    const hashes = [...new Set(addrHashes)];
    for (const h of hashes) if (!HEX64.test(h)) throw new Error('Invalid Scruple address hash');
    for (let i = 0; i < hashes.length; i += MAX_ADDR_HASH_FILTER) {
      const list = await call('utxos', { addr_hashes: hashes.slice(i, i + MAX_ADDR_HASH_FILTER) });
      for (const item of list) {
        const txid = hexFromBytes(item.utxo.txid);
        const outIndex = item.outpoint.out_index;
        const amount = item.utxo.output.amount;
        if (!Number.isSafeInteger(amount) || amount < 0) throw new Error('Scruple node returned an invalid amount');
        out.set(`${txid}:${outIndex}`, {
          key: `${txid}:${outIndex}`, txid, outIndex,
          height: item.outpoint.height, txIndex: item.outpoint.tx_index,
          addrHash: hexFromBytes(item.utxo.output.addr_hash),
          // 1 = single key, 2 = multisig. The node indexes coins by hash alone,
          // so a coin of another version can sit at one of our hashes; the hot
          // wallet could never spend it.
          addrVersion: item.utxo.output.addr_version,
          amount, mature: !!item.mature, coinbase: !!item.utxo.is_coinbase,
        });
      }
    }
    return out;
  }

  // 'confirmed' | 'mempool' | 'not_found'. Throws when the node cannot say
  // (transport failure, or a node without --txindex): unknown is never "absent".
  async function getTx(txid) {
    if (!HEX64.test(txid)) throw new Error('Invalid transaction id');
    let t;
    try { t = await call('get_tx', { txid }); }
    catch (error) {
      if (error.rpcError && /^transaction not found:/i.test(error.message)) return { status: 'not_found' };
      throw error;
    }
    return {
      status: t.status === 'confirmed' ? 'confirmed' : 'mempool',
      confirmations: t.confirmations || 0, blockHeight: t.block_height ?? null,
      fee: t.fee ?? null, doubleSpendDetected: !!t.double_spend_detected,
      outputs: (t.outputs || []).map(o => ({ index: o.index, addrHash: o.addr_hash, addrVersion: o.addr_version, amount: o.amount })),
      // The coins this transaction spends, as the chain addresses them. Two
      // transactions that share one cannot both confirm.
      inputs: (t.inputs || []).map(i => `${i.height}:${i.tx_index}:${i.out_index}`),
      rawHex: typeof t.raw_hex === 'string' ? t.raw_hex : null,
    };
  }

  // Ids of the transactions waiting in this node's mempool.
  async function mempool() {
    const m = await call('mempool');
    return (m.txs || []).map(t => String(t.txid).toLowerCase()).filter(id => HEX64.test(id));
  }

  // { accepted:true, txid } when the node took the transaction, or
  // { accepted:false, error } when it gave a definite refusal. Transport
  // failures throw: the transaction may or may not have reached the node.
  async function submitTx(txHex) {
    try {
      const r = await call('submit_tx', { tx_hex: txHex, fast_fluff: true });
      return { accepted: true, txid: r.txid, fee: r.fee };
    } catch (error) {
      if (error.rpcError) return { accepted: false, error: error.message };
      throw error;
    }
  }

  return { call, info, utxos, getTx, submitTx, mempool };
}

module.exports = { createScrupleNode, MAX_ADDR_HASH_FILTER };
