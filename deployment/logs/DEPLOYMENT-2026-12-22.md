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
