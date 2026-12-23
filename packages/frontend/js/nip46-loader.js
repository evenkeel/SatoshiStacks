// nostr-tools 2.23.1, bundled into this site (js/vendor/nostr-tools.js) so no
// third-party server can change the code that handles keys and sign-in.
// Rebuild after upgrading nostr-tools: see js/vendor/README.md.
import { generateSecretKey, getPublicKey, finalizeEvent, decode, nsecEncode, npubEncode,
  BunkerSigner, createNostrConnectURI, parseBunkerInput, SimplePool } from '/js/vendor/nostr-tools.js?v=2.23.1';
window.NostrNIP46 = {
  generateSecretKey,
  getPublicKey,
  finalizeEvent,
  decode,
  nsecEncode,
  npubEncode,
  BunkerSigner,
  createNostrConnectURI,
  parseBunkerInput,
  SimplePool,
  loaded: true
};
window.dispatchEvent(new Event('nip46-ready'));
