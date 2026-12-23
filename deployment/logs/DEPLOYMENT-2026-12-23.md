# Deployment — December 23, 2026 (UTC)

Public site: https://satoshistacks.com, in "friends only" mode before and
after this release.

## Twenty-first release: `6bf47c9` (account page, missed blinds, the security review), 16:55 UTC

| | |
|---|---|
| Deployed (UTC) | 16:55, 23 December |
| Commit | `6bf47c9e2b1b260d78ab08d52d18c8a54370b4bf` (`main`, pull request #14, check passed) |
| Release folder | `/opt/satoshistacks-releases/6bf47c9` |
| Previous | `/opt/satoshistacks-releases/da41b96` |
| Backup | `/var/backups/satoshistacks/release-20261223T165515Z` |
| Nginx before | `/var/backups/satoshistacks/nginx-before-6bf47c9-20261223T165508Z.conf` |

- **What it changes.**
  - The account page is one short column; Withdraw and History fold away; a
    disclaimer closes it. New withdrawal wording. A click outside the account
    or profile dialog closes it. Chat lines can be selected and copied.
  - A `name@satoshistacks.com` identifier costs 1,000,000 grains from the
    account balance; the Lightning forwarding field is gone from the editor.
  - Missed blinds: a player who sits out past the big blind, or sits down at a
    running game, waits for the big blind or posts one to play the next hand.
  - No ratholing: for two hours a return to the table brings back at least the
    stack that left. A busted player buys back into the same seat.
  - Cancelling an ecash withdrawal returns the amount less the mint's two fees.
  - Security: table ids are validated before any handler; each connection has
    an event allowance; anonymous connections cannot chat or join the waitlist;
    qrcodejs and nostr-tools are served from the site and the content policy
    allows the site only; the app listens on 127.0.0.1; `ADMIN_TOKEN` has a
    16-character minimum (the live one has 64).
- **Prepared and tested on the server:** 587 tests, 584 pass, 3 skipped, 0 fail
  (Node 24.22.2). The release was unpacked from `git archive` of the merged
  commit; it was the first prepared from the owner's Linux machine, whose key
  was added to the server's `authorized_keys` the same day.
- **Nginx, changed by hand before the switch** (it works with either release):
  every block except the home page proxies to `127.0.0.1:3001` instead of
  `localhost:3001` (on this server `localhost` is also `::1`, where the new
  release does not listen); `/socket.io/` has `limit_req` and `limit_conn addr
  20`; `/.well-known/` forwards `X-Forwarded-For`. The home page block keeps
  `localhost` because `scruple-go-live.sh` checks for that line; nginx retries
  the other address when `::1` refuses. `nginx-live.conf` is the new copy.
- **New in the database** (created at start-up): `table_departures`,
  `xsl_identifier_purchases`, and the column `xsl_ecash_withdrawals.cancel_fee_charged`.
- **Checked a minute later, on the server:** `/health` ok with `walletReady:
  true`; PM2 online, 0 restarts; the app listens on `127.0.0.1:3001` only;
  wallet 12,474,985 (all ecash), owed 12,386,112, spare 88,873; books
  difference 0; breaker clear; site mode `friends`, nobody seated.
- **Checked from the public internet:** `/health`, `/`, `/silo1m` and
  `/.well-known/nostr.json` return 200; `/silo1m` loads `app.js?v=78`,
  `wallet-ui.js?v=25` and the two bundled libraries with no script from
  another server and no console errors; port 3001 does not answer from outside.
- **Not checked:** nothing was done with real grains on this release: no
  deposit, withdrawal, cancellation, identifier purchase or hand has been
  played on it yet. The missed-blind, ratholing and buy-back rules were run
  against Silo 1M's settings on a development machine, not on the live table.

## Twenty-second release: `e558bcd` (ecash only; who pays the mint), 17:53 UTC

| | |
|---|---|
| Deployed (UTC) | 17:53, 23 December |
| Commit | `e558bcd496febb809f498a94fa085fdd353695fb` (`main`, pull request #17, check passed) |
| Release folder | `/opt/satoshistacks-releases/e558bcd` |
| Previous | `/opt/satoshistacks-releases/6bf47c9` |
| Backup | `/var/backups/satoshistacks/release-20261223T175332Z` |

- **Fees: the site takes nothing on payments** (owner's decisions).
  - A deposit credits what the mint passed on for the note: the player pays
    the mint's 1-grain swap fee.
  - A withdrawal note is for exactly the amount. The house pays the mint for
    making it (the one fee the house covers); the mint takes 1 grain when the
    player's wallet imports it.
  - A cancelled note returns the amount less the two fees it cost.
  - Mint fees are never booked as house income. The books carry cancel fees
    on their own line; the admin page shows what players paid the mint and
    what the house paid, separately. An alert fires if making a note ever
    takes more than one swap (the house absorbs that).
- **On-chain deposits and withdrawals removed.** No deposit address, on-chain
  form or tabs; the on-chain socket requests are refused; the node client,
  the hot-wallet helper and its Rust source are deleted from the code.
  `SCRUPLE_ONCHAIN_ENABLED=true` is refused at start-up (the server's settings
  file has `false`). Past on-chain withdrawals still show under History.
- **Account page.** A green Withdraw button beside Deposit opens the
  withdrawal form; the buy-in button is gone (buying in is done at the table).
- **Prepared and tested on the server:** 571 tests, 568 pass, 3 skipped, 0 fail.
- **New in the database:** the column `xsl_ecash_deposits.credited`.
- **Checked a minute later, on the server:** `/health` ok with `walletReady:
  true`; PM2 online, 0 restarts; mint verified at start-up (mainnet, 4 of 5
  guardians, swap fee 1 grain); wallet 12,474,983 (all ecash), owed
  12,386,110, spare 88,873; books difference 0, house income 0, mint fees on
  cancelled notes 2; breaker clear; alerts go to Nostr; site mode `friends`,
  nobody seated. (Between the two releases today the owner withdrew and
  cancelled once: the 2 grains are that cancel's mint fees, and the spare did
  not move.)
- **Checked from the public internet:** `/health` 200; `/silo1m` loads
  `app.js?v=80` and `wallet-ui.js?v=27`, which carries the new withdrawal
  wording and no on-chain form.
- **Not checked:** no deposit or withdrawal has been made on this release, so
  the new deposit credit (note less 1 grain) has not been seen with real grains.
- **Left on the server, unused by the app:** the Scruple node service, the
  hot wallet (911,772 grains, the owner's) and `/opt/scruple-teller`.
  `scruple-go-live.sh` still checks that the node runs and the hot wallet
  opens, so neither can be retired until that script is changed.
- **Rollback:** `pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261223T175332Z/rollback.config.json && pm2 save`.
  The previous release credits deposits in full again; deposits made on this
  release keep the amount they were credited.

## The go-live script no longer needs the node, 20:55 UTC

`/root/scruple-go-live.sh` was replaced (the old one is kept as
`scruple-go-live.sh.before-node-retirement`); `deployment/scruple-go-live.sh` is
the same file. It no longer checks the Scruple node, the hot wallet or the
signing helper, requires the house ecash wallet instead of treating it as
optional, refuses a release that still expects the on-chain rail, and takes
the node's settings and the hot wallet's passphrase out of the next release's
`.env`. `CHECK_ONLY=1` runs the checks and changes nothing.

Checked on the server: `CHECK_ONLY=1 /root/scruple-go-live.sh e558bcd` passed
and changed nothing (same release, no new backup, site healthy); the older
`6bf47c9` was refused. Not checked: a real switch with the new script (the next
release will be the first), and the script with the node actually stopped; it
no longer contains any reference to the node.

At that point the node was still running. See the runbook, "Retiring the
node", for what to keep (the hot wallet file and its passphrase, which control
the owner's grains still on-chain).

## The node retired, 23:48 UTC

The owner ran `systemctl disable --now scruple-node`. The service stopped
cleanly at 23:48:46 UTC and is disabled, so it does not start on a reboot.

Checked at 23:49 UTC: the service is `inactive` and `disabled`; the app is
online with no restarts; `/health` answers ok with the house wallet ready; the
public page loads. Not checked: a deposit or withdrawal, or a go-live run, with
the node stopped.

Only the service is off. The node's program and chain data are still on the
server, and so are `/var/lib/satoshistacks/scruple/hot-wallet.json` and
`/root/scruple-hot-wallet.passphrase`. Keep those two until the owner's on-chain
grains (911,772 at the float address plus 4,999,394 of change) are moved.

To start it again: `systemctl enable --now scruple-node`.

## Rollback of the twenty-first release

`pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261223T165515Z/rollback.config.json && pm2 save`

The previous release listens on every address, so the Nginx change can stay.
To undo it as well:
`cp -p /var/backups/satoshistacks/nginx-before-6bf47c9-20261223T165508Z.conf /etc/nginx/sites-available/satoshistacks && systemctl reload nginx`

The new tables and column are ignored by the previous release. A cancellation
made on this release keeps its smaller refund after a rollback.

## A key removed from the server, 16:58 UTC

`/root/.ssh/authorized_keys` held a key labelled `claude-hashboards-recon`
(ED25519, `SHA256:777dQ/zv9rS8uGAka4kDdIh0UihqC6Tgj7Gvs6eGA+o`). The owner did
not recognise it and this project stands alone from Hashboards, so it was
removed. In the last 30 days it had logged in as root six times, all on 13
December between 15:16 and 15:23 UTC, from `68.106.84.93`. Every other root login in
those 30 days came from that same address, so it was used from the owner's own
network, not from outside. The file before
the change is kept at `/root/.ssh/authorized_keys.before-revoke-20261223T165823Z`.
Three keys remain, all the owner's: `allens-macbook-air` (it had no label until
17:02 UTC, when one was added; the key itself is unchanged),
`allens-imac-satoshistacks` and `allen@hoss`.

## Still open

- `scruple-go-live.sh` still expects `proxy_pass http://localhost:3001;` in the
  home page block. Changing that block to `127.0.0.1` needs the script changed
  with it.
- From the review, not done: a sign-in signature relayed from a phishing page,
  raw error messages sent to clients, and avatar pictures revealing tablemates'
  addresses.
- The ledger module still contains its on-chain logic, shown an empty chain;
  removing it is a separate change to money code.
