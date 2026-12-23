'use strict';
// The Scruple account screens: amounts in grains, ecash in and out, and no
// on-chain address or form anywhere. No bitcoin wording or symbols.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const amounts = require('./amounts');
const {cashoutHTML, ecashDepositHTML} = require('./wallet-ui');
const walletUI = require('./wallet-ui');

const scruple = {network:'mainnet', onchain:false};
const ecash = {depositsEnabled:true, withdrawalsEnabled:true, minDepositGrains:1000, minWithdrawalGrains:10000, maxWithdrawalGrains:10000000, swapFeeGrains:1, notes:[]};
const words = html => html.replace(/<[^>]*>/g, ' '); // what the player reads, without markup
const ready = {rail:'scruple', currency:'grains', realMoney:true, lightningStatus:'ready', depositsEnabled:true, withdrawalsEnabled:true,
  userId:'ab'.repeat(32), availableSats:150000, tableStackSats:0, payments:[], transfers:[], scruple, ecash};

test('grains are shown as "gr" and as whole coins, never with a bitcoin sign', () => {
  assert.equal(amounts.format(150000, 'grains'), '150,000\u00a0gr');
  assert.equal(amounts.format(0, 'grains'), '0\u00a0gr');
  assert.equal(amounts.format(9800, 'sats'), '₿ 9,800');
  assert.equal(amounts.coins(150000), '0.0015\u00a0XSL');
  assert.equal(amounts.coins(100000000), '1\u00a0XSL');
  assert.equal(amounts.coins(1234500000000), '12,345\u00a0XSL');
  assert.equal(amounts.coins(1), '0.00000001\u00a0XSL');
  assert.equal(amounts.coins(-5), '0\u00a0XSL');
  assert.equal(amounts.name('grains'), 'Scruple');
  assert.equal(amounts.name('sats'), 'bitcoin');
});

test('the Scruple account view offers Deposit and a green Withdraw side by side, both by ecash, and no buy-in', () => {
  const html = cashoutHTML(ready);
  assert.match(html, /150,000\sgr/);
  assert.match(html, /0\.0015\sXSL/);
  assert.match(html, /<div class="wallet-row wallet-actions"><button class="wallet-btn" data-action="account-deposit">Deposit ecash<\/button><button type="button" class="wallet-btn wallet-btn-withdraw" data-action="toggle-withdraw" aria-controls="walletWithdraw" aria-expanded="false">Withdraw<\/button><\/div>/);
  assert.doesNotMatch(html, /account-buyin|Buy in at this table|Buy back in/, 'buying in is done at the table, by choosing a seat');
  const css = fs.readFileSync(require.resolve('../interface.css'), 'utf8');
  assert.match(css, /:is\(\.wallet-btn\.wallet-btn-withdraw, #no-such-id\) \{ --cap: var\(--mint\); --cap-edge: var\(--mint-deep\);/, 'the Withdraw button is green');
  assert.match(css, /\.wallet-fold-form > summary \{ display: none; \}/, 'its form has no second heading');
  assert.match(html, /id="ecashWithdrawalAmount"[^>]*wallet-grains-input[^>]*min="10000"[^>]*max="150000"/);
  assert.match(html, /data-action="confirm-ecash-cashout"/);
  assert.doesNotMatch(words(html), /₿|bitcoin|Lightning|invoice|sats/i);
  assert.doesNotMatch(html, /confirm-cashout"|confirm-pasted-cashout/, 'Lightning withdrawal buttons never appear');
});

test('withdrawals are capped by the per-payment limit and hidden below the minimum', () => {
  assert.match(cashoutHTML({...ready, availableSats:50000000}), /max="10000000"/);
  const small = cashoutHTML({...ready, availableSats:9000});
  assert.doesNotMatch(small, /confirm-ecash-cashout/);
  assert.match(small, /smallest ecash withdrawal is 10,000\sgr/);
  const empty = cashoutHTML({...ready, availableSats:0});
  assert.doesNotMatch(empty, /confirm-ecash-cashout|account-buyin/);
  assert.match(empty, /No funds are available to withdraw/);
});

test('a paused cashier offers no deposit or withdrawal', () => {
  const html = cashoutHTML({...ready, ecash:{...ecash, depositsEnabled:false, withdrawalsEnabled:false}});
  assert.match(html, /data-action="account-deposit" disabled/);
  assert.match(html, /New deposits are paused/);
  assert.doesNotMatch(html, /confirm-ecash-cashout/);
  assert.match(html, /Ecash withdrawals are paused right now/);
  // A site whose ecash is not switched on at all has no way in or out, and says so.
  const none = cashoutHTML({...ready, ecash:undefined});
  assert.match(none, /data-action="account-deposit" disabled/);
  assert.doesNotMatch(none, /confirm-/);
  assert.match(none, /Withdrawals are temporarily unavailable/);
});

test('a seated player is told to return the stack first', () => {
  const html = cashoutHTML({...ready, seated:true, canReturnStack:true, tableStackSats:100000, availableSats:50000});
  assert.match(html, /<li><span>At this table<\/span><span>100,000\sgr<\/span><\/li>/);
  assert.match(html, /Return your stack to your account before withdrawing it/);
  assert.match(html, /data-action="return-table-stack"/);
  assert.doesNotMatch(html, /data-action="account-buyin"/);
});

test('a payment sent on-chain before ecash became the only rail is still shown, as history', () => {
  const txid = 'c'.repeat(64);
  const html = cashoutHTML({...ready, availableSats:0, pendingWithdrawalSats:149000,
    payments:[{amount_sats:149000, status:'in_flight', txid, netGrains:148000, feeGrains:1000}]});
  assert.match(html, /149,000\sgr is on its way out in an earlier payment/);
  assert.match(html, /Earlier on-chain withdrawals/);
  assert.match(html, new RegExp(`title="${txid}"`));
  assert.doesNotMatch(html, /confirm-/, 'nothing left to withdraw');
});

test('server text is escaped in the Scruple views', () => {
  const evil = '<img src=x onerror=alert(1)>';
  assert.doesNotMatch(cashoutHTML({...ready, error:evil}), /<img/);
  assert.doesNotMatch(ecashDepositHTML({...ready, scruple:{...scruple, network:evil}}, 0), /<img/);
  assert.doesNotMatch(cashoutHTML({...ready, payments:[{amount_sats:1, status:evil, txid:evil}]}), /<img/);
});

test('there is no on-chain deposit address, withdrawal form or tab anywhere in the Scruple screens', () => {
  assert.deepEqual(Object.keys(walletUI).sort(), ['cashoutHTML', 'ecashDepositHTML', 'ecashNoteHTML', 'ecashNotesHTML', 'ecashQueueText', 'identityHTML']);
  for (const html of [cashoutHTML(ready), cashoutHTML({...ready, scruple:{...scruple, onchain:true, depositAddress:'xsl1p' + 'q'.repeat(58)}}), ecashDepositHTML(ready, 0)]) {
    assert.doesNotMatch(html, /wallet-tabs|scrupleAddress|confirm-scruple-cashout|copy-scruple-address|Deposit Scruple|xsl1p|network fee|confirmations/);
  }
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.doesNotMatch(app, /confirmScrupleCashout|showScrupleDeposit|deposit-address|deposit-tab-|withdraw-tab-|depositTab|withdrawTab/);
});

test('the Scruple account view crosses out the old name', () => {
  const html = cashoutHTML(ready);
  assert.match(html, /<s class="brand-old">Satoshi<\/s><span class="brand-new">Scruple<\/span>Stacks holds this Scruple for you/);
});

test('the Lightning account view is unchanged when the rail is not Scruple', () => {
  const html = cashoutHTML({withdrawalsEnabled:true, availableSats:500});
  assert.match(html, /₿\s500/);
  assert.doesNotMatch(html, /Scruple|scrupleAddress/);
});

test('hand summaries use the table currency when one is given', () => {
  const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  const code = source.slice(source.indexOf('function summarizeHandResult('), source.indexOf('function addChatMessage('));
  const context = vm.createContext({});
  vm.runInContext(code, context);
  const grains = n => amounts.format(n, 'grains');
  assert.equal(context.summarizeHandResult('Seat 3: June (button) collected (1500)', grains), 'June won 1,500\u00a0gr — everyone else folded.');
  assert.equal(context.summarizeHandResult('Seat 3: June (button) collected (1500)'), 'June won ₿ 1,500 chips — everyone else folded.');
});

test('the browser tab keeps the original name and icon: no crossing out there', () => {
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.match(app, /const SITE_TITLE = 'Satoshi Stacks';/);
  assert.doesNotMatch(app, /\\u0335|\\u0336|struckOldName|~~Satoshi~~/);
  const server = fs.readFileSync(require.resolve('../../backend/server.js'), 'utf8');
  assert.doesNotMatch(server, /scruple-icon|<title>Scruple Stacks<\/title>/, 'the server leaves the tab icon and title alone');
  assert.match(server, /scruple-wordmark\.svg/, 'the logo on the page itself is still the crossed-out one');
  const page = fs.readFileSync(require.resolve('../index.html'), 'utf8');
  assert.match(page, /<title>Satoshi Stacks<\/title>/);
  assert.match(page, /rel="icon" href="\/img\/brand-icon\.svg/);
});

test('the account and deposit screens say plainly which account is signed in', () => {
  const account = { npub: 'npub1' + 'q'.repeat(20) + 'abcdefgh' + 'z'.repeat(22) + 'wxyz2345', name: 'Allen', nip05: 'allen@satoshistacks.com' };
  for (const html of [cashoutHTML({ ...ready, account }), ecashDepositHTML({ ...ready, account }, 0)]) {
    assert.match(html, /Signed in as/);
    assert.match(html, /wallet-identity-name">Allen</);
    assert.match(html, /allen@satoshistacks\.com/);
    assert.match(html, /npub1qqqqqqqq…wxyz2345/, 'the start and end of the npub, the way people recognise theirs');
    assert.ok(html.includes(`title="${account.npub}"`), 'the whole npub is there to check');
  }
  // On the deposit screen it comes before the box the note is pasted into.
  const deposit = ecashDepositHTML({ ...ready, account }, 0);
  assert.ok(deposit.indexOf('Signed in as') < deposit.indexOf('id="ecashNote"'));
  // An account with no name still shows its npub; a hostile name cannot inject markup.
  assert.match(ecashDepositHTML({ ...ready, account: { npub: account.npub, name: null, nip05: null } }, 0), /Signed in as[\s\S]*npub1qqqqqqqq…wxyz2345/);
  assert.doesNotMatch(ecashDepositHTML({ ...ready, account: { ...account, name: '<img src=x onerror=alert(1)>' } }, 0), /<img/);
  assert.doesNotMatch(ecashDepositHTML({ ...ready, account: { npub: '"><script>x</script>', name: 'A' } }, 0), /<script>/);
});

test('the signed-in box carries the player\'s picture, and only a safe one', () => {
  const { identityHTML } = require('./wallet-ui');
  const account = { npub: 'npub1' + 'q'.repeat(58), name: 'Allen', pubkey: 'ab'.repeat(32), picture: 'https://example.com/me.png' };
  const html = identityHTML(account);
  assert.match(html, /<span class="wallet-identity-avatar" data-avatar-seed="(ab){32}"><img class="avatar-photo" src="https:\/\/example\.com\/me\.png" alt="" referrerpolicy="no-referrer"><\/span>/);
  assert.ok(html.indexOf('wallet-identity-avatar') < html.indexOf('Signed in as'), 'the picture comes first');
  for (const picture of ['http://example.com/a.png', 'javascript:alert(1)', 'data:text/html,x', '"><script>x</script>', null]) {
    const out = identityHTML({ ...account, picture });
    assert.doesNotMatch(out, /<img|<script/, String(picture));
    assert.match(out, /data-avatar-seed="(ab){32}"/, 'the house avatar for the key stands in');
  }
  assert.equal(identityHTML(null, null), '', 'nothing to show when nobody is signed in');
});

test('pages are stamped with their version, never served stale, and told when the site moves on', () => {
  const server = fs.readFileSync(require.resolve('../../backend/server.js'), 'utf8');
  assert.match(server, /<meta name="app-version" content="\$\{config\.RELEASE_VERSION\}">/);
  assert.match(server, /res\.set\('Cache-Control', 'no-cache'\)/);
  const sockets = fs.readFileSync(require.resolve('../../backend/socket-handlers.js'), 'utf8');
  assert.match(sockets, /socket\.emit\('server-version', \{ version: siteStatus\.pageVersion\(config\.RELEASE_VERSION\) \}\)/);
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  const code = app.slice(app.indexOf('function handleServerVersion('), app.indexOf('function showUpdateNotice('));
  const seen = [];
  const context = vm.createContext({ knownServerVersion: 'aaa', showUpdateNotice: v => seen.push(v) });
  vm.runInContext(code, context);
  context.handleServerVersion('aaa'); context.handleServerVersion(undefined); context.handleServerVersion('');
  assert.deepEqual(seen, [], 'the same version, or no version, is not news');
  context.handleServerVersion('bbb'); context.handleServerVersion('bbb');
  assert.deepEqual(seen, ['bbb'], 'a new version is announced once');
});

test('a page reconnects by itself after the server closes the connection, and stops once it is back', () => {
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.match(app, /if \(reason === 'io server disconnect'\) reconnectAfterServerClose\(socket\);/);
  const code = app.slice(app.indexOf('function reconnectAfterServerClose('), app.indexOf('// ---- A newer version of the site than this page'));
  const timers = [];
  const target = { connected: false, attempts: 0, connect() { this.attempts++; if (this.attempts === 3) this.connected = true; } };
  const context = vm.createContext({ socket: target, setTimeout: (fn, ms) => timers.push([fn, ms]) });
  vm.runInContext(code, context);
  context.reconnectAfterServerClose(target);
  const delays = [];
  for (let i = 0; i < 10 && timers.length; i++) { const [fn, ms] = timers.shift(); delays.push(ms); fn(); }
  assert.equal(target.attempts, 3, 'keeps trying until connected, then stops');
  assert.deepEqual(delays, [1000, 2000, 4000, 8000], 'backs off; the last check finds it connected and schedules nothing more');
  // A socket that has since been replaced is left alone.
  const stale = { connected: false, attempts: 0, connect() { this.attempts++; } };
  context.reconnectAfterServerClose(stale);
  timers.shift()[0]();
  assert.equal(stale.attempts, 0);
  assert.equal(timers.length, 0);
});

test('a phone shows the signed-in picture in a corner of the table, and it opens the account', () => {
  const page = fs.readFileSync(require.resolve('../index.html'), 'utf8');
  assert.match(page, /<button type="button" id="mobileAccountAvatar" class="mobile-account-avatar" data-action="recover-funds" hidden><\/button>/);
  const css = fs.readFileSync(require.resolve('../interface.css'), 'utf8');
  assert.match(css, /\.mobile-account-avatar \{ display: none; \}/, 'not shown on a desktop, where the header carries it');
  assert.match(css, /body\.poker-app\.is-mobile \.mobile-account-avatar:not\(\[hidden\]\) \{\s*display: block; position: fixed;/);
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.match(app, /corner\.hidden = !myUserId;/, 'only for a signed-in player');
});

test('a money button never blames sign-in for a lost connection, and never does nothing', () => {
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.doesNotMatch(app, /Sign in and reconnect/);
  const code = app.slice(app.indexOf('function walletBlockedReason('), app.indexOf('async function fetchWalletState('));
  const run = (token, sock) => { const c = vm.createContext({ mySessionToken: token, socket: sock }); vm.runInContext(code, c); return c.walletBlockedReason(); };
  assert.equal(run('t', { connected: true }), null);
  assert.match(run(null, { connected: true }), /^Sign in to use your account/);
  let retried = 0;
  const lost = run('t', { connected: false, connect() { retried++; } });
  assert.match(lost, /^You are signed in, but the connection to the table was lost/);
  assert.equal(retried, 1, 'a lost connection is retried on the spot');
  assert.match(run('t', null), /connection to the table was lost/);
  // Opening the account and the withdrawal buttons say why they cannot go ahead.
  for (const name of ['async function startCashout()', 'async function confirmCashout(usePastedInvoice=false)', 'async function confirmEcashCashout()']) {
    const body = app.slice(app.indexOf(name), app.indexOf(name) + 260);
    assert.match(body, /const blocked = walletBlockedReason\(\);\s+if \(blocked\) \{ showToast\(blocked\); return; \}/, name);
  }
});

test('the account is one short column with Withdraw and History folded away, and a dialog is centred on the table without leaving the window', () => {
  const state = { rail: 'scruple', lightningStatus: 'ready', availableSats: 311112, tableStackSats: 100000, seated: true, canReturnStack: true,
    depositsEnabled: true, withdrawalsEnabled: true, userId: 'ab'.repeat(32), account: { npub: 'npub1' + 'q'.repeat(58), name: 'Allen', pubkey: 'ab'.repeat(32) },
    payments: [], transfers: [{ kind: 'deposit', amount_sats: 500000 }], scruple: { network: 'mainnet', onchain: false }, ecash: { ...ecash } };
  const html = cashoutHTML(state);
  assert.match(html, /^<div class="wallet-account"><p class="wallet-amount wallet-balance-card">Available account balance/);
  assert.doesNotMatch(html, /class="wallet-wide/, 'the account is a compact dialog, not a wide one');
  const [top, rest] = html.split('<details class="wallet-fold wallet-fold-form" id="walletWithdraw">');
  assert.match(top, /Available account balance[\s\S]*Signed in as[\s\S]*Deposit ecash[\s\S]*data-action="toggle-withdraw"[\s\S]*Return table stack to account/);
  assert.doesNotMatch(top, /Account activity|ecashWithdrawalAmount|payments are connected/, 'history and the withdrawal form are not on show');
  const [withdraw, after] = rest.split('<details class="wallet-fold" id="walletHistory">');
  assert.match(withdraw, /^<summary>Withdraw<\/summary>[\s\S]*id="ecashWithdrawalAmount"[\s\S]*data-action="confirm-ecash-cashout"[\s\S]*<\/details>$/);
  const [history, foot] = after.split('</details>');
  assert.match(history, /^<summary>History<\/summary>[\s\S]*Account activity[\s\S]*Deposit/);
  // The disclaimer closes the account page, word for word.
  assert.match(foot, /Satoshi Stacks is completely vibe coded\. There are likely bugs\. Do not deposit Scruple that you can't afford to lose\. Do not buy Scruple\. Mine it\.<\/p><button class="login-back-btn" data-action="refresh-cashout">Refresh balance<\/button><\/div><\/div>$/);
  // With nothing at a table and nothing pending, the funds summary is left out.
  assert.doesNotMatch(cashoutHTML({ ...state, seated: false, tableStackSats: 0 }), /Funds summary|Pending withdrawals/);
  assert.equal((html.match(/id="ecashWithdrawalAmount"/g) || []).length, 1);

  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.match(app, /classList\.toggle\('wide', bodyHtml\.includes\('class="wallet-wide'\)\)/);
  // A background refresh keeps an opened fold open, and a click on the dimmed
  // area outside the account or profile dialog closes it.
  assert.match(app, /querySelectorAll\('details\[id\]\[open\]'\)/);
  assert.match(app, /case 'toggle-withdraw': \{\s+const form = \$\('walletWithdraw'\);\s+if \(!form\) break;\s+form\.open = !form\.open;\s+syncWithdrawButton\(\);/);
  assert.match(app, /if \(e\.target !== pressed\) return;\s+if \(e\.target\.id === 'walletModal'\) closeWalletModal\(\);\s+else if \(e\.target\.id === 'profileOverlay'\) profileEditor\.close\(\);/);
  const code = app.slice(app.indexOf('function walletModalOffset('), app.indexOf('function centerWalletModalOverTable('));
  const context = vm.createContext({});
  vm.runInContext(code, context);
  const table = { left: 198, top: 64, width: 1043, height: 709 };              // centre 719.5, 418.5
  // A dialog the browser centred in the window moves to the table's centre.
  assert.deepEqual({ ...context.walletModalOffset({ left: 180, top: 122, width: 1080, height: 615 }, table, 1440, 860) }, { x: 0, y: -11 });
  // One that would not fit around that centre stops 12 pixels from the window's edge.
  assert.deepEqual({ ...context.walletModalOffset({ left: 16, top: 51, width: 968, height: 615 }, { left: 100, top: 40, width: 800, height: 512 }, 1000, 717) }, { x: 0, y: -39 });
  // And one taller than the window starts at the top margin instead of running off it.
  assert.deepEqual({ ...context.walletModalOffset({ left: 100, top: 16, width: 400, height: 900 }, table, 1440, 860) }, { x: 420, y: -4 });
});
