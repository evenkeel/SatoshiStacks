# Scruple eCash — Integration Notes for Satoshi Stacks

A working subset of SIP-0002 v1.1, limited to the parts this site uses. The full spec in the project docs is the authority.

## Units
- `1 XSL = 100,000,000 grains`. All API amounts are grains (u64).
- L1 dust floor for melts: **5,000 grains**.

## Endpoints we use

| Endpoint | When | Notes |
|---|---|---|
| `GET /v1/info` | Startup + hourly | Read `federation_id`, `network`, `status` (`ACTIVE`/`MIGRATING`), `swap_fee_grains`. Verify the quorum is safe (`3*M > 2*N`). If `MIGRATING`, stop new buy-ins and alert. |
| `POST /v1/swap` | Buy-in (receive) and cash-out (create player note) | Needs a client STARK proof (~100–250 ms) and a `request_id`. Same `request_id` + same params returns the cached result. Mismatched params return `409`. |
| `POST /v1/checkstate` | Did the player claim their cash-out? Reconciliation | Takes up to 1,024 nullifiers and returns `UNSPENT`/`PENDING`/`SPENT`. |
| `POST /v1/mint/quote/xsl` + `/v1/mint/xsl` | Stocking the house ecash wallet from the chain (`fund-address`, `fund-claim`) | Operator only. Since `e5d110f` a quote is tied to a key from the wallet's seed, and only that wallet can claim it. |
| `POST /v1/restore` | House wallet disaster recovery | Recovers house notes from its BIP-39 seed. |

## Bearer note format (`scashA...`)
- `"scashA" || base64url_nopad(payload || 4-byte BLAKE3 checksum)`, ~115–135 chars for a single note.
- Payload carries `fed_id`, the gateway URL, an optional memo, and one or more notes (tree_id, leaf_index, amount, flags, 32-byte secret, optional lock).
- **Decode rules:** verify the checksum before anything else, then reject trailing bytes, `flags & 0xFE != 0`, `amount == 0`, `amount >= 2^62`, and `leaf_index >= 2^28`. Also reject any note whose `fed_id` isn't our federation.

## eCash deposit flow (credits the existing account)
1. Player pastes or scans a `scashA` note in the Deposit dialog. Decode and validate locally, and show amount and fee.
2. In one DB transaction, insert an `xsl_ecash_deposits` row (`request_id`, note hash, amount, user, state = `PENDING`).
3. `scruple-ecash-teller receive` swaps the note into **house-derived** notes (HD counter persisted and strictly increasing, §3.6).
4. Success: in one transaction, mark the row `DONE` and credit the account what the mint passed on for the note, `received` (the player pays the 1-grain fee; since 2026-12-23).
   Lost response: retry with the same `request_id`.
   Rejected as spent: mark `FAILED` and tell the player the note was already used.

## eCash withdrawal flow (debits the existing account)
1. Reserve the amount from the account using the same pattern and `requestId` idempotency as on-chain withdrawals. Insert an `xsl_ecash_withdrawals` row.
2. `scruple-ecash-teller send` swaps house notes into a fresh note for the player (house change stays with us).
   - A plain bearer note, stored encrypted at rest and shown with copy/QR (also listed in the account panel until collected).
3. Poll `checkstate` on the note's nullifier. Once it's `SPENT`, mark the row `CLAIMED` and delete our copy.
4. Definitive failure: release the reservation back to the account, the same as a failed on-chain withdrawal.

## House wallet
- A server-side wallet with its own BIP-39 seed, kept in a secrets manager and never in the repo.
- The HD `next_counter` is persisted per `(federation_id, tree_id)` and **never reset**.
- Counted in the existing books/solvency checks alongside the on-chain hot wallet.

## The mint
- `https://scruple.grownostr.org` (mainnet, 4-of-5). `federation_id` `92799512…f0f9f5`.
- Crates: `scruple-cash-core`, `scruple-cash-zk`, `scruple-cash-wallet` from `scruple-money/scruple-mint` @ `e5d110f767152b6f9f623cbc5cfd0d077105ac23`.
- Working example: this repo's own `tools/scruple-ecash-teller` (`src/main.rs`), with the live tests behind `ECASH_LIVE_TEST=1`. A player's wallet for trying it: `scripts/ecash-wallet ...`.

## Measured latency (measured 2026-12-15 at `86a77e0` on an Apple M4 against the testnet mint, not the spec)
| Step | Time |
|---|---|
| STARK proving, native | **~0.65 s** withdrawal (1 in, 2 out), **~0.35 s** deposit (1 in, 1 out). Was ~1.7–2.5 s before `86a77e0` |
| Whole withdrawal / deposit through the helper | **~3 s / ~2 s**, peaking near 370 MB / 190 MB |
| Sync before each operation (info, root, note state from a quorum) | 0.6–1.0 s |
| `POST /v1/swap` | 0.3–1.75 s, varies run to run |
| Subtree fetch after the swap | 0.2–0.7 s |
| STARK proving, browser WASM | 13–14 s (so: never in the browser) |

The helper joins the federation once (`init`) and not on every call: joining again each time cost about 2.5 s per operation. If the mint ever changes its guardians' addresses, run `init` again.

Show a spinner of about 3 s on ecash deposits and withdrawals. It's acceptable at the cashier and is the reason bets never touch the mint.

## Things that can't be done (so don't try)
- Lock a note to a Nostr npub (Nostr uses secp256k1, locks use SQIsign).
- Use Lightning invoices (Scruple eCash has no Lightning).
- Call the mint from the browser (no CORS) or prove in the browser (13–14 s).
- Credit ecash from another network or another mint. The instance network and federation must match the mint's.
- Recover an unswapped bearer note from a seed. Swap on receipt.
