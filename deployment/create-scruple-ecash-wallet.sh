#!/bin/bash
# Creates the live site's house ecash wallet. Safe to run again: it never
# replaces a wallet, passphrase or key that already exists.
#
#   /root/create-scruple-ecash-wallet.sh
#
# Before this runs: the ecash helper is installed at $TELLER. It makes a random
# passphrase for the wallet file and a random key for stored withdrawal notes,
# each in a root-only file, then creates the wallet as the app's user and joins
# the mint. Nothing secret is printed. The helper never shows the wallet's 24
# words: the backup is the wallet folder together with the passphrase file.
set -euo pipefail
umask 077

APP_USER=satoshistacks
TELLER=/opt/scruple-ecash-teller/scruple-ecash-teller
WALLET=/var/lib/satoshistacks/scruple/ecash-wallet
PASSFILE=/root/scruple-ecash-wallet.passphrase
KEYFILE=/root/scruple-ecash-note.key
MINT=https://scruple.grownostr.org
FEDERATION=927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5

say()  { echo "[ecash-wallet] $*"; }
fail() { echo "[ecash-wallet] STOPPED: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || fail "run as root"
[ -x "$TELLER" ] || fail "the ecash helper is not installed at $TELLER"

[ -s "$PASSFILE" ] || { openssl rand -hex 32 > "$PASSFILE"; say "made a wallet passphrase ($PASSFILE)"; }
[ -s "$KEYFILE" ]  || { openssl rand -hex 32 > "$KEYFILE";  say "made a note key ($KEYFILE)"; }
chmod 600 "$PASSFILE" "$KEYFILE"

install -d -m 700 -o "$APP_USER" -g "$APP_USER" "$WALLET"
teller() {
  runuser -u "$APP_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin SCRUPLE_ECASH_PASSPHRASE="$(cat "$PASSFILE")" \
    "$TELLER" "$1" --network mainnet --mint "$MINT" --federation "$FEDERATION" --wallet-dir "$WALLET"
}
if [ -f "$WALLET/wallet.json" ]; then say "the wallet already exists; checking it opens"; else say "creating the wallet and joining the mint"; fi
teller init | grep -q '"ok":true' || fail "the wallet could not be created or opened (is the mint reachable?)"
grep -q '"format":"plain"' "$WALLET/wallet.json" && fail "the wallet file is not encrypted"
say "balance: $(teller balance)"
