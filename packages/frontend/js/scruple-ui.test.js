'use strict';
// The Scruple account screens: amounts in grains, an on-chain deposit address,
// and an address-and-amount withdrawal form. No bitcoin wording or symbols.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const amounts = require('./amounts');
const {cashoutHTML, depositHTML, incomingHTML} = require('./wallet-ui');

const address = 'xsl1p' + 'q'.repeat(58);
const scruple = {network:'mainnet', depositAddress:address, depositConfirmations:2, minDepositGrains:5000, incoming:[],
  withdrawalFeeGrains:1000, minWithdrawalGrains:10000, maxWithdrawalGrains:10000000, withdrawalConfirmations:2};
const words = html => html.replace(/<[^>]*>/g, ' '); // what the player reads, without markup
const ready = {rail:'scruple', currency:'grains', realMoney:true, lightningStatus:'ready', depositsEnabled:true, withdrawalsEnabled:true,
  userId:'ab'.repeat(32), availableSats:150000, tableStackSats:0, payments:[], transfers:[], scruple};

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

test('the Scruple account view offers deposit, buy-in and an address withdrawal', () => {
  const html = cashoutHTML(ready);
  assert.match(html, /150,000\sgr/);
  assert.match(html, /0\.0015\sXSL/);
  assert.match(html, /data-action="account-deposit"[^>]*>Deposit Scruple/);
  assert.match(html, /data-action="account-buyin"/);
  assert.match(html, /id="scrupleAddress"[^>]*placeholder="xsl1…"/);
  assert.match(html, /id="withdrawalAmount"[^>]*wallet-grains-input[^>]*min="10000"[^>]*max="150000"/);
  assert.match(html, /network fee of 1,000\sgr/);
  assert.match(html, /data-action="confirm-scruple-cashout"/);
  assert.doesNotMatch(words(html), /₿|bitcoin|Lightning|invoice|sats/i);
  assert.doesNotMatch(html, /confirm-cashout"|confirm-pasted-cashout/, 'Lightning withdrawal buttons never appear');
});

test('withdrawals are capped by the per-payment limit and hidden below the minimum', () => {
  assert.match(cashoutHTML({...ready, availableSats:50000000}), /max="10000000"/);
  const small = cashoutHTML({...ready, availableSats:9000});
  assert.doesNotMatch(small, /confirm-scruple-cashout/);
  assert.match(small, /smallest withdrawal is 10,000\sgr/);
  const empty = cashoutHTML({...ready, availableSats:0});
  assert.doesNotMatch(empty, /confirm-scruple-cashout|account-buyin/);
  assert.match(empty, /No funds are available to withdraw/);
});

test('a paused cashier offers no deposit or withdrawal', () => {
  const html = cashoutHTML({...ready, depositsEnabled:false, withdrawalsEnabled:false});
  assert.match(html, /data-action="account-deposit" disabled/);
  assert.match(html, /New deposits are paused/);
  assert.doesNotMatch(html, /confirm-scruple-cashout/);
  assert.match(html, /Withdrawals are temporarily unavailable/);
});

test('a seated player is told to return the stack first', () => {
  const html = cashoutHTML({...ready, seated:true, canReturnStack:true, tableStackSats:100000, availableSats:50000});
  assert.match(html, /<li><span>At this table<\/span><span>100,000\sgr<\/span><\/li>/);
  assert.match(html, /Return your stack to your account before withdrawing it/);
  assert.match(html, /data-action="return-table-stack"/);
  assert.doesNotMatch(html, /data-action="account-buyin"/);
});

test('withdrawals in progress show their amount, state and transaction id', () => {
  const txid = 'c'.repeat(64);
  const html = cashoutHTML({...ready, availableSats:0, pendingWithdrawalSats:149000,
    payments:[{amount_sats:149000, status:'in_flight', txid, address, netGrains:148000, feeGrains:1000}]});
  assert.match(html, /149,000\sgr is on its way out/);
  assert.match(html, new RegExp(`title="${txid}"`));
  assert.doesNotMatch(html, /confirm-scruple-cashout/, 'nothing left to withdraw');
});

test('server text is escaped in the Scruple views', () => {
  const evil = '<img src=x onerror=alert(1)>';
  assert.doesNotMatch(cashoutHTML({...ready, error:evil}), /<img/);
  assert.doesNotMatch(depositHTML({...scruple, depositAddress:evil, network:evil}), /<img/);
  assert.doesNotMatch(cashoutHTML({...ready, payments:[{amount_sats:1, status:evil, txid:evil}]}), /<img/);
});

test('the deposit screen shows the personal address, the wait and the network warning', () => {
  const html = depositHTML(scruple, 20000);
  assert.ok(html.includes(address));
  assert.match(html, /You need 20,000\sgr more for that buy-in/);
  assert.match(html, /credited after 2 confirmations, about 10 minutes/);
  assert.match(html, /Smallest deposit: 5,000\sgr/);
  assert.match(html, /Send only Scruple on the mainnet network/);
  assert.match(html, /data-action="copy-scruple-address"/);
  assert.doesNotMatch(words(html), /₿|bitcoin|Lightning|invoice/i);
});

test('deposits still confirming are listed with their progress', () => {
  const html = incomingHTML({...scruple, incoming:[{amountGrains:250000, confirmations:1, required:2}]});
  assert.match(html, /Deposits on their way/);
  assert.match(html, /250,000\sgr/);
  assert.match(html, /1 of 2 confirmations/);
  assert.equal(incomingHTML(scruple), '');
});

test('fast deposits are explained, and a payment about to be credited says so', () => {
  const html = depositHTML({...scruple, instantDepositMaxGrains: 200000}, 0);
  assert.match(html, /Deposits up to 200,000\sgr are credited within seconds/);
  assert.match(html, /Larger ones are credited after 2 confirmations/);
  assert.doesNotMatch(depositHTML(scruple, 0), /within seconds/);
  const waiting = incomingHTML({...scruple, incoming:[{amountGrains:50000, confirmations:0, required:2, instant:true}, {amountGrains:900000, confirmations:0, required:2, instant:false}]});
  assert.match(waiting, /arriving, a few seconds/);
  assert.match(waiting, /0 of 2 confirmations/);
});

test('when every deposit is instant the screen says so, and when it can be withdrawn', () => {
  const html = depositHTML({...scruple, instantDepositMaxGrains: 10000000, instantDepositsAll: true}, 0);
  assert.match(html, /credited within seconds of being sent, and you can play right away/);
  assert.match(html, /Withdrawing it becomes possible once it has 2 confirmations, about 10 minutes/);
  assert.doesNotMatch(html, /Larger ones/);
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
  for (const html of [cashoutHTML({ ...ready, account }), depositHTML({ ...scruple, account }, 0)]) {
    assert.match(html, /Signed in as/);
    assert.match(html, /wallet-identity-name">Allen</);
    assert.match(html, /allen@satoshistacks\.com/);
    assert.match(html, /npub1qqqqqqqq…wxyz2345/, 'the start and end of the npub, the way people recognise theirs');
    assert.ok(html.includes(`title="${account.npub}"`), 'the whole npub is there to check');
  }
  // On the deposit screen it comes before the address, and the text ties the two together.
  const deposit = depositHTML({ ...scruple, account }, 0);
  assert.ok(deposit.indexOf('Signed in as') < deposit.indexOf('scrupleDepositAddress'));
  assert.match(deposit, /credited to the account shown above/);
  // An account with no name still shows its npub; a hostile name cannot inject markup.
  assert.match(depositHTML({ ...scruple, account: { npub: account.npub, name: null, nip05: null } }, 0), /Signed in as[\s\S]*npub1qqqqqqqq…wxyz2345/);
  assert.doesNotMatch(depositHTML({ ...scruple, account: { ...account, name: '<img src=x onerror=alert(1)>' } }, 0), /<img/);
  assert.doesNotMatch(depositHTML({ ...scruple, account: { npub: '"><script>x</script>', name: 'A' } }, 0), /<script>/);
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
  // Opening the account and both withdrawal buttons say why they cannot go ahead.
  for (const name of ['async function startCashout()', 'async function confirmCashout(usePastedInvoice=false)', 'async function confirmScrupleCashout()']) {
    const body = app.slice(app.indexOf(name), app.indexOf(name) + 260);
    assert.match(body, /const blocked = walletBlockedReason\(\);\s+if \(blocked\) \{ showToast\(blocked\); return; \}/, name);
  }
});

test('the account is one short column with Withdraw and History folded away; the deposit screen is in columns, and a dialog is centred on the table without leaving the window', () => {
  const { cashoutHTML, depositHTML } = require('./wallet-ui');
  const state = { rail: 'scruple', lightningStatus: 'ready', availableSats: 311112, tableStackSats: 100000, seated: true, canReturnStack: true,
    depositsEnabled: true, withdrawalsEnabled: true, userId: 'ab'.repeat(32), account: { npub: 'npub1' + 'q'.repeat(58), name: 'Allen', pubkey: 'ab'.repeat(32) },
    payments: [], transfers: [{ kind: 'deposit', amount_sats: 500000 }], scruple: { network: 'mainnet', withdrawalFeeGrains: 1000, minWithdrawalGrains: 10000 } };
  const html = cashoutHTML(state);
  assert.match(html, /^<div class="wallet-account"><p class="wallet-amount wallet-balance-card">Available account balance/);
  assert.doesNotMatch(html, /class="wallet-wide/, 'the account is a compact dialog, not a wide one');
  const [top, rest] = html.split('<details class="wallet-fold" id="walletWithdraw">');
  assert.match(top, /Available account balance[\s\S]*Signed in as[\s\S]*Deposit Scruple[\s\S]*Return table stack to account/);
  assert.doesNotMatch(top, /Account activity|scrupleAddress|Scruple payments are connected/, 'history and the withdrawal form are not on show');
  const [withdraw, after] = rest.split('<details class="wallet-fold" id="walletHistory">');
  assert.match(withdraw, /^<summary>Withdraw<\/summary>[\s\S]*id="scrupleAddress"[\s\S]*id="withdrawalAmount"[\s\S]*data-action="confirm-scruple-cashout"[\s\S]*<\/details>$/);
  const [history, foot] = after.split('</details>');
  assert.match(history, /^<summary>History<\/summary>[\s\S]*Account activity[\s\S]*Deposit/);
  // The disclaimer closes the account page, word for word.
  assert.match(foot, /Satoshi Stacks is completely vibe coded\. There are likely bugs\. Do not deposit Scruple that you can't afford to lose\. Do not buy Scruple\. Mine it\.<\/p><button class="login-back-btn" data-action="refresh-cashout">Refresh balance<\/button><\/div><\/div>$/);
  // With nothing at a table and nothing pending, the funds summary is left out.
  assert.doesNotMatch(cashoutHTML({ ...state, seated: false, tableStackSats: 0 }), /Funds summary|Pending withdrawals/);
  assert.equal((html.match(/id="withdrawalAmount"/g) || []).length, 1);
  const deposit = depositHTML({ depositAddress: 'xsl1' + 'q'.repeat(58), network: 'mainnet', instantDepositsAll: true, account: state.account }, 0);
  assert.match(deposit, /^<div class="wallet-wide wallet-wide-deposit"><section class="wallet-col">[\s\S]*Signed in as[\s\S]*<\/section><section class="wallet-col wallet-col-qr"><div class="wallet-qr" id="scrupleDepositQR"><\/div>[\s\S]*Copy address<\/button><\/section><section class="wallet-col wallet-col-notes">[\s\S]*Back to account<\/button><\/section><\/div>$/);

  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.match(app, /classList\.toggle\('wide', bodyHtml\.includes\('class="wallet-wide'\)\)/);
  // A background refresh keeps an opened fold open, and a click on the dimmed
  // area outside the account or profile dialog closes it.
  assert.match(app, /querySelectorAll\('details\[id\]\[open\]'\)/);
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
