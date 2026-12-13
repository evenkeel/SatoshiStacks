'use strict';
/**
 * Wrapper around the scruple-ecash-teller binary (tools/scruple-ecash-teller),
 * the only program that opens the house ecash wallet. It swaps a player's note
 * into house notes (`receive`) and makes a note for a player (`send`).
 *
 * Every command answers with one JSON object. A reply of {ok:false,code,...} is
 * a definite answer and becomes an Error carrying `code`. A crash, timeout or
 * unreadable reply becomes an Error with code 'UNKNOWN': the caller must assume
 * the command may have run. That is safe because `receive` is idempotent per
 * note and `send` is idempotent per reference: asking again gives the same
 * answer and never swaps or pays twice.
 *
 * A note is money. Notes travel to the helper on stdin, never in a command
 * line, and nothing here puts one in an error message or a log line.
 */
const { execFile } = require('child_process');

function createScrupleEcash({ tellerPath, walletDir, mintUrl, federationId, network, timeoutMs = 120000, run = execFile, env = process.env }) {
  function exec(command, flags, body) {
    const args = [command];
    for (const [name, value] of Object.entries(flags)) args.push(`--${name}`, String(value));
    return new Promise((resolve, reject) => {
      const child = run(tellerPath, args, {
        timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024,
        // Only what the helper needs: the wallet passphrase, never the site's other secrets.
        env: { PATH: env.PATH || '', SCRUPLE_ECASH_PASSPHRASE: env.SCRUPLE_ECASH_PASSPHRASE || '' },
      }, (error, stdout) => {
        let reply = null;
        try { reply = JSON.parse(String(stdout || '').trim().split('\n').pop() || 'null'); } catch (_) { /* handled below */ }
        if (reply && reply.ok === true) { resolve(reply); return; }
        if (reply && reply.ok === false && reply.code) {
          reject(Object.assign(new Error(String(reply.error || reply.code)), { code: reply.code }));
          return;
        }
        const how = !error ? '' : error.killed ? ' (timed out)' : error.code === 'ENOENT' ? ' (helper not found)' : ` (exit ${error.code ?? error.signal ?? 'unknown'})`;
        reject(Object.assign(new Error(`scruple-ecash-teller ${command} gave no usable reply${how}`), { code: 'UNKNOWN' }));
      });
      if (body !== undefined) child.stdin.end(JSON.stringify(body));
    });
  }

  const wallet = { network, mint: mintUrl, federation: federationId, 'wallet-dir': walletDir };

  return {
    // What the mint says it is. No wallet is opened.
    async info() {
      const r = await exec('info', { mint: mintUrl });
      return { federationId: r.federation_id, network: r.network, status: r.status, threshold: r.threshold,
        guardiansTotal: r.guardians_total, swapFeeGrains: r.swap_fee_grains };
    },
    // Creates the house wallet if there is none. The seed stays in the wallet file.
    async init() { const r = await exec('init', wallet); return { created: !!r.created, federationId: r.federation_id }; },
    // Checks a pasted note without contacting anyone. `noteKey` identifies the note for good.
    async decode(token) {
      const r = await exec('decode', { network, federation: federationId }, { token });
      return { noteKey: r.note_key, amount: r.amount, notes: r.notes };
    },
    // Swaps the note into house notes. `received` is what arrived after the mint's fee.
    async receive(token) {
      const r = await exec('receive', wallet, { token });
      return { noteKey: r.note_key, amount: r.amount, received: r.received, fee: r.fee, reused: !!r.reused };
    },
    // What became of a note known only by its key (after a restart). NOT_FOUND: nothing was taken.
    async receiveStatus(noteKey) {
      const r = await exec('receive-status', wallet, { note_key: noteKey });
      return { noteKey: r.note_key, amount: r.amount, received: r.received, fee: r.fee, reused: !!r.reused };
    },
    // Makes a note of exactly `amount` for `reference`; the same reference returns the same note.
    async send({ reference, amount }) {
      const r = await exec('send', wallet, { reference, amount });
      return { token: r.token || null, amount: r.amount, fee: r.fee, treeId: r.tree_id, nullifier: r.nullifier, reused: !!r.reused };
    },
    // The note for `reference` is stored on our side; the helper may drop its copy.
    async forget(reference) { const r = await exec('forget', { network, 'wallet-dir': walletDir }, { reference }); return { forgotten: !!r.forgotten }; },
    // Whether notes have been spent at the mint: [{ treeId, nullifier, state }].
    async checkstate(notes) {
      const r = await exec('checkstate', wallet, { notes: notes.map(n => ({ tree_id: n.treeId, nullifier: n.nullifier })) });
      return r.states.map(s => ({ treeId: s.tree_id, nullifier: s.nullifier, state: s.state }));
    },
    async balance() {
      const r = await exec('balance', wallet);
      return { balance: r.balance, pendingSend: r.pending_send, notes: r.notes, swapFeeGrains: r.swap_fee_grains, status: r.status, lostSends: r.lost_sends };
    },
    // Stocking the house wallet from the chain (operator only).
    async fundAddress(amount) { return exec('fund-address', wallet, { amount }); },
    async fundClaim(quoteId) { return exec('fund-claim', wallet, { quote_id: quoteId }); },
  };
}

module.exports = { createScrupleEcash };
