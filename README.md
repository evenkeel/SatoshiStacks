# SatoshiStacks

Six-seat Texas Hold’em with Nostr sign-in and custodial accounts, played for [Scruple](https://scruple.money) (XSL).

**Status (December 2026):** [satoshistacks.com](https://satoshistacks.com) is closed behind an "under construction" screen while Scruple ecash is added as a deposit and withdrawal method. The cashier keeps working while the site is closed.

## The site as it runs

The live site runs with `SCRUPLE_ENABLED=true`:

- **Silo 1M** at `/silo1m` is the real-money table: blinds 5,000/10,000
  grains, buy-in 200,000 to 1,000,000 grains (100,000,000 grains are 1 XSL). The
  home page redirects to it.
- **Station 100** at `/station100` stays open as a play-money table.
- Money comes in and goes out as Scruple ecash only. A deposit is a note
  pasted or scanned into the account; it is credited in seconds, less the
  mint's 1-grain fee. A withdrawal is a note for exactly the amount, made in
  seconds; the house pays the mint for making it, and the mint takes 1 grain
  when the player's wallet imports it. The site takes nothing on payments.
  There are no on-chain deposits or withdrawals.
- The house takes a rake of 2.5% of each pot that sees a flop, at most 20,000
  grains a hand. A hand dealt to only two players (heads-up) is not raked. Nothing is taken from a hand that ends before the flop.
- A seated player can add chips from the account up to the table maximum: at
  once between hands, or when the hand they are in ends. When a player loses
  everything, the next deal waits up to 30 seconds for them to buy back in, so
  they do not miss a hand; it goes ahead as soon as they have, or have left.
- The page is served with the old name crossed out ("~~Satoshi~~ Scruple Stacks").
- `/admin` (admin token) shows the wallet against what players are owed, the
  books, rake income, every account, and each deposit and withdrawal. It also
  holds the **Close for construction** / **Reopen the site** switch.
- Username purchases (priced in sats) are not offered.

Setup, safety checks, closing the site and what to do when a payment sticks are
in [the Scruple runbook](deployment/scruple-runbook.md).

## Player flow

1. Watch without signing in.
2. Choose **Sign in with Nostr**. Use a browser signer, a phone signer, or the optional **Use private key** path. Bunker URLs are under **More options**. New players can choose **Create a new account**, save their nsec, and confirm the backup before continuing directly to the table. Profile setup is optional through **Edit profile** after sign-in.
3. Open **Account balance** and deposit to the personal Scruple address shown there.
4. Choose a table buy-in. Grains move from the account balance into the table stack without another payment.
5. Choose **Stand Up** or **Return table stack to account** after finishing the active hand. The remaining stack returns to the account immediately. Idle exits also return the stack to the account.
6. Withdraw to any Scruple address. Table stacks and pending withdrawals remain separate from the available balance.

Nostr signing authenticates identity. Signing in creates or restores the account for that verified public key and never authorizes a payment. New accounts are generated in the browser using nostr-tools' cryptographic key generator backed by `crypto.getRandomValues`; HTTPS (or a trustworthy localhost context) is required, with no weak-randomness fallback. The key export fields clear after sign-in. The new key remains only in page memory for profile edits until sign-out or page exit, when its byte buffer is zeroed. Canceling account creation also clears it. It is never sent to the server or saved in browser storage. Players must save their nsec themselves and can return using a Nostr signer or the optional private-key sign-in. Pasted nsecs are decoded locally, the input clears on submission or dismissal, and the decoded key stays only in page memory for profile edits until sign-out or page exit. Private-key sign-in exposes the key to page JavaScript; signer login avoids that exposure. There is no backup, password reset, or key recovery/rotation.

Profile saves require an owner-signed Nostr kind-0 event. Unedited metadata is preserved, older relay responses cannot replace newer edits, and relay publication is reported only after an explicit acceptance. `/.well-known/nostr.json?name=NAME` serves `name@satoshistacks.com` mappings with public CORS. Existing identifiers are kept; claims are unique, one permanent identifier per public key, 3–30 lowercase letters/numbers/underscores/hyphens, with staff/system names reserved.

## Funds and recovery

**SatoshiStacks is custodial.** Deposits go to the operator's wallet. Account balances persist across logout, reconnection, and restart; they are private server records, not published to Nostr relays. Demo chips remain separate and cannot fund an account.

`account_transfers` records deposits, recoveries, table buy-ins, table returns, withdrawal reservations, and refunds. Every table transfer commits with its snapshot in one SQLite transaction. Withdrawals reserve their amount before sending; definitive failures restore it once, and ambiguous outcomes stay pending until reconciled. Leaving a table requires no external payment. The operator must cover all liabilities and payment fees.

## Lightning mode (in the code, not in use)

The original real-money mode pays in sats over Lightning (`REALMONEY_ENABLED=true`, an LND node, WebLN or pasted invoices). The site moved to Scruple on December 12, 2026, and this mode is not running anywhere, but the code and its tests are still here. Lightning and Scruple cannot both be on: the server keeps one real-money ledger at a time and refuses to start with both switches set. The Lightning ledger is kept in its own tables and is not touched by Scruple mode.

In this mode:

- Deposits credit the account only after LND confirms settlement, and pending invoices are reused after reconnecting. A single deposit invoice is capped by `MAX_DEPOSIT_SATS` (default 100,000).
- Withdrawals of any positive whole-sat amount go through WebLN or a pasted receiving invoice, limited to five requests per minute per player. Receiving invoices must remain valid for the whole send attempt.
- Account funds use the reserved `__account__` wallet-credit namespace and are included in the solvency and exposure checks. Lightning hashes and statuses are in `ledger_entries`.
- A custom `name@satoshistacks.com` identifier costs 10,000 sats once, paid from the settled account balance. The purchase is atomic: name ownership, the debit, a durable receipt and the profile commit together.
- Owners can forward Lightning payments sent to their identifier to an external Lightning address. `/.well-known/lnurlp/NAME` serves the external provider's LNURL-pay information unchanged, so wallets pay that provider directly and the payment never enters the poker balance or the SatoshiStacks node.
- `/health` returns 503 when the wallet is not ready. `DEPOSITS_ENABLED` and `WITHDRAWALS_ENABLED` are independent switches applied on restart.

See [the Lightning runbook](deployment/lightning-runbook.md) and [the account framework and node handoff](deployment/account-framework.md).

## Development

Use Node.js 24 (`.nvmrc`).

```sh
npm ci
cp packages/backend/.env.example packages/backend/.env
# Set a random ADMIN_TOKEN and local CORS_ORIGIN in .env.
npm run dev
```

Visit `http://localhost:3001/station100`. With both real-money switches off this is a labeled demo that needs no wallet or node.

To work on the Scruple table with ecash, see `scripts/run-local-ecash.cjs` and `ecash-upgrade/ARCHITECTURE.md`: it needs the `scruple-ecash-teller` helper and a mint.

For six persistent demo opponents, run `DEMO_ORIGIN=http://127.0.0.1:3001 npm run demo:bots`
in another terminal. Bots use their own private cards, hand strength, wager size,
and varied aggression to bet, raise, call, check, and fold on every street. They
automatically rebuy after busting and play until stopped with Ctrl-C, which
releases their seats. They only connect to loopback HTTP servers with an
explicitly play-money table. These are demonstration opponents, not a
competitive poker AI.

```sh
NODE_ENV=production npm test
npm audit
```

Tests run against in-memory SQLite with mocked payments. They cover the engine (evaluation, betting, side pots, lifecycle, showdown), authentication and sessions, the Scruple cashier and its books, the Lightning cashier, crash recovery, rate limits, and a 200-hand conservation simulation. Passing tests do not replace checks against a real node and wallet.

To play a complete demo hand with phone headers against a local server:

```sh
SMOKE_ORIGIN=http://localhost:39007 SMOKE_MOBILE=true SMOKE_PLAY_THROUGH=true node scripts/smoke-local.cjs
```

## Architecture

- `packages/backend`: Express, Socket.IO, SQLite, the authoritative engine, the Scruple and Lightning cashiers, authentication, and admin endpoints.
- `packages/frontend`: vanilla browser client with no build step; NIP-07 sign-in with a NIP-46 fallback.
- `packages/shared`: secure shuffle and hand evaluation.
- `tools/scruple-ecash-teller`: small Rust helper over the Scruple mint's wallet library. It swaps ecash notes in and out of the house ecash wallet.
- `deployment`: provisioning, release and backup scripts, Nginx, the Scruple and Lightning runbooks, and the dated release records in `deployment/logs/`.
- `scripts`: demo bots, a local smoke test, and the table artwork builder (see `TABLE-ASSETS.md` for the artwork contract).

Table motion follows server-state transitions: clockwise dealing, board reveals,
grouped bets and pot collection, and payouts to every winner. Repeated updates
and reconnects do not replay animations. Motion never delays actions; reduced-motion
preferences, tab visibility, resizing, and a new hand cancel transient overlays.
At showdown, hands are tabled in order and a beaten hand is mucked unseen
unless a player is all-in; mucked cards never reach other players or any
shared history. Each seat shows the player's Nostr profile picture; players
without one get a fixed house avatar chosen from their public key.

The table switches to a phone layout at 900px wide or 500px tall, including when a desktop window is resized. Phones can sign in, buy in and play under the same rules as desktop.

Hands are never posted to Nostr by the server. A player can share one finished hand they played from the Hand History panel (**Share**): the page shows exactly what will be posted, the player signs a note with their own key, and the server checks it (their signature, that hand's text, no mentions, an optional short comment) before passing it to the relays.

Public player responses use a safe field allowlist. Relay profile events require a valid signature and matching author.

## Releases

A push to GitHub runs CI and deploys nothing. Releases are prepared and switched by hand; the procedure is in [the deployment guide](deployment/README.md) and each release is recorded in [deployment/logs](deployment/logs/).

License: UNLICENSED.
