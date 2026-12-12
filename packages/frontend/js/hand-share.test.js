'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dialogHTML, buildEvent, resultHTML } = require('./hand-share');

const template = { content: 'Hand ID: SS-1\n*** HOLE CARDS ***\nDealt to Alice [As Ad]', tags: [['t', 'poker'], ['subject', 'Poker hand at Silo 1000']], maxComment: 280 };

test('the share dialog shows exactly what will be posted and says whose account posts it', () => {
  const html = dialogHTML(template);
  assert.match(html, /your own Nostr account/);
  assert.match(html, /shows your hole cards/);
  assert.match(html, /Dealt to Alice \[As Ad\]/);
  assert.match(html, /data-action="confirm-share-hand"/);
  assert.match(html, /maxlength="280"/);
  assert.match(html, /data-action="close-wallet"[^>]*>Cancel/);
});

test('player names in a hand cannot inject markup into the dialog', () => {
  const html = dialogHTML({ ...template, content: 'Dealt to <img src=x onerror=alert(1)> [As Ad]' });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
});

test('the note is the server\'s text and tags, with an optional comment in front', () => {
  assert.deepEqual(buildEvent(template, '', 1700000000), { kind: 1, created_at: 1700000000, tags: template.tags, content: template.content });
  assert.equal(buildEvent(template, '  Nice hand  ', 1).content, `Nice hand\n\n${template.content}`);
  assert.equal(buildEvent(template, '   ', 1).content, template.content, 'a blank comment adds nothing');
});

test('the result links to the note and never trusts an odd note id', () => {
  const ok = resultHTML({ published: 2, note: 'note1' + 'q'.repeat(58) });
  assert.match(ok, /2 relays accepted it/);
  assert.match(ok, /href="https:\/\/njump\.me\/note1q+"/);
  assert.match(ok, /rel="noopener noreferrer"/);
  assert.match(resultHTML({ published: 1, note: 'note1' + 'q'.repeat(58) }), /1 relay accepted it/);
  assert.doesNotMatch(resultHTML({ published: 1, note: '"><script>alert(1)</script>' }), /script|href/);
});

test('the page offers Share beside Copy, and no setting or code posts hands automatically', () => {
  const page = fs.readFileSync(require.resolve('../index.html'), 'utf8');
  assert.match(page, /id="histShare"/);
  assert.match(page, /js\/hand-share\.js/);
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  assert.match(app, /confirm-share-hand/);
  assert.doesNotMatch(app + page, /publishHandHistory|auto-?publish|autoShare/i);
});
