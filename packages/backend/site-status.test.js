'use strict';
// The owner's "closed for construction" switch: what it stores, what the
// server serves while it is on, and who may flip it.
Object.assign(process.env, {
  SATOSHISTACKS_DB_PATH: ':memory:',
  SCRUPLE_ENABLED: 'true', REALMONEY_ENABLED: 'false', SCRUPLE_NETWORK: 'devnet',
  SCRUPLE_COOKIE_FILE: '/nonexistent/.cookie', SCRUPLE_WALLET_PATH: '/nonexistent/wallet.json', SCRUPLE_TELLER_PATH: '/nonexistent/scruple-teller',
  CORS_ORIGIN: 'http://localhost:3001', ADMIN_TOKEN: 'test-admin-token-for-site-status',
});
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const db = require('./database');
const siteStatus = require('./services/site-status');
const adminRoutes = require('./routes/admin');

let server, origin;
const games = new Map();
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRoutes);
  adminRoutes.setGames(games);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));
const admin = (method, body, token = process.env.ADMIN_TOKEN) => fetch(`${origin}/api/admin/site`, {
  method, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Admin-Token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
}).then(async r => ({ status: r.status, data: await r.json().catch(() => null) }));

test('the site starts open, and the switch is stored so it survives a restart', () => {
  assert.equal(siteStatus.isClosed(), false);
  assert.equal(siteStatus.pageVersion('abc123'), 'abc123');
  const heard = [];
  siteStatus.onChange(closed => heard.push(closed));
  assert.equal(siteStatus.setClosed(true), true);
  assert.equal(siteStatus.setClosed(true), false, 'closing twice changes nothing');
  assert.equal(siteStatus.isClosed(), true);
  assert.equal(db.db.prepare("SELECT value FROM site_state WHERE key='closed'").get().value, '1');
  assert.equal(siteStatus.pageVersion('abc123'), 'abc123-closed', 'open pages see a different version and reload');
  assert.ok(Math.abs(siteStatus.since() - Date.now()) < 5000);
  assert.equal(siteStatus.setClosed(false), true);
  assert.equal(siteStatus.isClosed(), false);
  assert.equal(db.db.prepare("SELECT value FROM site_state WHERE key='closed'").get().value, '0');
  assert.deepEqual(heard, [true, false], 'listeners hear each real change once');
});

test('only the admin can flip the switch, and not while anyone is seated', async () => {
  assert.equal((await admin('GET', undefined, null)).status, 401);
  assert.equal((await admin('POST', { closed: true }, 'wrong-token')).status, 401);
  assert.equal(siteStatus.isClosed(), false);
  assert.deepEqual((await admin('GET')).data, { success: true, closed: false, mode: 'open', since: siteStatus.since(), seatedPlayers: 0 });
  assert.equal((await admin('POST', { closed: 'yes' })).status, 400);
  assert.equal((await admin('POST', {})).status, 400);
  // Someone is at the table: their chips are there, so the site stays open.
  games.set('silo1m', { players: [null, { userId: 'alice', stack: 500000 }, null] });
  const refused = await admin('POST', { closed: true });
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, /Players are seated/);
  assert.equal(siteStatus.isClosed(), false);
  games.set('silo1m', { players: [null, null, null] });
  const closed = await admin('POST', { closed: true });
  assert.deepEqual([closed.status, closed.data.closed, closed.data.changed], [200, true, true]);
  assert.equal(siteStatus.isClosed(), true);
  // Reopening is always allowed.
  const reopened = await admin('POST', { closed: false });
  assert.deepEqual([reopened.status, reopened.data.closed, reopened.data.changed], [200, false, true]);
  assert.equal(siteStatus.isClosed(), false);
});

test('while closed every page address shows the construction screen and nobody can sit down', () => {
  const server = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  // Every page address is covered, ahead of the redirect, the static files and the table pages.
  assert.match(server, /const pageAddresses = new Set\(\['\/', '\/index\.html',\s+\.\.\.Object\.values\(config\.TABLE_CONFIGS\)\.map\(t => t\.route\), \.\.\.Object\.values\(config\.RETIRED_TABLES\)\.map\(t => t\.route\)\]\);/);
  const guard = server.indexOf('app.get([...pageAddresses]');
  assert.ok(guard > 0 && guard < server.indexOf('app.use(express.static(frontendDir));') && guard < server.indexOf('TABLE_ROUTES.forEach(route =>'));
  assert.match(server.slice(guard, guard + 260), /if \(!siteStatus\.isClosed\(\)\) return next\(\);\s+res\.set\('Cache-Control', 'no-store'\);\s+res\.type\('html'\)\.send\(constructionPage\);/);
  assert.match(server, /app\.get\('\/api\/site-status', \(req, res\) => \{\s+res\.set\('Cache-Control', 'no-store'\);\s+res\.json\(\{ open: !siteStatus\.isClosed\(\), frontDoorOpen: !siteStatus\.frontDoorClosed\(\) \}\);/);
  assert.match(server, /siteStatus\.onChange\(\(\) => io\.emit\('server-version', \{ version: siteStatus\.pageVersion\(config\.RELEASE_VERSION\) \}\)\);/);
  const sockets = fs.readFileSync(require.resolve('./socket-handlers.js'), 'utf8');
  assert.match(sockets, /socket\.emit\('server-version', \{ version: siteStatus\.pageVersion\(config\.RELEASE_VERSION\) \}\);/);
  assert.match(sockets, /if \(siteStatus\.isClosed\(\) && playEvents\.has\(event\)\) \{\s+socket\.emit\('error', \{ message: siteStatus\.CLOSED_MESSAGE \}\);\s+return;/);
  for (const event of ['join-table', 'buyin-request', 'rebuy', 'action', 'join-waitlist']) assert.ok(sockets.includes(`'${event}'`) && /const playEvents = new Set\(\[[^\]]*\]\)/.test(sockets.replace(/\n/g, ' ')), event);
});

test('friends only: the front door keeps the screen, the table addresses work, and it survives a restart', async () => {
  assert.equal(siteStatus.mode(), 'open');
  assert.equal(siteStatus.frontDoorClosed(), false);
  const set = await admin('POST', { mode: 'friends' });
  assert.deepEqual([set.status, set.data.closed, set.data.mode, set.data.changed], [200, false, 'friends', true]);
  assert.equal(siteStatus.isClosed(), false, 'play is allowed');
  assert.equal(siteStatus.frontDoorClosed(), true, 'the bare address shows the screen');
  assert.equal(siteStatus.pageVersion('abc123'), 'abc123', 'a table page that is open stays open');
  assert.equal(db.db.prepare("SELECT value FROM site_state WHERE key='closed'").get().value, 'friends');
  assert.equal((await admin('GET')).data.mode, 'friends');
  assert.equal((await admin('POST', { mode: 'friends' })).data.changed, false);
  assert.equal((await admin('POST', { mode: 'party' })).status, 400);
  assert.equal(siteStatus.mode(), 'friends');
  // Friends may be seated when it is set; closing still waits for an empty table.
  games.set('silo1m', { players: [null, { userId: 'alice', stack: 500000 }, null] });
  assert.equal((await admin('POST', { mode: 'closed' })).status, 409);
  assert.equal((await admin('POST', { closed: true })).status, 409);
  assert.equal(siteStatus.mode(), 'friends');
  games.set('silo1m', { players: [null, null, null] });
  assert.equal((await admin('POST', { mode: 'closed' })).data.mode, 'closed');
  assert.deepEqual([siteStatus.isClosed(), siteStatus.frontDoorClosed()], [true, true]);
  assert.equal((await admin('POST', { mode: 'friends' })).data.mode, 'friends');
  assert.equal((await admin('POST', { closed: false })).data.mode, 'open', 'the plain switch still opens everything');
  assert.deepEqual([siteStatus.isClosed(), siteStatus.frontDoorClosed()], [false, false]);
  assert.throws(() => siteStatus.setMode('party'), /Unknown site setting/);
  // The server: the front door is guarded on its own, ahead of the redirect to the table.
  const server = fs.readFileSync(require.resolve('./server.js'), 'utf8');
  const door = server.indexOf("app.get(['/', '/index.html'], (req, res, next) => {");
  assert.ok(door > 0 && door < server.indexOf("res.redirect(302, config.TABLE_CONFIGS[config.DEFAULT_TABLE].route)") && door < server.indexOf('app.use(express.static(frontendDir));'));
  assert.match(server.slice(door, door + 240), /if \(!siteStatus\.frontDoorClosed\(\)\) return next\(\);\s+res\.set\('Cache-Control', 'no-store'\);\s+res\.type\('html'\)\.send\(constructionPage\);/);
  // Nginx must hand the bare address to the app, or everyone is sent past the screen.
  const goLive = fs.readFileSync(path.join(__dirname, '..', '..', 'deployment', 'scruple-go-live.sh'), 'utf8');
  assert.match(goLive, /home page block was not handed to the app/);
  assert.match(goLive, /"return 302 \/;"/);
  const admin2 = fs.readFileSync(path.join(__dirname, 'admin-dashboard.js'), 'utf8');
  assert.match(admin2, /data-action="site-friends"/);
  assert.match(admin2, /else if \(action === 'site-friends'\) setSiteClosed\(false, true\);/);
});

test('the construction screen says what is happening, in files the site is allowed to load', () => {
  const frontend = path.join(__dirname, '..', 'frontend');
  const page = fs.readFileSync(path.join(frontend, 'under-construction.html'), 'utf8');
  assert.match(page, /<h1 id="headline">Under construction<\/h1>/);
  assert.match(page, /We're wiring <strong>ecash<\/strong> into the table\./);
  assert.match(page, /<p class="soon">Come back soon!<\/p>/);
  assert.match(page, /href="mailto:support@satoshistacks\.com"/, 'a way to reach a person');
  assert.match(page, /Hootie on Nostr \(hootie@satoshistacks\.com\)/);
  assert.match(page, /class="tape tape-1"[^>]*aria-hidden="true"/);
  assert.match(page, /<meta name="robots" content="noindex">/);
  assert.match(page, /<title>Under construction – Satoshi Stacks<\/title>/);
  // The content policy allows scripts from the site only: nothing inline, no handlers.
  assert.deepEqual(page.match(/<script[^>]*>/g), ['<script src="/js/under-construction.js?v=2" defer>']);
  assert.doesNotMatch(page, /\son[a-z]+=|javascript:/i);
  assert.doesNotMatch(page, /https?:\/\//, 'nothing is loaded from another site');
  for (const file of page.match(/(?:src|href)="\/[^"?]+|url\('\/[^'?]+/g).map(m => m.replace(/^.*["'(]\//, ''))) {
    assert.ok(fs.existsSync(path.join(frontend, file)), `${file} exists`);
  }
  const script = fs.readFileSync(path.join(frontend, 'js', 'under-construction.js'), 'utf8');
  assert.match(script, /fetch\('\/api\/site-status', \{ cache: 'no-store' \}\)/);
  assert.match(script, /status\.open === true && \(!frontDoor \|\| status\.frontDoorOpen === true\)\) window\.location\.replace\(window\.location\.pathname\)/);
  // The admin page carries the switch.
  const admin = fs.readFileSync(path.join(__dirname, 'admin-dashboard.js'), 'utf8');
  assert.match(admin, /data-action="site-open"/); assert.match(admin, /data-action="site-close"/);
  assert.match(admin, /else if \(action === 'site-close'\) setSiteClosed\(true\);\s+else if \(action === 'site-open'\) setSiteClosed\(false\);/);
});
