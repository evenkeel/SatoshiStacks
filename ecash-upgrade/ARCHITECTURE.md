# Satoshi Stacks — eCash Deposits & Withdrawals (v4, simple)

**Status:** Built, running locally on the real mint · **Updated:** 2026-12-21 · **Repo:** `evenkeel/SatoshiStacks`, branch `ecash` · **Mint:** scruple.grownostr.org (mainnet)

## 1. Scope

Add **ecash as a way to deposit into and withdraw from the existing account.** Nothing else changes: the accounts, tables, poker engine, rake, books and the on-chain cashier all stay as they are.

**Goals:** private, free, fast.

**Out of scope (deliberately):** per-bet ecash, auto cash-out, P2PK-locked notes, an in-browser wallet, Nostr delivery, and no-account mode. Any of these can come later. None is needed now.

## 2. What the player sees

**Deposit → "Ecash" tab**
1. Paste (or scan) a `scashA…` note from any Scruple ecash wallet.
2. The amount shows. Press **Deposit**.
3. After about 2–3 seconds the balance goes up. That's final, with no confirmations to wait for.

**Withdraw → "Ecash" tab**
1. Enter an amount. Press **Withdraw**.
2. After about 2–3 seconds an ecash note appears with **Copy** and a **QR** code. Import it into your wallet.
3. Until the wallet imports it, the note stays under **Withdrawals** in the account panel, so a closed tab or lost clipboard never loses money. Once it's been imported, it's marked **Collected** and removed.

## 3. How it meets the goals

| Goal | How |
|---|---|
| **Nearly free** | The mint charges **1 grain per swap** (`swap_fee_grains: 1`). **The site takes nothing on payments** (owner's decisions, 2026-12-23): a deposit credits what the mint passed on (the note less one fee); a withdrawal note is for exactly the amount (the house pays the mint for making it, the one fee the house covers), and the mint keeps its fee from the player's wallet when the note is imported; a cancelled note returns the amount less the fees for making it and taking it back. The screens say so. Before that the house paid for deposits and for making notes, and between 2026-12-21 and 2026-12-22 notes were made one swap fee bigger; such a note deposited back here still credits no more than its amount. Compare: on-chain withdrawals charge a 1,000-grain fee plus network fee. |
| **Fast** | One swap each way, about 2–3 s end to end (measured 2026-12-15; proving is under a second of it). There are no blocks to wait for, against ~10 minutes for an on-chain withdrawal. |
| **Final** | A deposit is final once the mint accepts the swap. There's no 0-conf double-spend risk, unlike instant on-chain deposits. |
| **Private** | No on-chain addresses or transactions. The mint can't see amounts or link the note to the player, and nothing shows on the chain. *Honest limit:* the site still knows which account deposited or withdrew how much, as with any account-based site. |

## 4. How it works

Everything ecash runs **on the server**, through one new Rust helper, `tools/scruple-ecash-teller`. It uses the `scruple-mint` crates pinned at `e5d110f` and fetched from GitHub by cargo. Node calls it the same way it calls the existing `scruple-teller`.

The browser never talks to the mint. That also sidesteps the mint's missing CORS headers and the 13-second browser proving.

**Deposit**
```
validate note (checksum, our federation, amount ≥ minimum)
→ save receipt row {request_id, note hash, amount, user, PENDING}
→ ecash-teller receive  (swap into house notes)
→ one DB transaction: receipt DONE + creditAccount(user, 'ecash_deposit', full amount)
```
If the note was already spent: show "This note was already used." If the response gets lost: retry with the same `request_id`, which the mint treats as a duplicate rather than a new swap.

**Withdraw**
```
one DB transaction: reserve amount from account + save cashout row {request_id, amount, UNCLAIMED}
→ ecash-teller send  (make a fresh note for the amount)
→ store the note encrypted, show it to the player
→ background check (checkstate) marks it COLLECTED and deletes our copy
```
On a definitive failure, release the reservation, the same way a failed on-chain withdrawal does.

**Books.** The house ecash balance counts as wallet funds. Uncollected withdrawal notes count as owed. Swap fees are a house expense. All of this goes in the existing books/solvency check and the admin money view.

## 5. Network: mainnet

The testnet phase ended on 2026-12-21, when a mainnet mint went live. The owner's decision: build on the real thing.

- **Local copy first:** `node scripts/run-local-ecash.cjs` runs the site on the real mint with ecash as its only rail, with its own database and house wallet in `.ecash-local/`. Real grains, small amounts.
- **Then the live site:** set the `SCRUPLE_ECASH_*` settings beside the on-chain ones (`deployment/scruple-runbook.md`, "Ecash"). With `SCRUPLE_ECASH_ENABLED` unset the live site is unchanged.
- **Startup guard:** refuse to start with ecash on unless the instance network and `federation_id` match the mint's `/v1/info`.

## 6. Mint facts (checked 2026-12-21)

| | |
|---|---|
| URL | `https://scruple.grownostr.org` (mainnet, ACTIVE). Any of the five guardians answers; the wallet learns the others when it joins. |
| Guardians | 4-of-5: satoshirouter, grownostr, nostrlobby, scruple-eu, peekbtc |
| `federation_id` | `927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5` |
| Swap fee | 1 grain |
| Mint/melt minimum | 5,000 grains (on-chain in/out of the mint) |
| Mint size | About 4 XSL held in total on 2026-12-21; the mint caps itself at 250 XSL of deposits |
| Caveats | Reserves are 100% in the hot pool so far. Upstream calls the mint and wallet code **experimental and unaudited**. Keep the house float small and the withdrawal limit set. |

## 7. Build order

1. `scruple-ecash-teller`: `info`, `receive`, `send`, `checkstate`, `balance`, `fund-address`/`fund-claim` (to stock the house wallet from the chain).
2. `services/scruple-ecash.js` + a FakeMint for unit tests. Live tests against the mint gated behind an env var.
3. Two new tables, `xsl_ecash_deposits` and `xsl_ecash_withdrawals`, plus the books/admin additions.
4. Deposit flow, then withdrawal flow, each behind `SCRUPLE_ECASH_ENABLED`.
5. UI: an "Ecash" tab in Deposit and in Withdraw, plus uncollected notes in the account panel.

## 8. Before ecash goes on the live site
- The owner's own test on the local copy: stock the house wallet, deposit a note, withdraw one, collect it.
- A house float and a withdrawal limit (`SCRUPLE_ECASH_MAX_WITHDRAWAL_GRAINS`) sized for an unaudited mint.
- A Linux build of the helper on the server, a wallet passphrase, and the 24-word backup question: the helper never prints the house wallet's words, so the encrypted wallet folder plus its passphrase is the backup.
- Hosting: open question, but memory is no longer the obstacle. Measured for this site alone on 2026-12-15 (Apple M4, `scruple-mint@86a77e0`, on testnet): making a withdrawal note takes about 3 s and peaks near 370 MB of memory; taking in a deposit takes about 2 s and peaks near 190 MB. (On the earlier pin these were about 8 s / 2.5 GB and 4 s / 1.2 GB.) Proving is about 0.65 s and 0.35 s of that; the rest is round trips to the mint. One ecash operation runs at a time. Still to do: try it on the server itself.
- From the Dec 12 deployment notes: no alert channel; backups never leave the server.
- Wallet backups: `deployment/backup-satoshistacks.sh` now copies the hot wallet file and the house ecash wallet folder in the same nightly run as the database (same time stamp, still encrypted, passphrases not included). The server still runs the old script until the next `harden.sh` or a manual install, and the ecash wallet folder must sit at `/var/lib/satoshistacks/<name>/ecash-wallet` or be listed in `EXTRA_WALLET_PATHS`.
