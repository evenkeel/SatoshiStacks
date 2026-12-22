'use strict';
/**
 * FakeMint: a pretend mint plus a pretend house wallet, with the same interface
 * as services/scruple-ecash.js. For tests only. It keeps the rules that matter:
 * a note can be swapped once, the mint keeps a fee from every swap, `receive`
 * is idempotent per note and `send` per reference, and things can go wrong at
 * the worst moments (`down`, `loseNextReply`, `crashBeforeNextSwap`).
 */
const crypto = require('crypto');

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function createFakeEcash({ federationId = 'f'.repeat(64), network = 'mainnet', fee = 1, houseBalance = 0 } = {}) {
  const m = {
    federationId, network, fee, status: 'ACTIVE',
    house: houseBalance,
    notes: new Map(),     // token text -> { key, amount, treeId, nullifier, spent, locked, foreign }
    received: new Map(),  // note key -> { amount, received, fee }  (the helper's receive journal)
    sends: new Map(),     // reference -> { amount, fee, token, treeId, nullifier, lost }
    calls: [],
    down: false,             // the mint cannot be reached; nothing happens
    loseNextReply: false,    // the next receive/send happens, but its reply never arrives
    crashBeforeNextSwap: false, // the next receive/send dies before anything happens
    loseNextNote: false,     // the next send swaps, then its note is lost for good (SEND_LOST)
    refuseNextSend: false,   // the helper refuses the next send outright; nothing happens
    feesPaid: 0,
  };

  function newNote(amount, { locked = false, foreign = false } = {}) {
    const token = `scashA${crypto.randomBytes(48).toString('base64url')}`;
    const nullifier = crypto.randomBytes(32).toString('hex');
    const note = { key: crypto.createHash('sha256').update(nullifier).digest('hex'), amount, treeId: 0, nullifier, spent: false, locked, foreign };
    m.notes.set(token, note);
    return token;
  }
  // A player's own wallet makes a note to deposit.
  m.playerNote = (amount, options) => newNote(amount, options);
  // A player's wallet imports a note we handed out (or anyone spends a note elsewhere).
  m.collect = (token) => { const n = m.notes.get(String(token).trim()); if (!n) throw new Error('no such note'); n.spent = true; };
  m.noteOf = (token) => m.notes.get(String(token).trim());

  function look(token) {
    const note = typeof token === 'string' ? m.notes.get(token.trim()) : null;
    if (!note) throw fail('BAD_TOKEN', 'that is not a valid ecash note');
    if (note.foreign) throw fail('WRONG_FEDERATION', 'that note is from a different mint');
    if (note.locked) throw fail('LOCKED_NOTE', 'that note is locked to a key and cannot be deposited');
    return note;
  }
  const reach = () => { if (m.down) throw fail('MINT_UNAVAILABLE', 'all guardians failed'); };
  const reply = (value) => { if (m.loseNextReply) { m.loseNextReply = false; throw fail('UNKNOWN', 'gave no usable reply (timed out)'); } return value; };
  const maybeCrash = () => { if (m.crashBeforeNextSwap) { m.crashBeforeNextSwap = false; throw fail('UNKNOWN', 'gave no usable reply (exit 101)'); } };

  const api = {
    async info() { m.calls.push('info'); reach(); return { federationId: m.federationId, network: m.network, status: m.status, threshold: 3, guardiansTotal: 4, swapFeeGrains: m.fee }; },
    async init() { return { created: false, federationId: m.federationId }; },
    async decode(token) { m.calls.push('decode'); const n = look(token); return { noteKey: n.key, amount: n.amount, notes: 1 }; },
    async receive(token) {
      m.calls.push('receive');
      const n = look(token);
      const done = m.received.get(n.key);
      if (done) return { noteKey: n.key, ...done, reused: true };
      reach();
      maybeCrash();
      if (m.status !== 'ACTIVE') throw fail('MINT_MIGRATING');
      if (n.spent) throw fail('ALREADY_SPENT', 'that note has already been used');
      if (n.amount <= m.fee) throw fail('BAD_REQUEST', 'note is not enough to cover the swap fee');
      n.spent = true;
      const entry = { amount: n.amount, received: n.amount - m.fee, fee: m.fee };
      m.house += entry.received; m.feesPaid += m.fee;
      m.received.set(n.key, entry);
      return reply({ noteKey: n.key, ...entry, reused: false });
    },
    async receiveStatus(noteKey) {
      m.calls.push('receive-status');
      const done = m.received.get(noteKey);
      if (done) return { noteKey, ...done, reused: true };
      reach();
      throw fail('NOT_FOUND', 'that note never reached the wallet');
    },
    async send({ reference, amount }) {
      m.calls.push('send');
      const known = m.sends.get(reference);
      if (known) {
        if (known.amount !== amount) throw fail('CONFLICT');
        if (known.lost) throw fail('SEND_LOST', 'the swap for this reference finished but its note was not kept');
        return { token: known.token, amount: known.amount, fee: known.fee, treeId: known.treeId, nullifier: known.nullifier, reused: true };
      }
      reach();
      maybeCrash();
      if (m.status !== 'ACTIVE') throw fail('MINT_MIGRATING');
      if (m.refuseNextSend) { m.refuseNextSend = false; throw fail('BAD_REQUEST', 'the send was refused'); }
      if (amount <= m.fee) throw fail('BAD_REQUEST', 'send amount must exceed swap fee');
      if (m.house < amount + m.fee) throw fail('INSUFFICIENT_FUNDS', `need ${amount + m.fee} grains, available ${m.house} grains`);
      m.house -= amount + m.fee; m.feesPaid += m.fee;
      if (m.loseNextNote) {
        m.loseNextNote = false;
        m.sends.set(reference, { amount, lost: true });
        throw fail('UNKNOWN', 'gave no usable reply (exit 137)');
      }
      const token = newNote(amount);
      const n = m.notes.get(token);
      const entry = { amount, fee: m.fee, token, treeId: n.treeId, nullifier: n.nullifier };
      m.sends.set(reference, entry);
      return reply({ ...entry, reused: false });
    },
    async forget(reference) { m.calls.push('forget'); const s = m.sends.get(reference); if (s && s.token) { s.token = null; return { forgotten: true }; } return { forgotten: false }; },
    async checkstate(notes) {
      m.calls.push('checkstate');
      reach();
      const byNullifier = new Map([...m.notes.values()].map(n => [n.nullifier, n]));
      return notes.map(q => ({ treeId: q.treeId, nullifier: q.nullifier, state: byNullifier.get(q.nullifier)?.spent ? 'SPENT' : 'UNSPENT' }));
    },
    async balance() {
      m.calls.push('balance');
      reach();
      return { balance: m.house, pendingSend: 0, notes: 1, swapFeeGrains: m.fee, status: m.status, lostSends: [...m.sends.values()].filter(s => s.lost).length };
    },
  };
  return Object.assign(m, { api });
}

module.exports = { createFakeEcash };
