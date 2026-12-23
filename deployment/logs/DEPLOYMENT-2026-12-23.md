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

## Rollback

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
  raw error messages sent to clients, avatar pictures revealing tablemates'
  addresses, and the house still paying the mint's fee on deposits and on
  making a note.
