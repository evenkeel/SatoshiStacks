'use strict';
/**
 * Sharing one hand to Nostr, when the player chooses to.
 *
 * The server never posts hands on its own. A player who wants to share a hand
 * they played signs a note with their OWN Nostr key in the browser and sends it
 * here; this route checks it and passes it to the relays. The note is the
 * player's view of the hand: their own hole cards and whatever was shown.
 *
 *   GET  /api/my/hands/:handId/share   the exact text and tags to sign
 *   POST /api/my/hands/:handId/share   { signedEvent }
 *
 * What is accepted is deliberately narrow, so this cannot be used to push
 * arbitrary notes through the site: a finished hand the signed-in player took
 * part in, their own signature, exactly the text and tags given by GET, and at
 * most a short comment of their own in front.
 */
const { Router } = require('express');
const { verifyEvent } = require('nostr-tools/pure');
const { noteEncode } = require('nostr-tools/nip19');
const db = require('../database');
const config = require('../config');
const nostr = require('../services/nostr');
const { playerHistory } = require('../hand-history');

const HAND_ID = /^[A-Za-z0-9-]{1,80}$/;
const MAX_COMMENT = 280;
const SHARES_PER_MINUTE = 5;

// The note for one player's view of one finished hand, or null.
function shareTemplate(handId, userId) {
  if (!HAND_ID.test(String(handId))) return null;
  const hand = db.getHand(handId);
  if (!hand) return null; // unknown, or still being played
  const own = db.getHandPlayers(handId).find(p => p.user_id === userId);
  if (!own) return null;
  const table = config.TABLE_CONFIGS[hand.table_id]?.name || hand.table_id;
  return {
    content: playerHistory(hand.hand_history, own, hand.hand_id),
    tags: [
      ['t', 'poker'],
      ['t', 'hand-history'],
      ['t', config.SCRUPLE_ENABLED ? 'scruplestacks' : 'satoshistacks'],
      ['subject', `Poker hand at ${table}`],
    ],
  };
}

// Why a signed note cannot be posted, or null when it can.
function shareProblem(event, userId, template, nowSec = Math.floor(Date.now() / 1000)) {
  try {
    if (!event || typeof event !== 'object' || event.kind !== 1) return 'That is not a hand note.';
    if (event.pubkey !== userId || !verifyEvent(event)) return 'Sign the note with your own Nostr account.';
    if (Math.abs(event.created_at - nowSec) > 300) return 'The signature has expired. Share again.';
    if (JSON.stringify(event.tags) !== JSON.stringify(template.tags)) return 'The note does not match this hand.';
    const { content } = event;
    if (typeof content !== 'string') return 'The note does not match this hand.';
    if (content === template.content) return null;
    const tail = `\n\n${template.content}`;
    if (!content.endsWith(tail)) return 'The note does not match this hand.';
    const comment = content.slice(0, -tail.length);
    if (!comment.trim() || comment.length > MAX_COMMENT) return `A comment can be up to ${MAX_COMMENT} characters.`;
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(comment)) return 'The comment contains characters that cannot be posted.';
    return null;
  } catch (_) { return 'The note could not be read.'; }
}

function createHandShareRoutes({ publish = nostr.publishProfile, now = () => Date.now() } = {}) {
  const router = Router();
  const recent = new Map(); // userId -> [times]

  router.use('/:handId/share', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    req.player = db.getPlayerBySession(req.get('x-session-token'));
    if (!req.player) return res.status(401).json({ success: false, error: 'Sign in to share a hand.' });
    // A Nostr account's player id is its public key.
    req.playerKey = req.player.pubkey_hex || req.player.user_id;
    req.shareTemplate = shareTemplate(req.params.handId, req.playerKey);
    if (!req.shareTemplate) return res.status(404).json({ success: false, error: 'Only a finished hand you played can be shared.' });
    next();
  });

  router.get('/:handId/share', (req, res) => {
    res.json({ success: true, handId: req.params.handId, ...req.shareTemplate, maxComment: MAX_COMMENT });
  });

  router.post('/:handId/share', async (req, res) => {
    const userId = req.playerKey;
    const problem = shareProblem(req.body?.signedEvent, userId, req.shareTemplate, Math.floor(now() / 1000));
    if (problem) return res.status(400).json({ success: false, error: problem });
    const times = (recent.get(userId) || []).filter(t => now() - t < 60000);
    if (times.length >= SHARES_PER_MINUTE) return res.status(429).json({ success: false, error: 'You are sharing very quickly. Try again in a minute.' });
    times.push(now()); recent.set(userId, times);
    for (const [key, list] of recent) if (list.every(t => now() - t >= 60000)) recent.delete(key);
    const event = req.body.signedEvent;
    let published = 0;
    try { published = await publish(event); } catch (_) { published = 0; }
    if (!published) return res.status(502).json({ success: false, error: 'No Nostr relay accepted the note. Try again in a moment.' });
    res.json({ success: true, published, eventId: event.id, note: noteEncode(event.id) });
  });

  return router;
}

module.exports = { createHandShareRoutes, shareTemplate, shareProblem, MAX_COMMENT };
