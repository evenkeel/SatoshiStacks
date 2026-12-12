/* Sharing one hand to Nostr, when the player chooses to. Nothing here posts
   anything: it builds the dialog and the note for the player to sign. */
(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.StacksHandShare = api;
})(typeof window === 'object' ? window : globalThis, function() {
  'use strict';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  // What the player sees before anything is posted: exactly the text that will go out.
  function dialogHTML(template) {
    const max = Number(template.maxComment) || 280;
    return `<p class="wallet-status">This posts the hand below as a public note from <strong>your own Nostr account</strong>. It shows your hole cards. Nothing is posted unless you press the button, and a note cannot be taken back once relays have it.</p>
      <label for="handShareComment">Add a comment (optional)</label>
      <textarea id="handShareComment" class="wallet-invoice-input hand-share-comment" rows="2" maxlength="${max}" placeholder="Say something about the hand…"></textarea>
      <pre class="hand-share-preview" tabindex="0" aria-label="The hand that will be posted">${esc(template.content)}</pre>
      <button class="wallet-btn" data-action="confirm-share-hand">Sign and post to Nostr</button>
      <p class="wallet-status" id="handShareStatus" role="status" aria-live="polite"></p>
      <button class="login-back-btn" data-action="close-wallet">Cancel</button>`;
  }

  // The unsigned note: the server's text and tags, with the player's comment in front.
  function buildEvent(template, comment, nowSec) {
    const text = String(comment || '').trim();
    return { kind: 1, created_at: nowSec, tags: template.tags, content: text ? `${text}\n\n${template.content}` : template.content };
  }

  function resultHTML(result) {
    const relays = Number(result.published) || 0;
    const note = /^note1[0-9a-z]+$/.test(String(result.note || '')) ? result.note : '';
    return `<p class="wallet-status" role="status">Your hand is on Nostr. ${relays} relay${relays === 1 ? '' : 's'} accepted it.</p>`
      + (note ? `<a class="wallet-btn" href="https://njump.me/${note}" target="_blank" rel="noopener noreferrer">View the note</a>
        <p class="wallet-status wallet-txid" title="${esc(note)}">${esc(note.slice(0, 16))}…${esc(note.slice(-8))}</p>` : '')
      + '<button class="login-back-btn" data-action="close-wallet">Done</button>';
  }

  return { dialogHTML, buildEvent, resultHTML };
});
