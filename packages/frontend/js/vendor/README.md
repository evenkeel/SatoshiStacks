# Third-party code served from this site

Nothing on the page is loaded from another server: a compromised CDN could
otherwise read a session token or a typed private key.

- `qrcode.min.js`: qrcodejs 1.0.0, the file cdnjs serves
  (sha512-CNgIRecGo7nphbeZ04Sc13ka07paqdeTu0WR1IM4kNcpmBAUSHSQX0FslNhTDadL4O5SAGapGt4FodqL8My0mA==).
- `nostr-tools.js`: the parts of nostr-tools 2.23.1 the sign-in uses, bundled
  from this repository's own `node_modules`. To rebuild after an upgrade, write
  an entry file at the repository root:

      export { generateSecretKey, getPublicKey, finalizeEvent } from 'nostr-tools/pure';
      export { decode, nsecEncode, npubEncode } from 'nostr-tools/nip19';
      export { BunkerSigner, createNostrConnectURI, parseBunkerInput } from 'nostr-tools/nip46';
      export { SimplePool } from 'nostr-tools/pool';

  and run

      npx esbuild entry.js --bundle --format=esm --minify --target=es2020 --legal-comments=none --outfile=packages/frontend/js/vendor/nostr-tools.js

  then bump the `?v=` in `js/nip46-loader.js`.
