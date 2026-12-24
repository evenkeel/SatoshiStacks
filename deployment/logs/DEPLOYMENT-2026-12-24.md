# Deployment — December 24, 2026 (UTC)

Public site: https://satoshistacks.com, open before and after this release.

## Twenty-third release: `63ef228` (table play, top-ups, heads-up rake-free, rebuy pause), 15:10 UTC

| | |
|---|---|
| Deployed (UTC) | 15:10, 24 December |
| Commit | `63ef228f287ca62e9d40a0cde0922633afa99c0b` (`main`, pull requests #21 and #22, checks passed) |
| Release folder | `/opt/satoshistacks-releases/63ef228` |
| Previous | `/opt/satoshistacks-releases/e558bcd` |
| Backup | `/var/backups/satoshistacks/release-20261224T151022Z` |

- **What it changes** (after the owner's first real-money session on 23 December).
  - Fold asks first when checking is free. Enter in the amount box places the
    bet. Hot keys on the player's turn, with a switch in the menu.
  - The player's hand is named on their own cards, with the kicker when the top
    card is on the board. The pot total sits just under the board. A bigger
    chat typing box on desktop.
  - "The next hand starts shortly" no longer flashes after a preflop fold.
  - "Your note has been cashed." when an ecash note is collected.
  - **Rake:** a hand dealt to only two players is not raked
    (`SCRUPLE_RAKE_MIN_PLAYERS`, 3). The rate and cap are unchanged.
  - **Top-ups:** a seated player adds chips from the account up to the table
    maximum, at once between hands or when the hand they are in ends.
  - **Rebuy pause:** after a bust the next deal waits up to 30 seconds for the
    player to buy back in; their buy-in dialog opens by itself.
  - `poker-game.js` changed for the rake rule, `topUpChips` and the next-hand
    scheduling; each change was audited before its merge (see the two pull
    requests). Nothing in the betting or settlement path.
- **Prepared and tested on the server:** unpacked from `git archive` of the
  merged commit, `npm ci` with Node 24.22.2, then 591 tests: 588 pass, 3
  skipped, 0 fail, before any live settings were copied in.
- **Switched with `/root/scruple-go-live.sh 63ef228`** (the first real switch
  with the script that needs no node), after `CHECK_ONLY=1` passed. Nobody was
  seated. Nginx was not changed by it.
- **Settings:** the live `.env` sets none of the rake figures, so the code's
  defaults apply: 2.5%, at most 20,000 grains, heads-up free. Nothing new in
  the database.
- **Checked a minute later, on the server:** `/health` ok with `walletReady:
  true`; PM2 online, 0 restarts, running as the release above; the app listens
  on `127.0.0.1:3001` only; mint verified at start-up (mainnet, 4 of 5
  guardians, swap fee 1 grain); wallet 10,375,057, owed 9,415,447, spare
  959,610 (of which rake 870,746); books difference 0; breaker clear; alerts go
  to Nostr; site open, nobody seated.
- **Checked from the public internet:** `/health`, `/silo1m`, `/station100`,
  `/api/site-status` and `/.well-known/nostr.json` return 200 and `/` sends
  visitors on to the table; `/silo1m` reports version `63ef228f287c` and loads
  `app.js?v=82`, `wallet-ui.js?v=28`, `hand-name.js?v=1` and
  `arcade.css?v=14`; the served `app.js` carries the fold warning, the top-up
  dialog and the rebuy notice; port 3001 does not answer from outside.
- **Not checked:** nothing has been done with real grains on this release. No
  hand, top-up, bust or rebuy has been played on the live table, and no
  deposit or withdrawal made. The top-up and bust buy-in dialogs have only
  been exercised through server tests and, for the bust, on a play-money table
  on a development machine. The phone layout was not looked at.
- **Rollback:** `pm2 delete satoshistacks && pm2 start /var/backups/satoshistacks/release-20261224T151022Z/rollback.config.json && pm2 save`.
  The previous release rakes heads-up hands again and has no top-up; a
  top-up already made stays where it is (it is an ordinary account-to-table
  transfer in the books).
