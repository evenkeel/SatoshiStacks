#!/bin/bash
# Puts an ecash note into the live site's HOUSE wallet as float: house money,
# credited to no player. The owner runs it in their own terminal, so the note
# is seen by nobody else:
#
#   ssh -t root@<server> /root/stock-scruple-ecash-wallet.sh
set -euo pipefail

APP_USER=satoshistacks
TELLER=/opt/scruple-ecash-teller/scruple-ecash-teller
WALLET=/var/lib/satoshistacks/scruple/ecash-wallet
PASSFILE=/root/scruple-ecash-wallet.passphrase
MINT=https://scruple.grownostr.org
FEDERATION=927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5

[ "$(id -u)" -eq 0 ] || { echo "Run as root."; exit 1; }
[ -f "$WALLET/wallet.json" ] || { echo "The house ecash wallet has not been created yet."; exit 1; }
teller() {
  runuser -u "$APP_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin SCRUPLE_ECASH_PASSPHRASE="$(cat "$PASSFILE")" \
    "$TELLER" "$1" --network mainnet --mint "$MINT" --federation "$FEDERATION" --wallet-dir "$WALLET"
}
field() { python3 -c 'import json,sys; print(json.loads(sys.stdin.readline() or "{}").get(sys.argv[1], ""))' "$1"; }

echo
echo "Stock the LIVE Satoshi Stacks house wallet (satoshistacks.com, real grains)"
echo
echo "In the Scruple app, send ecash to get a note that starts with scashA."
echo "Paste the note here and press Return:"
echo
read -r -p "> " NOTE
NOTE=$(printf '%s' "$NOTE" | tr -d '[:space:]')
if ! printf '%s' "$NOTE" | grep -Eq '^scashA[A-Za-z0-9_-]+$'; then
  echo; echo "That does not look like an ecash note (it should start with scashA). Nothing was done."; exit 1
fi
echo
echo "Taking the note to the mint. This takes a few seconds..."
REPLY=$(printf '{"token":"%s"}' "$NOTE" | teller receive || true)
if [ "$(printf '%s' "$REPLY" | field ok)" != "True" ]; then
  echo; echo "Not added: $(printf '%s' "$REPLY" | field error) ($(printf '%s' "$REPLY" | field code))."
  echo "If the mint could not be reached, try the same note again in a minute."; exit 1
fi
echo
echo "Added $(printf '%s' "$REPLY" | field received) grains to the house wallet (the mint kept $(printf '%s' "$REPLY" | field fee))."
echo "The house wallet now holds $(teller balance | field balance) grains."
echo
echo "Done. You can close this window."
