# Deployment — December 12, 2026

Public site: https://satoshistacks.com (redirects to https://satoshistacks.com/silo1000)

The site now runs on Scruple (XSL) instead of Lightning. Two application
releases went out a few minutes apart, plus new server pieces. Real Scruple
deposits and withdrawals are enabled.

## Releases

| | First | Second (current) |
|---|---|---|
| Deployed (UTC) | 20:15:38 | 20:19:35 |
| Commit | `e56148d53529175fcc31c38e5f916e5c49e07a15` | `dfcc5d7b3d97ee2a0253dc5ee6f0ea49276a3c29` |
| Release folder | `/opt/satoshistacks-releases/e56148d` | `/opt/satoshistacks-releases/dfcc5d7` |
| Previous | `/opt/satoshistacks-releases/eb77484` | `/opt/satoshistacks-releases/e56148d` |
| Backup | `/var/backups/satoshistacks/release-20261212T201538Z` | `/var/backups/satoshistacks/release-20261212T201932Z` |

Both are on the local branch `scruple`, which was not on GitHub when they were
deployed: each release was unpacked on the server from `git archive` of the
exact commit, so GitHub CI did not run on them. Node runtime, PM2 process name,
app user and database path are unchanged (`node-v24.22.2`, `satoshistacks`,
`satoshistacks`, `/var/lib/satoshistacks/demo/satoshistacks.db`).

The second release fixed two things seen on the live page after the first: the
sign on the felt still showed the old lettering, and the tab title's
strikethrough landed one letter to the right.

A third release, front-end only, followed at 20:25:21 UTC: commit
`66f9465` in `/opt/satoshistacks-releases/66f9465`, backup
`/var/backups/satoshistacks/release-20261212T202521Z`, 445 tests passed on the
server first. The second release had written the title's strike as plain
tildes; this one strikes out "Satoshi" properly, with a form for Apple's system
font and the standard form elsewhere.

A fourth release followed at 20:39:37 UTC: commit `f55c8c9` in
`/opt/satoshistacks-releases/f55c8c9`, backup
`/var/backups/satoshistacks/release-20261212T203937Z`, 456 tests passed on the
server first. It removes the server's automatic posting of every finished hand
to Nostr and adds a **Share** button in the Hand History panel, so a hand
reaches Nostr only when a player posts it from their own account. It is the
running release. The manifest `current-release.json` has the exact details;
its rollback returns to `66f9465`.

Checked for the fourth release: the Share flow was run in a browser against a
local play-money server with relay posting replaced by a stub (dialog, a note
signed by the built-in key of an account made on the site, the result screen;
refusal when the key is gone after a reload; Share greyed out for hands the
player was not in). On the live site: health, the served files matching the
commit, 401 from the share route without a sign-in, and no posting code left
in the running release. Not checked: a real share reaching public relays, and
sharing with a browser-extension or remote signer.

Before this, the live database recorded 3 of 548 hands as posted by the site's
key, all on 2026-11-11. At the owner's request a deletion request (NIP-09,
event `7ea8a38e…57f920d`) was published from the site's key for those three
notes with `scripts/request-hand-note-deletion.cjs`. relay.damus.io, nos.lol
and relay.primal.net accepted it and no longer return the notes; a search of
those three relays for any other hand note by the site's key found none.
relay.nostr.band could not be reached at all, from the server or elsewhere, so
its copy (if it has one) is unconfirmed. Relays outside the site's list may
hold copies and are free to ignore deletion requests.

Sharing was afterwards checked at Silo 1000 specifically: a test deals and
settles a real hand at that table in Scruple mode and shares it through the
live route, and the whole flow was clicked through in a browser on the Silo
1000 page of a local Scruple-mode server (private devnet, relay posting
stubbed): instant test deposit, a raked hand against a scripted opponent, the
Share dialog, a note signed by the account's own key, the result screen.

A fifth release followed at 22:59:48 UTC: commit `b16c301` in
`/opt/satoshistacks-releases/b16c301`, backup
`/var/backups/satoshistacks/release-20261212T225948Z`, 466 tests passed on the
server first. It is the running release; its rollback returns to `f55c8c9`.

- Every deposit is credited on arrival. The 200,000-grain limit is gone; the
  bound is the hot-wallet cap (10,000,000 grains credited and unburied at once).
- A fee-bumped deposit (new transaction id, same coins) is recognised as the
  same deposit. Before this, it would have been credited a second time when
  the replacement confirmed. No deposit had been made on the live site when
  this was fixed (the grains ledger was empty), so nobody could have used it.
- Withdrawals are signed only when confirmed coins cover everything owed.
  Unconfirmed deposits hold all withdrawals back until they are in a block,
  unless the wallet's float covers them.
- An early-credited payment that can never arrive is reversed when the whole
  credit is still in the account.

Checked for the fifth release, on a private devnet with test coins: an
800,000-grain deposit credited with no block mined; the official wallet's
`bump-fee` replacing it (the node confirmed the original was gone and the
replacement paid the full amount); still one credit of 800,000 afterwards, the
tracking row pointing at the replacement, one notification to the player; a
withdrawal accepted but not signed while another player's deposit was
unconfirmed, then sent once that deposit was in a block; books balanced. The
original full rehearsal (hands, rake, three withdrawals) was re-run and passed.
On the live site: health, served files matching the commit, the admin view
showing instant deposits on with both limits at the hot-wallet cap, the new
database column present. Not checked: a real double-spend by a miner (only
simulated in tests), and anything on mainnet with real coins.

A sixth release followed at 23:15:20 UTC: commit `9114c82` in
`/opt/satoshistacks-releases/9114c82`, backup
`/var/backups/satoshistacks/release-20261212T231520Z`, 470 tests passed on the
server first. It is the running release; its rollback returns to `b16c301`.

- No cap on what a player may hold, deposit or withdraw. The two cap settings
  were removed from the live `.env`; the admin view shows all four limits at 0.
- A deposit that can never arrive is taken back from the player's account as
  far as it goes, and the rest as it returns from a table.
- Nginx now sends every address outside the app to `/silo1000`, not only the
  home page. `/opt/coming-soon.html` is still on disk, byte for byte, but is
  no longer served. `deployment/nginx-live.conf` is the new copy.
- `hootie@satoshistacks.com` resolves (NIP-05) to a new admin Nostr account,
  `npub1w5mza8rfd2wfpu2pjlfcucf6kck4z6n0eduj7mk4mqe47jfvjnlszjt3tg`. Its
  secret key was written only to a private file on the owner's computer. Its
  profile was published and accepted by nos.lol and relay.primal.net.

Checked on the live site: `/`, `/index.html`, `/coming-soon.html` and an
unknown path all return 302 to `/silo1000`, with and without www; the table
pages, admin page, health, images and scripts still return 200; the NIP-05
lookup returns the account's key for `hootie` and `Hootie`. One test, a
randomised card-privacy simulation unrelated to this change, failed its
coverage check once locally and passed on every rerun and on the server.

A seventh release followed at 23:24:31 UTC: commit `1e40531` in
`/opt/satoshistacks-releases/1e40531`, backup
`/var/backups/satoshistacks/release-20261212T232431Z`, 470 tests passed on the
server first. It is the running release; its rollback returns to `9114c82`.
It changes only the lockfile: ws 8.23.2, engine.io 6.6.13, engine.io-client
6.6.9 and socket.io-adapter 2.5.9, for high-severity advisories published
since CI last ran (they failed the audit step of the pull request's first
check). `npm audit --audit-level=high` is clean on the server. Five moderate
advisories remain in the Lightning packages, whose fix is a breaking upgrade
of code that is switched off. Before shipping, a full play-money hand was
played over real websockets locally (`scripts/smoke-local.cjs`); afterwards
the live page connected with no errors.

The branch was merged to `main` as pull request #5 (merge commit `557f790`)
after its check passed on `1e40531`. `main` and the running release have
identical files.

An eighth release followed at 23:35:14 UTC: commit `70c3e0d` (branch
`original-tab-icon`) in `/opt/satoshistacks-releases/70c3e0d`, backup
`/var/backups/satoshistacks/release-20261212T233514Z`, 470 tests passed on the
server first. It is the running release; its rollback returns to `1e40531`.
The browser tab shows the original icon and "Silo 1000 – Satoshi Stacks"
again, with no crossing out; the logo on the page, the sign on the felt and
the account screens keep the crossed-out branding. Checked on the live page.

The owner's float of 500,000 grains arrived at the hot wallet's own address in
block 2,452 (the first real coins on the site). The admin view counts it as
spare, with nothing owed to players, before and after the eighth release.

A ninth release followed at 23:52:24 UTC: commit `66af6e1` (branch
`show-signed-in-account`) in `/opt/satoshistacks-releases/66af6e1`, backup
`/var/backups/satoshistacks/release-20261212T235224Z`, 472 tests passed on the
server first. It is the running release; its rollback returns to `70c3e0d`.
The account panel and the deposit screen now open with "Signed in as": the
player's Nostr name, site identifier and npub, supplied by the server. Checked
in a browser on a local Scruple-mode server (both screens), and on the live
site that the served files match the commit and the wallet still reports the
float correctly.

A tenth release followed at 00:05:47 UTC on 13 December: commit `1a5eadc`
(branch `account-avatar-and-version`) in
`/opt/satoshistacks-releases/1a5eadc`, backup
`/var/backups/satoshistacks/release-20261213T000547Z`, 476 tests passed on the
server first. It is the running release; its rollback returns to `66af6e1`.

- The signed-in player's picture (their Nostr picture, else the house avatar
  for their key) is on every screen: in the header's account button with their
  name and balance, in a corner of the table on phones, and at the top of
  every money dialog with name, site identifier and npub.
- Pages now learn about releases. The server stamps each page with its release
  (`<meta name="app-version">`, from `RELEASE_SHA`), sends the same value on
  every socket connection, and serves the page with `Cache-Control: no-cache`.
  A page from an older release reloads itself when its player is idle and
  unseated, and otherwise shows "The site has been updated" with a Reload
  button. A page also reconnects by itself after the server closes its
  connection, which Socket.IO does not do on its own; before this release a
  page left open across a restart stayed disconnected until it was reloaded.
  Pages loaded before this release still need one manual reload.

Checked in a browser on a local Scruple-mode server: header button, account
and deposit dialogs, phone upright and on its side; an idle page reloaded
itself after a restart and stayed signed in; a page with a dialog open kept
its place and showed the notice. On the live site: the page carries
`app-version` `1a5eadc3c568` and `Cache-Control: no-cache`, a socket
connection is told the same version, and the served files match the commit.

The owner's first real deposit arrived just before this release: 500,000
grains in transaction `98570d0d…a0a9fd`, credited to his account from the
mempool at 23:59 UTC and confirmed in block 2,463. After the release the admin
view shows wallet 1,000,000, owed 500,000, spare 500,000, books difference 0,
payments open.

The owner's first real withdrawal followed at 00:15 UTC: 88,888 grains from his
account, 87,888 paid to his address after the 1,000-grain fee, transaction
`4b85eceb…010cce` (network fee 340), confirmed in block 2,468 and marked
succeeded at 00:17:18 after two confirmations. Afterwards: wallet 911,772,
owed 411,112, spare 500,660 (the float plus the fee less the network fee),
books difference 0.

An eleventh release followed at 00:23:38 UTC: commit `dcbbf51` (branch
`wide-account-dialog`) in `/opt/satoshistacks-releases/dcbbf51`, backup
`/var/backups/satoshistacks/release-20261213T002338Z`, 478 tests passed on the
server first. It is the running release; its rollback returns to `1a5eadc`.

- On a desktop the account screen is three columns (account, withdraw,
  activity) and the deposit screen two, in a wide dialog that does not scroll;
  money dialogs are centred on the table and kept inside the window. Phones
  keep the single column.
- A money button pressed while the connection is down now says the connection
  was lost and retries it, instead of "Sign in and reconnect" or nothing.

Checked in a browser on a local Scruple-mode server at 1440×860 and 1000×717
(no scrolling, dialog centre equal to the table centre where it fits) and at
phone size. On the live site the served files match the commit, the wallet
figures are unchanged by the switch, and the one page that was open
reconnected by itself.

A twelfth release followed at 00:51:50 UTC: commit `554bb96` (branch
`silo-1m`) in `/opt/satoshistacks-releases/554bb96`, backup
`/var/backups/satoshistacks/release-20261213T005150Z`, 482 tests passed on the
server first. It is the running release; its rollback returns to `dcbbf51`
(which knows Silo 1000, not Silo 1M: see the runbook on changing a table).

- **The Scruple table is now Silo 1M** at `/silo1m`: blinds 5,000/10,000
  grains, buy-in 200,000 to 1,000,000. Silo 1000 (`/silo1000`, 500/1,000,
  20,000 to 100,000) is retired; its address and every address outside the
  app redirect to `/silo1m`. The rake is unchanged: 1% of a pot that sees a
  flop, at most 3,000 grains.
- A table's chips live in its saved state, so a retired table's saved state
  is settled on start-up: stacks go back to accounts, the state is removed,
  and a table saved mid-hand stops the start. On this switch the saved state
  of Silo 1000 was empty and was removed (`[Recovery] Table silo1000 is
  retired: 0 stack(s) returned to accounts`).
- `/root/scruple-go-live.sh` was replaced by the release's copy (the old one
  is kept as `/root/scruple-go-live.sh.before-silo1m`): it follows a renamed
  table in Nginx, and its rollback clears an empty saved state the previous
  release would not know.
- The corner card's table name, stakes and seat count are centred under the
  logo, and the two pink drips under the cross-out line are gone from the
  felt logo.

Before the switch the whole flow was rehearsed at the new stakes on the
private devnet: 1,500,000 and 3,000,000 grains deposited, two 1,000,000 buy-ins
(190,000 refused), three raked hands at 5,000/10,000 (600 grains of rake),
three withdrawals, books at zero. After the switch, on the live site:
`/`, `/silo1000` and unknown addresses answer 302 to `/silo1m`;
`/api/tables` lists `silo1m` with the new stakes; the served files match the
commit; wallet 911,772, owed 411,112, spare 500,660, books difference 0,
payments open. No hand has been played for real grains at the new stakes yet.

A thirteenth release followed at 01:04:05 UTC: commit `e37d6cd` (branch
`rake-2-5-percent`) in `/opt/satoshistacks-releases/e37d6cd`, backup
`/var/backups/satoshistacks/release-20261213T010405Z`, 482 tests passed on the
server first. It is the running release; its rollback returns to `554bb96`.
The rake is now 2.5% of a pot that sees a flop, at most 20,000 grains (two big
blinds at Silo 1M); it was 1%, at most 3,000. No hand had been raked on the
live site before the change. Rehearsed on the private devnet (three hands,
500 grains each on 20,000-grain pots, books at zero); on the live site the
table reports `rakeBps` 250 and `rakeCap` 20000 to players, the admin view
shows the same, and the wallet figures are unchanged by the switch.

A fourteenth release followed at 01:54:38 UTC: commit `081e4fa` (branch
`under-construction`) in `/opt/satoshistacks-releases/081e4fa`, backup
`/var/backups/satoshistacks/release-20261213T015438Z`, 486 tests passed on the
server first. It is the running release; its rollback returns to `e37d6cd`.
It adds the "under construction" screen and the owner's switch for it (see
"Closing the site" in the runbook).

**The site was then closed at 01:54:41 UTC at the owner's request**, while
Scruple's ecash is being built in: `POST /api/admin/site {"closed": true}`
on the server. Checked from outside: `/`, `/silo1m`, `/silo1000`,
`/station100` and unknown addresses all show the construction screen (served
`no-store`, matching the commit); `/health`, `/api/site-status` and the Nostr
name lookup answer as before; a connection is told version
`081e4fa1c634-closed` and its seat and buy-in requests are refused. The switch
survives restarts and releases; reopening is the button at the top of the
admin page.

Money at that moment: the owner had deposited a further 10,000,000 grains to
his account at 01:25 UTC (transaction `018bb505…1caa62`, confirmed in block
2,484), and 10,000,000 more had arrived at a wallet address that is not a
player's, so it counts as spare. Wallet 20,911,772, owed 10,411,112 (all of it
in the owner's account, nobody seated), spare 10,500,660, books difference 0.

## What changed for players

- The home page goes to **Silo 1000**, a 500/1,000-grain table with a 20,000 to
  100,000 grain sit-down, played for real Scruple.
- Deposits go to a personal Scruple address and are credited within seconds
  (first release: up to 200,000 grains; fifth release: any size).
- Withdrawals go to any Scruple address, less a flat 1,000-grain fee.
- The house takes 1% of each pot that sees a flop, at most 3,000 grains.
- Station 100 is still there, for play money.
- The name is shown as Satoshi crossed out and Scruple written in.
- The coming-soon page file (`/opt/coming-soon.html`) is byte-for-byte what it
  was; it now only shows for paths that are not a table.

## New on the server

- **Scruple node** v0.0.6 (official Linux release, checksum verified) at
  `/opt/scruple/scruple`, run by systemd as `scruple-node` (enabled), data in
  `/var/lib/scruple/mainnet`, RPC on localhost only, outbound connections only,
  with `--txindex`. It was fully synced (block 2,404) before the switch.
- **Signing helper** `/opt/scruple-teller/scruple-teller`, built from
  `tools/scruple-teller` at these commits (SHA-256 `de7f3018…a9a69a`).
- **Hot wallet** `/var/lib/satoshistacks/scruple/hot-wallet.json`, encrypted,
  owned by the app user. The owner created it in their own terminal with
  `create-scruple-hot-wallet.sh`; the 24-word backup was shown only there. The
  wallet file's passphrase is in `/root/scruple-hot-wallet.passphrase` and in
  the release's `.env` (mode 640, `root:satoshistacks`).
- **PM2 environment**: `SCRUPLE_ENABLED=true`, `REALMONEY_ENABLED=false`,
  `DEPOSITS_ENABLED=true`, `WITHDRAWALS_ENABLED=true`.
- **Limits**: deposits pause when players are owed 10,000,000 grains (0.1 XSL);
  the same figure is the largest single withdrawal.
- **Nginx**: `/silo1000` is proxied like `/station100`, and `location = /`
  redirects to `/silo1000`. `deployment/nginx-live.conf` is the new copy; the
  previous file is in each backup folder as `nginx-satoshistacks.conf`.

## Verification

Before each switch: all tests passed on the server in a clean environment (443,
then 444) before the live `.env` was copied in; the node was on mainnet with
peers and synced; the helper opened the wallet as the app user; no player was
seated and no hand was running; the database (integrity-checked), the manifest,
the PM2 process list and the Nginx config were backed up.

After the second switch, from the public internet: `/` returned 302 to
`/silo1000`; `/silo1000`, `/station100` and `/admin` returned 200; the admin API
returned 401 without the token; `/health` reported `walletReady: true`;
`/api/tables` listed Silo 1000 as real money with deposits enabled; the page
and five assets matched commit `dfcc5d7` byte for byte; the page loaded in a
browser with the crossed-out sign on the felt and no console errors. On the
server: the process ran as `satoshistacks` from the new release with no
restarts; the admin money view showed the cashier open, the breaker clear, the
books at zero and the wallet check passing at the current block.

Before deployment the whole flow was rehearsed on a private devnet with test
coins (see `deployment/scruple-runbook.md`).

Not verified: restart after a
server reboot; operator alerts, because no alert channel is configured
(`ALERT_NTFY_URL` or `ALERT_NOSTR_NPUB`), so wallet alerts reach only the log.

Each switch dropped the connections of anyone watching the table. Until the
tenth release an open page did not reconnect by itself after that and had to
be reloaded; from the tenth release on it does.

## Rollback

To the first Scruple release:
`pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261212T201932Z/rollback.config.json && pm2 save`

To the pre-Scruple demo site (only while no player holds grains, which the
demo release knows nothing about):
`pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261212T201538Z/rollback.config.json && pm2 save`,
then `cp -p /var/backups/satoshistacks/release-20261212T201538Z/nginx-satoshistacks.conf /etc/nginx/sites-available/satoshistacks && systemctl reload nginx`.

## Still open

- No alert channel is configured.
- The nightly backup copies the database but not the wallet file. The 24 words
  recover the coins; the file also holds which payments were already signed.
- Backups are still not copied off the server.
