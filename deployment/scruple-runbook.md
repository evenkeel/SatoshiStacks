# Scruple (XSL) runbook

How the Scruple table takes deposits and pays withdrawals, how to set it up, and
what to do when something sticks. Lightning is unchanged and described in
[lightning-runbook.md](lightning-runbook.md).

> **Since 23 December 2026 ecash is the only way in and out** (release
> `e558bcd`). The app does not use a Scruple node or an on-chain hot wallet, and
> `scruple-go-live.sh` no longer checks for either. The on-chain parts of this
> runbook (deposit addresses, confirmations, the hot wallet, its float and its
> helper) describe how the site worked before and are kept for the record. The
> "Ecash" section is how it works now.

## Retiring the node

Nothing the site does needs the Scruple node (`scruple-node.service`,
`/opt/scruple`, `/var/lib/scruple`) or the signing helper (`/opt/scruple-teller`).
The owner stopped and disabled the node on 23 December 2026 at 23:48 UTC with:

```bash
systemctl disable --now scruple-node
```

Its program and chain data are still on the server and can be removed whenever
the owner chooses. `systemctl enable --now scruple-node` starts it again.

Before anything is deleted, mind what the old hot wallet still holds:

- `/var/lib/satoshistacks/scruple/hot-wallet.json` and its passphrase
  (`/root/scruple-hot-wallet.passphrase`) control the grains left on-chain from
  the on-chain days: 911,772 at the float address, and the 4,999,394 of change
  the 22 December record describes. They are the owner's, not the players', and
  the site does not count them. **Keep the wallet file and the passphrase**
  (or the owner's own backup of that key) until those grains have been moved.
  Stopping the node does not touch them; moving them needs a node or the
  owner's Scruple app, which holds the same key.
- From the first release made with the new go-live script, the hot wallet's
  passphrase and the node's settings are no longer in the app's `.env`. Older
  release folders still carry them in theirs.
- Going back to a release older than `001ccf2` (the eighteenth, "ecash only",
  22 December) would need the node again. That one and every release since
  (`b17d849`, `da41b96`, `6bf47c9`, `e558bcd`) run without it.

`CHECK_ONLY=1 /root/scruple-go-live.sh <sha>` runs the script's checks and
changes nothing; it is the way to confirm a release can go live after the node
is gone.

## What runs

| Piece | What it does |
|---|---|
| Scruple full node (`scruple node --txindex`) | Follows the chain. The app only talks to its RPC on localhost. |
| `scruple-teller` (`tools/scruple-teller`) | Small Rust helper built on the official `scruple` library (v0.0.6). Derives addresses and signs payments from the hot wallet file. It never sends anything itself. |
| `services/scruple-node.js` | RPC client (coins, transactions, broadcast). |
| `services/scruple-teller.js` | Runs the helper. The passphrase goes in its environment only. |
| `services/scruple-payments.js` | Deposits, withdrawals, the solvency and books checks, the circuit breaker. |

One real-money currency per running server. `SCRUPLE_ENABLED=true` and
`REALMONEY_ENABLED=true` together stop the server at startup. In Scruple mode:

- **Silo 1M** (`/silo1m`) is the real-money table: blinds 5,000/10,000 grains,
  buy-in 200,000 to 1,000,000 grains. 100,000,000 grains are 1 XSL. It replaced
  Silo 1000 (500/1,000) on 2026-12-13; `/silo1000` redirects to it.
- **Station 100** stays up as a play-money table.
- `satoshistacks.com/` and every other address outside the app redirect to
  `/silo1m`. The old landing page file stays on the server but is not served. More tables are added in
  `TABLE_CONFIGS` (both `config.js` and the page's `app.js`) and in Nginx.
- **Changing or removing a table.** A table's chips live in its saved state,
  and a saved state is restored with the stakes it was saved with. So a table
  is never edited in place: give the new one a new id, and list the old one in
  `RETIRED_TABLES` in `config.js`. On start-up the stacks still at a retired
  table go back to their owners' accounts (`services/retired-tables.js`); a
  table saved in the middle of a hand stops the start instead, so the previous
  release can finish it. The go-live script also refuses while anyone is seated.
- Accounts are held in grains in tables prefixed `xsl_` (`xsl_ledger_entries`,
  `xsl_wallet_credits`, `xsl_account_transfers`, `xsl_deposit_addresses`,
  `xsl_withdrawal_txs`). The Lightning tables are not read or written, so sats
  and grains can never be mixed. The prefix is fixed when the database module
  loads; the server refuses to start if it does not match the switch.
- `name@satoshistacks.com` purchases (priced in sats) are not offered.

## Deposits

Each player gets one permanent address from the hot wallet the first time they
open **Deposit Scruple**. Any payment of at least 5,000 grains (the network's
dust floor) to that address is credited to the account after
`SCRUPLE_DEPOSIT_CONFIRMATIONS` blocks (default 2, about 10 minutes). Each coin
is credited exactly once, keyed by transaction id and output number. Before
that it shows as "on its way". A coin that is seen and then disappears in a
reorg before it is credited is simply never credited.

Deposits pause on their own when players are owed `SCRUPLE_HOT_WALLET_CAP_GRAINS`,
when the breaker has tripped, or with `DEPOSITS_ENABLED=false`. A pause hides the
address and the deposit button. It cannot stop someone paying an address they
already have, and such a payment is still credited (the coins did arrive). The
cap therefore limits how much is invited in, not what can arrive; keep it low
and watch `owedGrains`.

### Instant deposits

Every deposit is credited before it confirms, a few seconds after it is sent,
so a player can sit down straight away. Scruple is built for this: nodes keep
the first version of a payment they see, a fee bump must leave every
recipient's output intact, and a node that sees a conflicting payment
broadcasts a proof of it. An ordinary sender therefore cannot pull a payment
back. A miner can, by putting a conflicting payment straight into a block they
mine. The design assumes that will be tried:

- **When it is credited.** After the payment has been in this node's mempool
  for `SCRUPLE_INSTANT_DELAY_MS` (10 seconds) with no double-spend proof.
- **How much.** Any amount. There is no cap on what a player may hold, deposit
  or withdraw unless one is set: `SCRUPLE_HOT_WALLET_CAP_GRAINS` pauses new
  deposits once the site owes that much in total,
  `SCRUPLE_INSTANT_EXPOSURE_CAP_GRAINS` and `SCRUPLE_INSTANT_DEPOSIT_MAX_GRAINS`
  make deposits past them wait for confirmations, and
  `SCRUPLE_MAX_WITHDRAWAL_GRAINS` limits one withdrawal. All default to none.
- **Nobody is paid out against money that has not arrived.** A withdrawal is
  signed only when CONFIRMED coins cover everything owed. Deposits that are
  credited but still unconfirmed therefore hold every withdrawal back until
  they are in a block (about five minutes), unless the wallet's float is at
  least as large as they are. This is what limits a thief: chips bought with a
  payment that never arrives cannot be turned into coins from other players'
  money. The only coins such a thief can reach are the float.
- **The depositor** cannot withdraw at all while one of their own deposits is
  unburied.
- **Fee bumps.** A sender may bump the fee of a waiting payment, which gives it
  a new transaction id. The replacement spends the same coins, so the server
  recognises it as the same deposit: the one credit moves to the new
  transaction and nothing is credited twice. (Each early credit is kept in
  `xsl_instant_credits` with the coins it spends and a copy of the payment.)
- **A node that forgets it.** Nodes drop their mempool on restart; the server
  hands the payment back to the network.
- **A payment that can never arrive** (its coins were spent by something else
  in a block). Whatever of that credit is still in the player's account is
  taken back at once, and more on later passes as it returns from a table.
  When all of it is back, the operator is told and that is the end of it.
  Until then the remainder is marked missing, stops counting toward the
  wallet, no further early credits are made, and the solvency check pauses
  payments unless the float covers the hole. Chips that other players have
  already won from it are theirs; nothing backs them, and the house makes
  that good. That, and the float, is everything such a payment can cost. If
  the payment turns up after all, what was taken is returned.

**Losing the chips before the deposit confirms** changes nothing. The deposit
address belongs to the hot wallet, so the coin arrives there whatever happened
at the table. The player's claim is their balance, which is now zero; the coin
backs whoever won the chips (less rake), and they are paid once it confirms.

To clear a missing early credit: top the wallet up by that amount (or accept
the loss out of the float), delete its row from `xsl_instant_credits`, and
resume payments from the admin page. `SCRUPLE_INSTANT_DEPOSITS=false` makes
every deposit wait for `SCRUPLE_DEPOSIT_CONFIRMATIONS`.

## Closing the site ("under construction")

The admin page has a switch at the top: **Close for construction** and
**Reopen the site** (`POST /api/admin/site {"closed": true|false}`). It is
stored in the database (`site_state`), so it survives restarts and releases.

While closed, every page address (`/`, each table, old table addresses)
shows `packages/frontend/under-construction.html` instead of a table, and the
server refuses every seat, buy-in and action. Pages that were open reload onto
the construction screen; the screen itself checks `/api/site-status` and goes
back to the table when the site reopens. The admin page, `/health`, Nostr name
lookups and the cashier's own work (crediting deposits, finishing payments
already sent) carry on. Closing is refused while anyone is seated.

## Rake

The real-Scruple table takes `SCRUPLE_RAKE_BPS` (250 = 2.5%) of each pot that
sees a flop, at most `SCRUPLE_RAKE_CAP_GRAINS` (20,000, two big blinds at Silo
1M) a hand. Until 2026-12-13 it was 1%, at most 3,000. A hand dealt to fewer
than `SCRUPLE_RAKE_MIN_PLAYERS` players (3) is not raked: heads-up play is free
(since 2026-12-24). What counts is how many players were dealt cards, not how
many are left when the flop comes. A hand that ends
before the flop is not raked, and a bet nobody called is returned before the
rake is worked out. With side pots, each pot pays its share. The amount is
written to `xsl_rake` in the same transaction as the hand and the table
snapshot, and the hand history shows it (`Total pot 20000 | Rake 500`). Players
see the rate in the table menu.

Rake is not paid out anywhere: it stops being owed to players, so it shows up
as spare grains in the hot wallet (`surplusGrains`). Moving it out is a manual
payment from the hot wallet to your own address, made on the server with the
wallet's own tools while the site is paused. Leave enough behind for the float.

## Withdrawals

A player enters an address and an amount. The amount leaves the account at
once, `SCRUPLE_WITHDRAWAL_FEE_GRAINS` (default 1,000) is taken out of it, and the
rest is paid on-chain. The smallest withdrawal is `SCRUPLE_MIN_WITHDRAWAL_GRAINS`
(default 10,000). The browser sends a request id with each withdrawal; repeating
the same id returns the same payment and never a second one.

The order of operations is what makes a crash safe:

1. The debit and the withdrawal row commit in one database transaction.
2. The helper signs the payment and saves it in the wallet file under the
   withdrawal's id. Asking again returns the same signed payment.
3. The server stores the signed bytes, then broadcasts them.
4. Every wallet pass re-broadcasts the same bytes until the payment has
   `SCRUPLE_WITHDRAWAL_CONFIRMATIONS` blocks. Then it is marked `succeeded`.

A withdrawal is refunded only if it fails **before** anything was signed (bad
address, for example). After signing it is never refunded and never re-signed
automatically, because the first payment might still confirm.

The hot wallet spends only coins that are already credited to someone (or are
its own change or float) and have `SCRUPLE_SPEND_CONFIRMATIONS` blocks. Coins
are locked to the payment that uses them. When every usable coin is busy,
further withdrawals wait their turn (`reserved`, no transaction id yet) and go
out as change confirms, typically one or two blocks later.

### Why the hot wallet needs a small float

The float does two jobs. It lets withdrawals go out while new deposits are
still unconfirmed (see Instant deposits), and it pays for the odd expensive
miner fee, described here.

The miner fee is about 340 grains for one input and about 265 more for each
extra input. The player always pays the flat fee and receives exactly the net
amount. A payment that has to combine many small coins can cost more than
1,000 grains. The server lets the fee exceed what the player paid only up to
the wallet's spare grains above what players are owed; otherwise the withdrawal
waits and the operator gets an alert (`FEE_TOO_HIGH` or `DUST_CHANGE`). Sending a
small float (50,000 grains is plenty at these stakes) to an address made with
`scruple-teller address` clears it. Collected fees accumulate as surplus over
time and do the same job.

## Safety checks

Each pass (every `SCRUPLE_POLL_MS`):

- **Solvency.** Confirmed coins in the hot wallet, not counting deposits that
  are not credited yet, must cover everything players are owed: account
  balances, chips on the table, and withdrawals not yet final. Two shortfalls
  in a row trip the breaker.
- **Books.** What players are owed must equal deposits credited minus
  withdrawals paid. Grains that no deposit explains, twice in a row, trip the
  breaker.
- **Breaker.** Pauses deposits, withdrawals and buy-ins and alerts the
  operator. Balances stay recorded. It is saved in the database, so a restart
  does not clear it; only **Resume payments** on the admin page does.
- **Before signing.** No new withdrawal is signed on a view of the chain where
  the wallet is short or the books do not balance, even before the breaker
  has tripped.
- **Unspendable coins.** A coin sent to one of the wallet's addresses in a form
  its keys cannot spend (a multisig-type output at the same hash) is neither
  credited nor counted.

`/health` returns 503 until the node and wallet answer. One failed pass is
tolerated; the cashier closes on the second.

### The admin page

`https://<site>/admin` asks for the admin token (`ADMIN_TOKEN` in the server's
`.env`) and keeps it only in the page's memory. Nothing on the public site
links to it and it holds no data of its own: everything comes from
`/api/admin/*`, which answers 401 without the token and is rate-limited.

- **Money**: whether the wallet covers what players are owed, the books, rake
  earned (24 hours, 7 days, all time), recent deposits and withdrawals with
  their transaction ids, early-credited deposits still unburied, and the
  **Resume payments** button when the breaker has tripped.
- **Accounts**: every player who has held money, with balance, chips at tables,
  withdrawals on their way, totals in and out, and whether they are up or down.
  **Details** shows one player's full history and deposit address.
- **Players**, **IP Bans**, **Abuse Log**, **Active Tables**, **Hand History**:
  as before.

The same data is available as JSON: `GET /api/admin/money`,
`/api/admin/accounts`, `/api/admin/accounts/<player id>` and
`/api/admin/wallet` (header `x-admin-token`).

Set `ALERT_NTFY_URL` or `ALERT_NOSTR_NPUB`. Without one, alerts only reach the log.

## Setting up a server

1. **Node.** Download the official release for the platform from
   `github.com/scruple-money/scruple/releases` and check it against
   `SHA256SUMS.txt`. Run it with `--network mainnet --txindex` and the RPC on
   `127.0.0.1:18332`; [scruple-node.service](scruple-node.service) is the
   systemd unit. The node writes `<data dir>/.cookie` readable only by its own
   user, and the app must read it, so the unit runs the node as the app's user.
   Open the P2P port (18333) only if you want inbound peers. Let it sync fully.
2. **Helper.** On a machine with Rust: `cargo build --release` in
   `tools/scruple-teller`, for the server's platform. Install the binary where
   the app user can run it. `scruple-teller version` prints the library version.
3. **Hot wallet.** The owner runs
   [create-scruple-hot-wallet.sh](create-scruple-hot-wallet.sh) in their own
   terminal (`ssh -t root@<server> /root/create-scruple-hot-wallet.sh`). It
   prints the 24-word backup once, on that screen only, and stores a random
   passphrase for the wallet file in a root-only file. The words are the only
   way to recover the coins if the server is lost; nobody else should ever see
   them. The wallet's first address (printed at the end) is never given to a
   player: use it for the float. Anyone with root on the server can spend the
   hot wallet, which is why it holds little.
4. **Settings.** Fill the Scruple section of `.env` (see `.env.example`). Set
   `REALMONEY_ENABLED=false`, an explicit `CORS_ORIGIN`, the two caps and an
   alert channel.
5. **Nginx.** `/silo1m` must proxy to the app like `/station100`, and
   `location = /` should redirect to `/silo1m`. `nginx-live.conf` shows both.
   [scruple-go-live.sh](scruple-go-live.sh) does steps 4 to 6 for a prepared
   release: it checks the node, helper and wallet, refuses while anyone is
   seated, backs everything up, switches PM2, returns to the previous release
   by itself if the wallet does not come up, then edits Nginx.
6. **Check.** `/health` is 200, `/api/tables` shows `silo1m` with
   `depositsEnabled: true`, and the admin wallet view shows `status.ok: true`.
7. **Float and first deposit.** Send the float, then make one small deposit and
   one small withdrawal yourself before telling anyone.

Back up the wallet file and the database together. The nightly job
(`backup-satoshistacks.sh`) does this: it archives the hot wallet file and, on an
ecash site, the house ecash wallet folder next to each database copy, still
encrypted. Passphrases are never part of a backup. A database restored from
before a withdrawal was recorded, used with a wallet that already paid it, will
believe the grains are still owed.

## Ecash

Ecash is a second way in and out of the same account. It is off unless
`SCRUPLE_ECASH_ENABLED=true`. It has not been turned on at the live site yet.

- **The mint.** `https://scruple.grownostr.org`, mainnet, 4 of 5 guardians,
  federation `927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5`.
  At start-up the server asks the mint what it is and refuses to run if the
  network or federation differ from the settings. Upstream describes the mint
  and wallet code as experimental and unaudited, so the house ecash wallet
  should hold only what a day of withdrawals needs.
- **The helper.** `tools/scruple-ecash-teller`, built for the server's platform
  on a machine with Rust (`cargo zigbuild --release --target
  x86_64-unknown-linux-gnu.2.31`; it fetches the pinned upstream code from
  GitHub) and installed at `/opt/scruple-ecash-teller/`. It is the only program
  that opens the house ecash wallet.
- **Settings.** The `SCRUPLE ECASH` block in `packages/backend/.env.example`.
  Set `SCRUPLE_ECASH_PASSPHRASE` before the wallet is first made, then make it:
  `scruple-ecash-teller init --network mainnet --mint <url> --federation <id> --wallet-dir <dir>`.
- **Stocking the house wallet.** Players who deposit on-chain and withdraw
  ecash are paid from the house ecash wallet, so it needs a float. Ask the mint
  for an address (`fund-address` with `{"amount": grains}` on stdin, 5,000
  grains at least), pay it from any wallet, wait one confirmation, then
  `fund-claim` with `{"quote_id": "..."}`. Only the wallet that asked can claim.
- **Backups.** The helper never prints the wallet's 24 words. The backup is the
  wallet folder (the nightly job copies it) together with the passphrase, kept
  somewhere else.
- **On the server.** `create-scruple-ecash-wallet.sh` makes the passphrase,
  the note key and the wallet (as the app's user). `stock-scruple-ecash-wallet.sh`
  asks the owner for a note and adds it as float; on the owner's Mac,
  double-clicking `Stock LIVE house wallet.command` runs it over SSH.
  `scruple-go-live.sh` turns ecash on for a release once the wallet exists.
- **Taking out your spare.** The admin page's Money tab has "Take out your
  spare": it pays spare house money (float and rake) out as an ecash note for
  the owner's own wallet. It never pays more than the spare as the last wallet
  check found it, less `SCRUPLE_ECASH_HOUSE_RESERVE_GRAINS` (10,000 by default,
  kept for mint fees), and never more than the house ecash wallet holds. Spare
  that sits on-chain in the hot wallet cannot be taken out this way. The note
  stays listed, and can be shown again, until a wallet has imported it.
- **Trying it first.** `node scripts/run-local-ecash.cjs` runs a local copy on
  the real mint with ecash as its only rail, everything kept in `.ecash-local/`.

## When something sticks

- **A withdrawal shows `in_flight` with a transaction id for a long time.**
  Look the id up on the node (RPC method `get_tx` with `{"txid": "..."}`, sent
  to `SCRUPLE_RPC` with the `X-Scruple-Cookie` header). If it is confirmed, the next
  pass finishes it. If the node says it does not know it, the server keeps
  re-broadcasting. If broadcasting keeps failing (`last_error` in the admin
  view), the usual cause is a reorg that moved one of the payment's input coins:
  Scruple identifies coins by position in the chain, so such a payment can never
  confirm. This needs a person: confirm on the node that the payment is not in
  the chain and cannot enter it, then release its coins with
  `scruple wallet clear-pending`, and settle with the player by hand. The server
  will not do this itself, because guessing wrong pays twice.
- **A withdrawal shows `reserved` with no transaction id.** It is waiting for a
  usable coin or for a float (see above). Check the alert text.
- **The breaker tripped.** Read the alert and the admin page. Resume payments
  only once the difference is explained; restarting does not clear it.
- **"A deposit credited on arrival has disappeared".** See Instant deposits.
- **The node restarted.** Nothing to do. The cookie is re-read on the next call.
- **Going back to play money or Lightning.** Empty the table first. With grains
  still on a table snapshot, the server refuses to start in another mode rather
  than turn them into play chips. Account balances stay in the `xsl_` tables and
  reappear when Scruple mode is switched back on.

## Rehearsal that was run (2026-12-12)

On a private devnet with test coins: two signed-in players each received a
personal address. One transaction paid 150,000 grains to the first and 300,000
to the second: the first was credited within seconds with no block mined, and
could not withdraw until it was buried; the second was shown at 0 and 1
confirmations and credited at 2. Both bought in for 100,000 grains and played
three hands at 500/1,000; each raked hand paid exactly 1% of its pot, and the
players' chips plus the rake always equalled what they sat down with. They
returned their stacks; three withdrawals (one sent at once, two queued behind
the only usable coin) all confirmed. Refused requests (wrong network address,
the site's own deposit address, an address without a checksum, below minimum,
above balance) moved nothing; a repeated request id returned the same payment.
At the end players were owed 0, the books difference was 0 with the rake shown
as house income, and the admin accounts view showed the two players down, between
them, exactly the rake. The helper's fee rules were exercised
separately (too-small leftover, fee above the limit, a second coin added to keep
the change, repeated and mismatched references).

Not covered by the rehearsal: a real reorg, a node outage in the middle of a
broadcast on a live network, and mainnet itself.
