#!/bin/sh
# Double-click this file to move the LOCAL test copy's unused ecash notes into
# the LIVE site's house wallet. No copying or pasting.
cd "$(dirname "$0")" || exit 1
for node in /opt/homebrew/opt/node@24/bin/node /usr/local/opt/node@24/bin/node "$(command -v node 2>/dev/null)"; do
  [ -n "$node" ] && [ -x "$node" ] && exec "$node" scripts/move-local-to-live.cjs
done
echo "Node 24 was not found. Install it (see .nvmrc) and try again."
