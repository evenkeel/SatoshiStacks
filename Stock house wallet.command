#!/bin/sh
# Double-click this file to add ecash to the local site's house wallet.
cd "$(dirname "$0")" || exit 1
for node in /opt/homebrew/opt/node@24/bin/node /usr/local/opt/node@24/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$node" ] && [ -x "$node" ] && exec "$node" scripts/stock-house-wallet.cjs
done
echo "Node 24 was not found. Install it (see .nvmrc) and try again."
