# CLAUDE.md — Satoshi Stacks (eCash work)

Context for any coding agent in `evenkeel/SatoshiStacks`. Read `README.md`, `deployment/scruple-runbook.md`, `ecash-upgrade/ARCHITECTURE.md` and `ecash-upgrade/ECASH_INTEGRATION.md` before touching money code. Work happens on the `ecash` branch.

## What this is
A live (currently closed for construction) real-money Scruple poker site with a hardened custodial on-chain cashier. We are **adding Scruple eCash as a deposit and withdrawal method** for the existing accounts: private, fast, and nearly free (the player pays the mint's 1-grain swap fees). Nothing more (see ecash-upgrade/ARCHITECTURE.md §1 for what's out of scope). We are **not** rewriting the engine, tables or on-chain cashier.

## Stack
- Node 24 (`.nvmrc`), npm workspaces: `packages/backend`, `packages/frontend`, `packages/shared`
- Backend: Express 4, Socket.IO 4, better-sqlite3, nostr-tools, helmet
- Frontend: vanilla JS + CSS, no build step (`packages/frontend/js/*.js`)
- Rust helper: `tools/scruple-teller` (pinned `scruple` crate v0.0.6), called from `services/scruple-teller.js`
- **New** Rust helper: `tools/scruple-ecash-teller` (pinned `scruple-mint@e5d110f`, fetched from GitHub by cargo)
- **eCash network: MAINNET, real grains** (owner's decision, 2026-12-21; the testnet phase is over). Mint `https://scruple.grownostr.org` (4-of-5 guardians), federation `927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5`
- Tests: `npm test` (`node --test`, in-memory SQLite, 486 passing as of `a2f7afc`)
- Deploys: see `deployment/` and the DEPLOYMENT-*.md logs (release folders, PM2, backups, rollback)

## Where things live
- `services/scruple-payments.js`: on-chain deposits, withdrawals, books, solvency, breaker. Model new ecash code on its patterns.
- `services/table-transfers.js`: `buyInFromAccount` / `returnStackToAccount`. The account ⇄ table boundary.
- `services/account-state.js`: what the wallet UI shows.
- `socket-handlers.js`: `account-deposit-request`, `cashout-request` (with `requestId`), `table-cashout-request`, `wallet-state-request`.
- `database.js`: `xsl_*` tables, `creditAccount` / `debitAccount`, `account_transfers`.
- `packages/frontend/js/wallet-ui.js` + `app.js`: the deposit/withdraw dialogs.
- `routes/admin.js` + `admin.html`: the admin money view.

## Non-negotiable rules
1. **Don't touch the poker engine** (`poker-game.js`) or the betting path. eCash lives at the cashier only.
2. **Swap on receipt.** Credit an account only after the mint has accepted the swap of an incoming `scashA` note.
3. **Idempotency.** Persist a `request_id` before every mint call and reuse it on retry, the same way on-chain withdrawals use `requestId`.
4. **Integer grains only.** Reuse the existing amount helpers. **The site takes nothing on payments** (owner's decisions, 2026-12-23). A deposit credits what the mint passed on for the note (the player pays that swap fee). A withdrawal note is for exactly the amount: the house pays the mint for making it, and the mint takes its fee from the player's wallet when the note is imported. A cancelled note returns the amount less the two fees it cost (making it, taking it back), so cancelling cannot drain the house. Mint fees are never booked as house income. The screens say all of this.
5. **One transaction per money move.** Ledger changes use `db.db.transaction`, like `table-transfers.js`.
6. **Extend the books and solvency checks**, don't bypass them: the house's ecash balance is part of what backs `owedGrains`.
7. **Feature flag:** everything sits behind `SCRUPLE_ECASH_ENABLED` (default false). With it off, behaviour and tests are byte-for-byte unchanged.
8. **Never log secrets:** note secrets, full `scashA` strings, seeds, passphrases. Log a short hash only.
9. **Crypto in Rust, orchestration in Node.** eCash operations are subcommands of the separate `scruple-ecash-teller` binary that return JSON. Don't add the ecash crates to `scruple-teller`.
12. **The mint must be the one configured.** Refuse to start if the instance network or federation_id doesn't match the mint's `/v1/info`. The upstream mint code is unaudited: keep the house ecash float small.
13. **Never print or commit wallet files or seeds** (`.ecash-local/` holds this project's own local wallets, with real grains; `.testnet/` is the retired testnet copy).
14. **This project stands alone.** Don't read from, build in, copy from or depend on any other project folder on this machine (Hashboards included). Everything it needs is in this repo or fetched from upstream by the pinned build. Sharing a Scruple node or the mint with another project over the network is fine; sharing files, wallets, databases or build output is not.
10. **Keep the existing test count green.** Add tests; don't loosen any.
11. **Don't deploy, push, or change the live server** without the owner's explicit OK. Follow the existing release and backup procedure when he does.

## Current phase
The code runs on the real mint. A local copy (`node scripts/run-local-ecash.cjs`, ecash only, kept in `.ecash-local/`) is for trying deposits and withdrawals with small amounts. Next: the owner's own test with real grains, then the live server (ecash-upgrade/ARCHITECTURE.md §8).
