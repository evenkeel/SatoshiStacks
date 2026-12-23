'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cashoutHTML, depositHTML, ecashDepositHTML, ecashNoteHTML, ecashNotesHTML } = require('./wallet-ui');

const NOTE = 'scashAexampleNoteThatIsWorthMoney0123456789';
const scruple = { network: 'testnet', withdrawalFeeGrains: 1000, minWithdrawalGrains: 10000, withdrawalConfirmations: 2,
  depositAddress: 'txsl1pexampleaddress', depositConfirmations: 2, minDepositGrains: 5000 };
const ecash = { depositsEnabled: true, withdrawalsEnabled: true, minDepositGrains: 1000, minWithdrawalGrains: 1000, maxWithdrawalGrains: 0, notes: [] };
const base = { rail: 'scruple', currency: 'grains', lightningStatus: 'ready', depositsEnabled: true, withdrawalsEnabled: true,
  availableSats: 500000, pendingWithdrawalSats: 0, payments: [], transfers: [], userId: 'ab'.repeat(32) };
// The site with both rails, and the testnet copy where ecash is the only one.
const both = (extra = {}) => ({ ...base, scruple: { ...scruple, onchain: true }, ecash: { ...ecash }, ...extra });
const ecashOnly = (extra = {}) => ({ ...base, scruple: { ...scruple, onchain: false, depositAddress: null }, ecash: { ...ecash }, ...extra });

test('without ecash the account and deposit screens are exactly as before', () => {
  const plain = { ...base, scruple };
  assert.doesNotMatch(cashoutHTML(plain), /ecash|wallet-tabs/i);
  assert.equal(cashoutHTML(plain), cashoutHTML(plain, { withdrawTab: 'ecash' }), 'the tab choice means nothing without ecash');
  assert.doesNotMatch(depositHTML(scruple, 0), /wallet-tabs|ecash/i);
  assert.equal(depositHTML(scruple, 0), depositHTML(scruple, 0, undefined));
});

test('with both rails, Deposit and Withdraw each get an On-chain and an Ecash tab', () => {
  const html = cashoutHTML(both());
  assert.match(html, /data-action="withdraw-tab-onchain"[^>]*>On-chain/);
  assert.match(html, /data-action="withdraw-tab-ecash"[^>]*>Ecash/);
  assert.match(html, /class="wallet-tab is-active" role="tab" aria-selected="true" data-action="withdraw-tab-onchain"/);
  assert.match(html, /data-action="confirm-scruple-cashout"/);
  assert.doesNotMatch(html, /confirm-ecash-cashout/);
  const deposit = depositHTML(scruple, 0, ecash);
  assert.match(deposit, /data-action="deposit-tab-ecash"/);
  assert.match(deposit, /aria-selected="true" data-action="deposit-tab-onchain"/);
});

test('the Ecash withdrawal tab asks only for an amount and says how a note works, its fee and how long it takes', () => {
  const html = cashoutHTML(both(), { withdrawTab: 'ecash' });
  assert.match(html, /aria-selected="true" data-action="withdraw-tab-ecash"/);
  assert.match(html, /id="ecashWithdrawalAmount"[^>]*min="1000" max="500000"[^>]*value="500000"/);
  assert.match(html, /Copy\+paste or scan the &quot;note&quot; \(long string of text\) and paste it in the account\/wallet you want to deposit it\. 1\sgr processing fee - takes 2-3 seconds\.</);
  assert.match(html, /Until a wallet collects a note, you can cancel it: the note stops working for anyone who has it, and the amount returns to your balance less the mint's fees\./);
  assert.match(html, /data-action="confirm-ecash-cashout"/);
  assert.doesNotMatch(html, /scrupleAddress|confirm-scruple-cashout/);
});

test('where ecash is the only rail there are no tabs and no on-chain forms', () => {
  const html = cashoutHTML(ecashOnly());
  assert.doesNotMatch(html, /wallet-tabs|scrupleAddress|confirm-scruple-cashout|Deposit Scruple/);
  assert.match(html, /data-action="account-deposit">Deposit ecash</);
  assert.match(html, /data-action="confirm-ecash-cashout"/);
  const deposit = ecashDepositHTML(ecashOnly(), 0);
  assert.doesNotMatch(deposit, /wallet-tabs/);
  assert.match(deposit, /testnet ecash only, with no real value/);
});

test('the ecash deposit screen: paste or scan, the amount, then Deposit (locked until a note reads)', () => {
  const html = ecashDepositHTML(both(), 30000);
  assert.match(html, /aria-selected="true" data-action="deposit-tab-ecash"/);
  assert.match(html, /You need 30,000\sgr more for that buy-in/);
  assert.match(html, /<textarea id="ecashNote"/);
  assert.match(html, /data-action="paste-ecash-note"/);
  assert.match(html, /id="ecashScanBtn" data-action="scan-ecash-note" hidden/);
  assert.match(html, /id="ecashNoteStatus" role="status" aria-live="polite"/);
  assert.match(html, /id="ecashDepositBtn" data-action="confirm-ecash-deposit" disabled/);
  assert.match(html, /Smallest deposit: 1,000\sgr/);
  assert.match(html, /There is no fee/);
});

test('paused ecash offers no deposit form and no withdrawal button', () => {
  const paused = both({ ecash: { ...ecash, depositsEnabled: false, withdrawalsEnabled: false } });
  assert.doesNotMatch(ecashDepositHTML(paused, 0), /ecashNote"|confirm-ecash-deposit/);
  assert.match(ecashDepositHTML(paused, 0), /paused right now/);
  assert.doesNotMatch(cashoutHTML(paused, { withdrawTab: 'ecash' }), /confirm-ecash-cashout/);
  const off = ecashOnly({ ecash: { ...ecash, depositsEnabled: false } });
  assert.match(cashoutHTML(off), /data-action="account-deposit" disabled>Deposit ecash/);
});

test('an ecash withdrawal below the minimum or with no balance is not offered', () => {
  assert.match(cashoutHTML(ecashOnly({ availableSats: 500 })), /smallest ecash withdrawal is 1,000\sgr/);
  assert.doesNotMatch(cashoutHTML(ecashOnly({ availableSats: 500 })), /confirm-ecash-cashout/);
  assert.match(cashoutHTML(ecashOnly({ availableSats: 0 })), /No funds are available to withdraw/);
  assert.match(cashoutHTML(ecashOnly({ ecash: { ...ecash, maxWithdrawalGrains: 200000 } })), /max="200000"[^>]*value="200000"/);
});

test('uncollected notes are listed in the account with a way to open them; the note is never in the markup', () => {
  const notes = [
    { requestId: 'req-ready', status: 'ready', amountGrains: 30000, note: NOTE },
    { requestId: 'req-prep', status: 'preparing', amountGrains: 5000, note: null },
    { requestId: 'req-done', status: 'collected', amountGrains: 7000, note: null },
  ];
  const html = cashoutHTML(ecashOnly({ pendingWithdrawalSats: 35000, ecash: { ...ecash, notes } }));
  assert.match(html, /Notes not collected yet/);
  // Notes that still hold money stay in the open; finished ones are under History.
  const [open, folded] = html.split('id="walletHistory"');
  assert.match(open, /Ready to collect[\s\S]*Being prepared/);
  assert.doesNotMatch(open, /Collected/);
  assert.match(folded, /Past ecash withdrawals[\s\S]*7,000\sgr<br><small>Collected/);
  assert.match(html, /30,000\sgr<br><small>Ready to collect<\/small>/);
  assert.match(html, /data-action="show-ecash-note" data-request="req-ready">Show note/);
  assert.match(html, /Being prepared/);
  assert.match(html, /Collected/);
  assert.equal((html.match(/show-ecash-note/g) || []).length, 1, 'only a ready note can be opened');
  assert.equal(html.includes(NOTE), false);
  assert.match(html, /<li><span>Pending withdrawals<\/span><span>35,000\sgr<\/span><\/li>/);
  assert.doesNotMatch(html, /is on its way out/, 'uncollected notes are not described as an on-chain payment');
  assert.equal(ecashNotesHTML({ notes: [] }), '');
});

test('an on-chain payment and uncollected notes are told apart', () => {
  const html = cashoutHTML(both({ pendingWithdrawalSats: 50000, payments: [{ amount_sats: 20000, status: 'in_flight' }],
    ecash: { ...ecash, notes: [{ requestId: 'r1', status: 'ready', amountGrains: 30000, note: NOTE }] } }));
  assert.match(html, /Notes not collected yet[\s\S]*30,000\sgr<br><small>Ready to collect/);
  assert.match(html, /20,000\sgr is on its way out/);
});

test('the note screen shows the note with Copy and a QR code, and warns that it is money', () => {
  const html = ecashNoteHTML({ requestId: 'r1', status: 'ready', amountGrains: 30000, note: NOTE }, 'testnet');
  assert.match(html, /30,000\sgr/);
  assert.match(html, new RegExp(`id="ecashNoteText">${NOTE}<`));
  assert.match(html, /id="ecashNoteQR"/);
  assert.match(html, /data-action="copy-ecash-note"/);
  assert.match(html, /This note is money/);
  assert.match(html, /Until a wallet collects a note, you can cancel it/);
  assert.match(html, /Copy\+paste or scan the &quot;note&quot; \(long string of text\) and paste it in the account\/wallet you want to deposit it\. /);
  assert.match(html, /data-action="refresh-cashout">Back to account/);
});

test('whatever the server sends is escaped', () => {
  const evil = '"><img src=x onerror=alert(1)>';
  assert.doesNotMatch(ecashNoteHTML({ amountGrains: 1000, note: evil }, evil), /<img/);
  assert.doesNotMatch(cashoutHTML(ecashOnly({ ecash: { ...ecash, notes: [{ requestId: evil, status: 'ready', amountGrains: 1000, note: 'x' }] } })), /<img/);
});

test('a ready note can be cancelled from the list and from the note screen, which say what cancelling does and costs', () => {
  const notes = [
    { requestId: 'req-ready', status: 'ready', amountGrains: 30000, note: NOTE },
    { requestId: 'req-cancelling', status: 'cancelling', amountGrains: 5000, note: null },
  ];
  const list = ecashNotesHTML({ notes });
  assert.match(list, /data-action="cancel-ecash-note" data-request="req-ready" title="The note stops working and the amount returns to your balance">Cancel</);
  assert.doesNotMatch(list + ecashNoteHTML({ requestId: 'req-ready', amountGrains: 30000, note: NOTE }, 'testnet', { swapFeeGrains: 1 }), /destroy/i);
  assert.equal((list.match(/cancel-ecash-note/g) || []).length, 1, 'only a ready note can be cancelled');
  assert.match(list, /Being cancelled/);
  const screen = ecashNoteHTML({ requestId: 'req-ready', amountGrains: 30000, note: NOTE }, 'testnet', { swapFeeGrains: 1 });
  assert.match(screen, /data-action="cancel-ecash-note" data-request="req-ready">Cancel withdrawal</);
  assert.match(screen, /the note stops working for anyone who has it, and the amount returns to your balance less 2\sgr in mint fees\./);
  assert.match(screen, /1\sgr processing fee - takes 2-3 seconds\./);
  const withFee = cashoutHTML(ecashOnly({ ecash: { ...ecash, swapFeeGrains: 1 } }));
  assert.match(withFee, /deposit it\. 1\sgr processing fee - takes 2-3 seconds\./);
  assert.doesNotMatch(withFee, /No fee/);
  assert.match(cashoutHTML(ecashOnly({ ecash: { ...ecash, swapFeeGrains: 3 } })), /deposit it\. 3\sgr processing fee - takes/, 'the fee is the mint\'s own, whatever it is');
  // Where the house puts the mint's fee inside the note, the player is told they get the full amount.
  const covered = cashoutHTML(ecashOnly({ ecash: { ...ecash, swapFeeGrains: 1, coversCollectFee: true } }));
  assert.match(covered, /deposit it\. No fee - takes 2-3 seconds\./);
  assert.doesNotMatch(covered, /processing fee/);
  const coveredNote = ecashNoteHTML({ requestId: 'req-ready', amountGrains: 30000, collectFeeGrains: 1, note: NOTE }, 'mainnet', { swapFeeGrains: 1 });
  assert.match(coveredNote, /The note holds 1\sgr extra to pay the mint's import fee, so your wallet receives the full 30,000\sgr/);
  assert.doesNotMatch(coveredNote, /processing fee/);
});

test('the waiting screen says how many payments are in front, then goes back to the working line', () => {
  const { ecashQueueText } = require('./wallet-ui');
  const working = 'Preparing your ecash. This takes a few seconds…';
  assert.match(ecashQueueText(1, working), /^You are in line: 1 payment is ahead of yours\..*as soon as it is done\.$/);
  assert.match(ecashQueueText(3, working), /^You are in line: 3 payments are ahead of yours\..*as soon as they are done\.$/);
  for (const turn of [0, -1, 1.5, null, undefined, 'soon']) assert.equal(ecashQueueText(turn, working), working);
});

test('the account panel says how to reach a person', () => {
  const html = cashoutHTML(both());
  assert.match(html, /Questions about your account\? Email <a href="mailto:support@satoshistacks\.com">support@satoshistacks\.com<\/a>/);
  assert.match(html, /<a href="https:\/\/njump\.me\/npub1w5mza8rfd2wfpu2pjlfcucf6kck4z6n0eduj7mk4mqe47jfvjnlszjt3tg" target="_blank" rel="noopener noreferrer">Hootie on Nostr<\/a>/);
});

test('a withdrawal waiting for ecash is labelled, can be cancelled, and the form offers only what the site can pay', () => {
  const list = ecashNotesHTML({ notes: [{ requestId: 'req-waiting', status: 'waiting', amountGrains: 40000, note: null }] });
  assert.match(list, /Waiting: the site is short of ecash right now/);
  assert.match(list, /data-action="cancel-ecash-note" data-request="req-waiting"[^>]*>Cancel</);
  const capped = cashoutHTML(ecashOnly({ ecash: { ...ecash, payableGrains: 120000 } }));
  assert.match(capped, /The site can pay up to 120,000\sgr as ecash right now\./);
  assert.match(capped, /id="ecashWithdrawalAmount"[^>]*max="120000"[^>]*value="120000"/);
  const none = cashoutHTML(ecashOnly({ ecash: { ...ecash, payableGrains: 0 } }));
  assert.match(none, /The site cannot pay ecash withdrawals right now/);
  assert.doesNotMatch(none, /confirm-ecash-cashout/);
  assert.doesNotMatch(cashoutHTML(ecashOnly()), /can pay up to/, 'said only when it is less than the balance');
});
