# Kickoff prompt — eCash deposits & withdrawals

Claude Code reads this file when the short starter prompt points it here.

---

You're working on Satoshi Stacks (`evenkeel/SatoshiStacks`), a real-money Scruple poker site with working accounts and an on-chain cashier. **The job: add ecash as a deposit and withdrawal method for the existing account. Private, free to the player, fast. Nothing more.** Work on the `ecash` branch. Read `CLAUDE.md`, then `ecash-upgrade/ARCHITECTURE.md` (this is the whole design, so keep to its scope), then `ecash-upgrade/ECASH_INTEGRATION.md`.

**Step 0: report back before writing code.**
1. Run `npm test` and report the baseline count.
2. Read the upstream wallet integration guide (`docs/WALLET_INTEGRATION.md` in `scruple-money/scruple-mint` at the pinned commit). That's the working reference for the testnet mint. This project stands alone: do not read from or depend on any other project folder on this machine.
3. GET `https://testmint.scruple.money/v1/info` and confirm: network testnet, the federation_id in CLAUDE.md, status ACTIVE, `swap_fee_grains`.
4. Read `services/scruple-payments.js`, `services/table-transfers.js`, the deposit/cashout handlers in `socket-handlers.js`, `database.js` (`xsl_` tables, `creditAccount`/`debitAccount`) and `config.js`. In under a page, propose where the two flows attach and how the testnet-only instance is configured. **Wait for my OK.**

**Then build, in order, with tests at each step, all behind `SCRUPLE_ECASH_ENABLED` (default false):**
1. `tools/scruple-ecash-teller`: a Rust binary with dependencies pinned by commit. Subcommands `info`, `receive`, `send`, `checkstate`, `balance`, `fund-address`, `fund-claim`. JSON on stdout, passphrase via env, wallet file locked like `scruple-teller`.
2. `services/scruple-ecash.js`, which wraps the helper, plus a FakeMint for unit tests (already-spent note, lost response then retry, mint down). Add live testmint tests gated behind an env var.
3. Additive migration: `xsl_ecash_deposits`, `xsl_ecash_withdrawals`.
4. Deposit: validate → save receipt with `request_id` → receive → credit the **full** amount in one transaction (the house pays the 1-grain fee).
5. Withdraw: reserve plus row in one transaction → send → store the note encrypted → show it → a background checkstate marks it collected and deletes our copy. Release the reservation on definitive failure.
6. Books/solvency/admin: house ecash balance, uncollected notes, swap fees paid.
7. Startup guard: with ecash on, refuse to start unless the instance network and federation_id match the mint.
8. UI: an "Ecash" tab in the Deposit and Withdraw dialogs (paste/scan, amount, copy + QR), and uncollected notes in the account panel. Desktop and phone layouts, matching the existing dialogs.

Rules: follow CLAUDE.md. Stay inside the scope in ARCHITECTURE.md §1 and don't add features. Don't touch the poker engine. With the flag off, every existing test passes unchanged. Run everything as a **local testnet instance** (`SCRUPLE_NETWORK=testnet`, separate DB, on-chain rails off). No pushes, deploys or server changes without my explicit OK.

When done, report: what was built, test counts, how to try a deposit and withdrawal locally against testmint, and what's needed to put the testnet instance online.
