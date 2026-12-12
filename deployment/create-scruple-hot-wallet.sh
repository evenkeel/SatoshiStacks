#!/bin/bash
# Creates the Scruple hot wallet for the poker site. Run it YOURSELF, in your
# own terminal, as root on the server:
#
#     ssh -t root@<server> /root/create-scruple-hot-wallet.sh
#
# The 24-word backup is printed once, on your screen only. It is not written
# to any file and is never shown to anyone else. Whoever holds those words can
# spend everything in this wallet, from anywhere, so write them on paper.
#
# The wallet file is encrypted with a random passphrase that this script puts
# in a root-only file for the site to use. That passphrase is not the backup:
# the 24 words are.
set -euo pipefail
umask 077

SCRUPLE=/opt/scruple/scruple
DIR=/var/lib/satoshistacks/scruple
WALLET=$DIR/hot-wallet.json
PASSFILE=/root/scruple-hot-wallet.passphrase
APP_USER=satoshistacks

[ "$(id -u)" -eq 0 ] || { echo "Run this as root."; exit 1; }
[ -x "$SCRUPLE" ] || { echo "The Scruple program is not installed at $SCRUPLE."; exit 1; }
if [ -e "$WALLET" ]; then
  echo "A hot wallet already exists at $WALLET. Nothing was changed."
  exit 1
fi
[ -t 1 ] || { echo "Run this in a terminal (ssh -t ...), so the words appear on your screen only."; exit 1; }

install -d -o "$APP_USER" -g "$APP_USER" -m 700 "$DIR"
openssl rand -hex 32 | tr -d '\n' > "$PASSFILE"
chmod 600 "$PASSFILE"

clear 2>/dev/null || true
echo "============================================================"
echo " Creating the hot wallet for the poker site."
echo " Get a pen. The 24 words below are shown ONCE."
echo "============================================================"
echo
SCRUPLE_PASSPHRASE="$(cat "$PASSFILE")" "$SCRUPLE" wallet new --wallet "$WALLET"
chown -R "$APP_USER:$APP_USER" "$DIR"
chmod 600 "$WALLET"

echo
echo "------------------------------------------------------------"
echo " Write the 24 words down on paper now, in order."
echo " Do not photograph them, paste them anywhere, or send them to anyone,"
echo " including an AI assistant."
echo "------------------------------------------------------------"
read -r -p " Press Enter once they are written down. The screen will be cleared. " _ </dev/tty
clear 2>/dev/null || true
ADDRESS=$(SCRUPLE_PASSPHRASE="$(cat "$PASSFILE")" "$SCRUPLE" wallet list --network mainnet --wallet "$WALLET" | grep -o 'xsl1p[0-9a-z]*' | head -1)
[ -n "$ADDRESS" ] || { echo "The wallet was created but its address could not be read. Tell Claude."; exit 1; }
echo "The hot wallet is ready."
echo
echo " Its own address (for the float you send it, never given to a player):"
echo "   $ADDRESS"
echo
echo " To check your backup later on another computer:  scruple wallet recover"
echo " The first address it shows must be the one above."
echo
echo " Next: tell Claude the wallet is created."
