# Scruple (XSL) runbook

How the Scruple table takes deposits and pays withdrawals, how to set it up, and
what to do when something sticks. Lightning is unchanged and described in
[lightning-runbook.md](lightning-runbook.md).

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

- **Scruple 1000** (`/scruple`) is the real-money table: blinds 500/1,000 grains,
  buy-in 20,000 to 100,000 grains. 100,000,000 grains are 1 XSL.
- **Station 100** stays up as a play-money table.
- `satoshistacks.com/` redirects to `/scruple`.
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
- **Breaker.** Pauses deposits, withdrawals and buy-ins until a restart and
  alerts the operator. Balances stay recorded.

`/health` returns 503 until the node and wallet answer. One failed pass is
tolerated; the cashier closes on the second.

`GET /api/admin/wallet` (header `x-admin-token`) shows `currency`, the `books`
figures, the breaker, and a `scruple` section: settings, the last wallet status
(`walletGrains`, `owedGrains`, `surplusGrains`), the number of deposit addresses,
and the 50 most recent withdrawals with their transaction ids.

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
3. **Hot wallet.** `SCRUPLE_PASSPHRASE=... scruple wallet new --wallet <path>`
   prints a 24-word backup once. Write it down offline; it is the only way to
   recover the coins if the server is lost. The file must be readable and
   writable by the app user, in a directory that user can write to (the helper
   keeps a lock file beside it).
4. **Settings.** Fill the Scruple section of `.env` (see `.env.example`). Set
   `REALMONEY_ENABLED=false`, an explicit `CORS_ORIGIN`, the two caps and an
   alert channel.
5. **Nginx.** `/scruple` must proxy to the app like `/station100`, and
   `location = /` should redirect to `/scruple`. `nginx-live.conf` shows both.
6. **Check.** `/health` is 200, `/api/tables` shows `scruple1000` with
   `depositsEnabled: true`, and the admin wallet view shows `status.ok: true`.
7. **Float and first deposit.** Send the float, then make one small deposit and
   one small withdrawal yourself before telling anyone.

Back up the wallet file and the database together. A database restored from
before a withdrawal was recorded, used with a wallet that already paid it, will
believe the grains are still owed.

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
- **The breaker tripped.** Read the alert and the admin view. Do not restart to
  clear it until the difference is explained.
- **The node restarted.** Nothing to do. The cookie is re-read on the next call.
- **Going back to play money or Lightning.** Empty the table first. With grains
  still on a table snapshot, the server refuses to start in another mode rather
  than turn them into play chips. Account balances stay in the `xsl_` tables and
  reappear when Scruple mode is switched back on.

## Rehearsal that was run (2026-12-12)

On a private devnet with test coins: two signed-in players each received a
personal address; payments from an outside wallet were shown at 1 confirmation
and credited at 2; both bought in for 100,000 grains, played hands at 500/1,000
with chips conserved, and returned their stacks; three withdrawals (one sent at
once, two queued behind the only usable coin) all confirmed; refused requests
(wrong network address, own deposit address, below minimum, above balance) moved
nothing; a repeated request id returned the same payment. At the end players
were owed 0, the books difference was 0, and the hot wallet held exactly the
fees collected minus the miner fees paid. The helper's fee rules were exercised
separately (too-small leftover, fee above the limit, a second coin added to keep
the change, repeated and mismatched references).

Not covered by the rehearsal: a real reorg, a node outage in the middle of a
broadcast on a live network, and mainnet itself.
