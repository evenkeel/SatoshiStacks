'use strict';
/**
 * Whether the site is open, or closed behind the "under construction" screen.
 *
 * The owner flips it from the admin page; it survives restarts. While closed,
 * every page address shows the construction screen and nobody can take a seat
 * or buy in. The cashier's own work (crediting deposits, finishing payments
 * already sent) carries on, so nothing in flight is lost.
 *
 * There is a setting in between, "friends": the front door (the bare site
 * address) keeps the construction screen, while the table addresses work for
 * whoever has been given the link. It is not a lock: a table address is not a
 * secret, so anyone who knows it can come in.
 */
const db = require('../database');

db.db.exec(`CREATE TABLE IF NOT EXISTS site_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
)`);

const read = () => db.db.prepare("SELECT value, updated_at FROM site_state WHERE key='closed'").get() || null;
let row = read();
const listeners = new Set();

const STORED = { open: '0', closed: '1', friends: 'friends' };
const MODES = Object.keys(STORED);
const mode = () => MODES.find(name => STORED[name] === row?.value) || 'open';
const isClosed = () => mode() === 'closed';
// The bare site address shows the construction screen unless the site is fully open.
const frontDoorClosed = () => mode() !== 'open';
const since = () => (row ? row.updated_at * 1000 : null);
const setClosed = closed => setMode(closed ? 'closed' : 'open');
function setMode(next) {
  if (!MODES.includes(next)) throw new Error(`Unknown site setting: ${next}`);
  const value = STORED[next];
  if ((row?.value ?? '0') === value) return false;
  db.db.prepare(`INSERT INTO site_state(key,value,updated_at) VALUES('closed',?,strftime('%s','now'))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`).run(value);
  row = read();
  for (const listener of listeners) { try { listener(isClosed()); } catch (error) { console.error('[Site] listener failed:', error.message); } }
  return true;
}
// What an open page compares with the version it was loaded as. Closing the
// site changes it, so open pages reload and land on the construction screen.
const pageVersion = release => (isClosed() ? `${release}-closed` : release);
const onChange = listener => { listeners.add(listener); };

module.exports = { isClosed, setClosed, mode, setMode, MODES, frontDoorClosed, since, pageVersion, onChange, CLOSED_MESSAGE: 'The table is closed while we build. Come back soon!' };
