'use strict';
/**
 * Wrapper around the scruple-teller binary (tools/scruple-teller), the only
 * program that opens the Scruple hot wallet. It derives deposit addresses and
 * signs withdrawals; it never broadcasts. See that crate for why signing and
 * broadcasting are kept apart.
 *
 * Every command answers with one JSON object. A reply of {ok:false,code,...} is
 * a definite answer and becomes an Error carrying `code`. A crash, timeout or
 * unreadable reply becomes an Error with code 'UNKNOWN': the caller must assume
 * the command may have run, which is safe because `prepare` is idempotent per
 * reference.
 */
const { execFile } = require('child_process');

function createScrupleTeller({ tellerPath, walletPath, rpc, cookieFile, network, timeoutMs = 120000, run = execFile, env = process.env }) {
  function exec(command, flags, stdin) {
    const args = [command];
    for (const [name, value] of Object.entries(flags)) args.push(`--${name}`, String(value));
    return new Promise((resolve, reject) => {
      const child = run(tellerPath, args, {
        timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
        // Only what the helper needs: the wallet passphrase, never the site's other secrets.
        env: { PATH: env.PATH || '', SCRUPLE_PASSPHRASE: env.SCRUPLE_PASSPHRASE || '' },
      }, (error, stdout) => {
        let reply = null;
        try { reply = JSON.parse(String(stdout || '').trim().split('\n').pop() || 'null'); } catch (_) { /* handled below */ }
        if (reply && reply.ok === true) { resolve(reply); return; }
        if (reply && reply.ok === false && reply.code) {
          reject(Object.assign(new Error(String(reply.error || reply.code)), { code: reply.code }));
          return;
        }
        // error.message from execFile repeats the whole command line; keep only what kind of failure it was.
        const how = !error ? '' : error.killed ? ' (timed out)' : error.code === 'ENOENT' ? ' (helper not found)' : ` (exit ${error.code ?? error.signal ?? 'unknown'})`;
        reject(Object.assign(new Error(`scruple-teller ${command} gave no usable reply${how}`), { code: 'UNKNOWN' }));
      });
      if (stdin !== undefined) child.stdin.end(stdin);
    });
  }

  const connection = { wallet: walletPath, network, rpc, 'cookie-file': cookieFile };

  return {
    // Next unused receive address. The wallet file is saved before this returns.
    async address() {
      const r = await exec('address', connection);
      return { index: r.index, addrHash: r.addr_hash, address: r.address };
    },
    // Every address the wallet owns (deposit, change and the operator's own). No secrets.
    async addresses() {
      const r = await exec('addresses', { wallet: walletPath, network });
      return r.keys.map(k => ({ index: k.index, change: !!k.change, addrHash: k.addr_hash, address: k.address }));
    },
    // Validates a recipient for this network and returns its canonical form.
    async parse(address) {
      const r = await exec('parse', { network, address });
      return { version: r.version, addrHash: r.addr_hash, address: r.address, legacy: !!r.legacy };
    },
    // Builds and signs (never broadcasts) the payment for `reference`. Asking
    // again with the same reference returns the same transaction.
    async prepare({ reference, to, amount, feeRate, allowed, maxFee, feeCeiling }) {
      const r = await exec('prepare', connection, JSON.stringify({ reference, to, amount, fee_rate: feeRate, allowed, max_fee: maxFee, fee_ceiling: feeCeiling }));
      return {
        reused: !!r.reused, txid: r.txid, txHex: r.tx_hex || null, fee: r.fee,
        sendAmount: r.send_amount, walletStatus: r.wallet_status,
        inputKeys: (r.inputs || []).map(i => i.key).filter(Boolean),
      };
    },
    async balance() { return exec('balance', connection); },
  };
}

module.exports = { createScrupleTeller };
