# Deployment — December 22, 2026 (UTC)

Public site: https://satoshistacks.com, still closed behind the "under
construction" screen. This release adds Scruple ecash and puts back what backs
the owner's balance.

## Release (the fifteenth)

| | |
|---|---|
| Deployed (UTC) | 02:10, 22 December |
| Commit | `1dff7807e6159b28ae8df3cd853fc7c807c4b16b` (branch `ecash`, pull request #12, check passed) |
| Release folder | `/opt/satoshistacks-releases/1dff780` |
| Previous | `/opt/satoshistacks-releases/081e4fa` |
| Backup | `/var/backups/satoshistacks/release-20261222T021002Z` |

551 tests ran on the server before the live settings were copied in: 548
passed, 3 skipped (two live-mint tests and the built-helper test).

New on the server:
- `/opt/scruple-ecash-teller/scruple-ecash-teller`, built on the owner's Mac
  with `cargo zigbuild` for `x86_64-unknown-linux-gnu.2.31` from upstream
  `scruple-mint@e5d110f` (sha256 `0487b699…0105467a`).
- The house ecash wallet in `/var/lib/satoshistacks/scruple/ecash-wallet`,
  encrypted, owned by the app's user. Its passphrase and the note key are in
  root-only files (`/root/scruple-ecash-wallet.passphrase`,
  `/root/scruple-ecash-note.key`).
- `/root/create-scruple-ecash-wallet.sh`, `/root/stock-scruple-ecash-wallet.sh`
  and the new `/root/scruple-go-live.sh` (the old one is kept as
  `scruple-go-live.sh.before-ecash`).
- Ecash settings in the release's `.env`: mint `https://scruple.grownostr.org`
  (mainnet, 4 of 5 guardians), federation `92799512…f0f9f5`.

## Why the breaker had tripped, and how it was cleared

At 01:21 UTC the running release tripped its circuit breaker: the hot wallet
held 911,772 grains while 10,411,112 were owed (all to the owner's own account,
the only one with a balance). The owner had opened the site's hot wallet in the
Scruple app and swapped 15,000,000 grains into ecash (transaction
`5157858e…b1cd3169`, block 5,045). It spent two 10,000,000-grain coins of the
hot wallet: the one at the float address and the owner's own deposit. 15,000,000
went to the mint and 4,999,394 came back as change to an address of the same key
that the site does not watch, so the site's count fell by 20,000,000, from
20,911,772 to 911,772. Nobody else's money was involved and the ledger was not
changed.

The fix used no manual edit. The owner put ecash into the new house ecash
wallet as float, in three notes: 6,199,999, 2,400,000 and 999,990 grains
received (9,599,989 in all). The release was started with
`RESET_BREAKER=1 /root/scruple-go-live.sh 1dff780`, which reset the breaker
once the new release answered; an ecash release counts the house ecash wallet
toward what backs player balances.

Checked on the server a minute later: health `ok` with `walletReady: true`;
wallet 10,511,761 (911,772 on-chain plus 9,599,989 ecash), owed 10,411,112,
spare 100,649; books difference 0; breaker clear; deposits and withdrawals
open; mint verified at start-up; process online with no restarts; site status
still closed. From the public internet: `/health` returns 200.

Not checked: an ecash deposit or withdrawal on the live site, and the
collecting-fee change with real grains anywhere.

## Sixteenth release: the owner withdrawal

Deployed 02:24 UTC: commit `b6ebf07a9c8d5999964e36b4b51aff9c2467666f` in
`/opt/satoshistacks-releases/b6ebf07`, backup
`/var/backups/satoshistacks/release-20261222T022404Z`; its rollback returns to
`1dff780`. 561 tests ran on the server first: 558 passed, 3 skipped. It is the
running release.

The admin page's Money tab has "Take out your spare": spare house money paid
out as an ecash note, never more than the spare less a 10,000-grain fee
reserve (see the runbook, "Ecash").

Checked on the server a minute later: health `ok`, wallet 10,511,761, owed
10,411,112, spare 100,649, books difference 0, breaker clear, no restarts, site
still closed; the money view offers 90,647 grains to take out. From the public
internet: `/health` returns 200 and the admin page carries the new card. Before
release the card was used in a browser on a pretend-money copy (a stand-in
helper, no mint). Not checked: an owner withdrawal with real grains.

## A withdrawal the site could not pay, and the site closed again

The owner reopened the site at 02:28 UTC and closed it again at 02:43. As a
player he had asked to withdraw his whole balance, 10,411,112 grains, as ecash.
The house ecash wallet held 9,599,989; the rest of what backed the balance was
on-chain. The sixteenth release accepted the request, reserved the balance, and
then waited for ecash (`INSUFFICIENT_FUNDS`) with no way to cancel. No note was
made and the books stayed balanced, but the player saw a balance of 0 and a
withdrawal he could not use or undo.

## Seventeenth release: no unpayable withdrawals, cancelling, alerts

Deployed 03:09 UTC: commit `40465e6fa30e0a5c50c28250fdba2a29711550c3` (branch
`alerts-and-contact`) in `/opt/satoshistacks-releases/40465e6`, backup
`/var/backups/satoshistacks/release-20261222T030953Z`; its rollback returns to
`b6ebf07`. 567 tests ran on the server first: 564 passed, 3 skipped.

- An ecash withdrawal larger than the house ecash wallet can pay is refused
  before anything is reserved. A withdrawal still waiting, whose last try sent
  nothing, can be cancelled by its player or returned to them from the admin
  page.
- Wallet alerts go to the owner's Nostr account (`ALERT_NOSTR_NPUB`, set in
  `/root/satoshistacks-settings.env`, which `scruple-go-live.sh` now applies to
  every release). A test alert was accepted by the relays. A new warning is sent
  when the spare falls below 10,000 grains.
- The menu, the account panel and the closed-site page give
  support@satoshistacks.com and Hootie on Nostr.

A first attempt at this release (commit `a354e1a`) stopped itself: the
card-privacy simulation failed once on the server. Caught with the table's
state printed, it was the test's own rule misjudging a hand that had already
been shown at a showdown after the other shown player left the table. The
engine was not changed; the test was corrected and ran 240 times without
failing. The unused folder `/opt/satoshistacks-releases/a354e1a` remains.

After the release, withdrawal 4 was returned to the owner's account from the
admin route (10,411,112 grains; state `cancelled`). Checked: health `ok`,
wallet 10,511,761, owed 10,411,112, books difference 0, breaker clear, no
withdrawal waiting, site closed, log line "Wallet alerts go to: nostr".

## Eighteenth release: ecash only

The owner asked for on-chain deposits to go, and then for ecash to be the only
rail, so that what the site can pay is one number. He first added 899,999
grains of ecash float (the house ecash wallet then held 10,499,988 against
10,411,112 owed). `SCRUPLE_ONCHAIN_ENABLED=false` was added to
`/root/satoshistacks-settings.env`. From this release the site does not use the
Scruple node or the on-chain hot wallet: no on-chain deposits or withdrawals,
and the 911,772 grains in the hot wallet no longer count toward what backs
player balances. They remain the owner's, under the hot wallet's key. A payment
sent to an old deposit address is not credited.

## Rollback

To the fifteenth release (`1dff780`):
`pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261222T022404Z/rollback.config.json && pm2 save`

To the release before ecash (`081e4fa`):
`pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261222T021002Z/rollback.config.json && pm2 save`

That release does not count the house ecash wallet, so it would trip
its breaker again at once. Going back only makes sense together with a decision
about the 9,599,989 grains in the house ecash wallet.

## Still open

- The owner's Scruple app holds the same key as the site's hot wallet. Two
  programs spending from one key can collide; the app should not spend from it.
  The swap's change, 4,999,394 grains, sits on-chain at
  `xsl1puy885mcq4d5wytyxscnfcz4g6pgfk4v7lj7zkpuw4nqsyfrvzmqqxps0hr`, an address
  of that key which the site does not watch. It is house money that the site
  does not count.
- No alert channel is configured.
- Backups are still not copied off the server. The server still runs the old
  nightly backup script, which does not copy the wallet files.
- The mint and wallet code are unaudited upstream; the house ecash wallet now
  holds 9.6 million grains.

## Nineteenth release: `b17d849` (friends only), 12:59 UTC

- **What it adds.** A third setting for the owner's switch, "Friends only": the
  bare site address shows the construction screen, the table addresses work
  for whoever has the link. It is not a lock; `/silo1m` is a known address.
- **Nginx.** `location = /` is now proxied to the app (it used to redirect to
  `/silo1m` itself), and every other outside address redirects to `/`.
  `nginx-live.conf` is the new copy. `/root/scruple-go-live.sh` was replaced;
  the old one is kept as `scruple-go-live.sh.before-friends`.
- **Prepared and tested on the server:** 568 tests, 565 pass, 3 skipped, 0 fail.
  The first run of the go-live script stopped before changing anything because
  the release folder had no `RELEASE_SHA` file; it was added and the run repeated.
- **Backup:** `/var/backups/satoshistacks/release-20261222T125910Z`.
- **Checked a minute later:** `/health` 200; `/` and `/silo1m` both show the
  construction screen (the site was left fully closed, mode `closed`);
  an unknown address redirects to `/`; wallet 10,499,988, owed 10,411,112,
  spare 88,876; books difference 0; breaker clear; PM2 online, 0 restarts.
- **Not done:** the Friends only setting has not been switched on; that is the
  owner's button on the admin page.

## Twentieth release: `da41b96` (plain withdrawal notes), 13:20 UTC

- **What it changes.** An ecash withdrawal note is for exactly the amount
  withdrawn again; the house no longer adds the mint's swap fee to it (owner's
  decision). The withdraw screens say "The mint charges a 1 gr processing fee."
  Notes made with the extra keep working and still credit only the amount if
  deposited back. The owner's own withdrawal still adds the fee.
- **Prepared and tested on the server:** 568 tests, 565 pass, 3 skipped, 0 fail.
- **First go-live attempt refused:** one player was seated (the site was in
  friends-only mode). Nothing changed. Run again once the owner said the table
  was empty.
- **Backup:** `/var/backups/satoshistacks/release-20261222T132019Z`.
- **Checked a minute later:** `/health` 200; `/` shows the construction screen
  and `/silo1m` the table (mode `friends`, seen live for the first time); the
  page loads `wallet-ui.js?v=23` with the new wording; wallet 10,474,986, owed
  10,386,112, spare 88,874; books difference 0; breaker clear; PM2 online,
  0 restarts.
- **Not checked:** no withdrawal has been made on this release yet.
