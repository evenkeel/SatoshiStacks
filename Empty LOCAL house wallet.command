#!/bin/sh
# Double-click this file to take everything out of the LOCAL test copy's house
# wallet as one ecash note.
cd "$(dirname "$0")" || exit 1
for node in /opt/homebrew/opt/node@24/bin/node /usr/local/opt/node@24/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$node" ] && [ -x "$node" ] && exec "$node" scripts/empty-local-house-wallet.cjs
done
echo "Node 24 was not found. Install it (see .nvmrc) and try again."
