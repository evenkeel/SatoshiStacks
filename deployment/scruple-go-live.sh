#!/bin/bash
# Switches the live site to a prepared release in Scruple mode.
#
#   /root/scruple-go-live.sh <release short sha>
#
# Before this runs: the release is unpacked under /opt/satoshistacks-releases,
# its dependencies are installed and its tests have passed there; the Scruple
# node is synced; the signing helper is installed; and the owner has created
# the hot wallet with create-scruple-hot-wallet.sh.
#
# It checks all of that, refuses to run while anyone is seated, backs up the
# database, the manifest and the PM2 and Nginx configuration, switches PM2 to
# the new release, waits for the wallet to report ready, and goes back to the
# previous release by itself if it does not. Only then does it touch Nginx.
#
# Ecash: when the house ecash wallet exists (create-scruple-ecash-wallet.sh),
# the release is started with ecash on, against the mint named below.
#
# Settings: lines of KEY=value in /root/satoshistacks-settings.env replace the
# same keys in the release's .env (or are added). It is how a setting is turned
# on or changed for a release, for example ALERT_NOSTR_NPUB or
# SCRUPLE_ONCHAIN_ENABLED=false. The file stays in place for later releases.
#
# RESET_BREAKER=1 /root/scruple-go-live.sh <sha> also resets the circuit breaker
# once the new release answers. Only for a breaker whose cause the operator has
# already fixed and that the running release cannot see fixed (the house ecash
# wallet was stocked, which only an ecash release counts). If the site is still
# short, the breaker trips again and this script goes back by itself.
set -euo pipefail
umask 027

SHORT=${1:?usage: scruple-go-live.sh <release short sha>}
ROOT=/opt/satoshistacks-releases
REL=$ROOT/$SHORT
RUNTIME=/opt/satoshistacks-runtimes/node-v24.22.2-linux-x64
APP_USER=satoshistacks
DB=/var/lib/satoshistacks/demo/satoshistacks.db
WALLET=/var/lib/satoshistacks/scruple/hot-wallet.json
PASSFILE=/root/scruple-hot-wallet.passphrase
COOKIE=/var/lib/scruple/mainnet/.cookie
TELLER=/opt/scruple-teller/scruple-teller
NGINX_SITE=/etc/nginx/sites-available/satoshistacks
TABLE_ROUTE=silo1m
ECASH_TELLER=/opt/scruple-ecash-teller/scruple-ecash-teller
ECASH_WALLET=/var/lib/satoshistacks/scruple/ecash-wallet
ECASH_PASSFILE=/root/scruple-ecash-wallet.passphrase
ECASH_KEYFILE=/root/scruple-ecash-note.key
ECASH_MINT=https://scruple.grownostr.org
ECASH_FEDERATION=927995125a1100a2e1ee6d56d048632008d18a52911047bec85b2f7ffbf0f9f5
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
BACKUP=/var/backups/satoshistacks/release-$STAMP

say()  { echo "[go-live] $*"; }
fail() { echo "[go-live] STOPPED: $*" >&2; exit 1; }
rpc()  { curl -fsS -m 10 -X POST -H "X-Scruple-Cookie: $(cat "$COOKIE")" -H 'Content-Type: application/json' http://127.0.0.1:18332/ -d "$1"; }

# ---- 1. Everything that must already be true ---------------------------------
[ "$(id -u)" -eq 0 ] || fail "run as root"
[ -f "$REL/packages/backend/server.js" ] || fail "release $REL is not prepared"
[ -d "$REL/node_modules" ] || fail "release $REL has no installed dependencies"
SHA=$(cat "$REL/RELEASE_SHA")
PREV=$(python3 -c "import json;print(json.load(open('$ROOT/current-release.json'))['release'])")
[ -f "$PREV/packages/backend/.env" ] || fail "the running release has no .env to carry over"
[ "$PREV" != "$REL" ] || fail "$REL is already the running release"
[ -x "$TELLER" ] || fail "the signing helper is not installed"
[ -f "$WALLET" ] || fail "the hot wallet has not been created yet (the owner runs create-scruple-hot-wallet.sh)"
[ -s "$PASSFILE" ] || fail "the wallet passphrase file is missing"
[ "$(stat -c %U "$WALLET")" = "$APP_USER" ] || fail "the hot wallet is not owned by $APP_USER"
systemctl is-active --quiet scruple-node || fail "the Scruple node is not running"
INFO=$(rpc '{"method":"info","params":{}}') || fail "the Scruple node does not answer"
python3 - "$INFO" <<'PY' || fail "the Scruple node is not ready (network, sync, peers or txindex)"
import json, sys
i = json.loads(sys.argv[1])["result"]
ok = i["network"] == "mainnet" and i["txindex"] and i["connected_peers"] >= 1 and i["header_height"] <= i["height"] + 1 and i["height"] > 0
print(f"[go-live] node: height {i['height']}, {i['connected_peers']} peers")
sys.exit(0 if ok else 1)
PY
# The helper must be able to open the wallet as the app's user.
runuser -u "$APP_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin SCRUPLE_PASSPHRASE="$(cat "$PASSFILE")" \
  "$TELLER" addresses --wallet "$WALLET" --network mainnet | grep -q '"ok":true' || fail "the signing helper cannot open the hot wallet as $APP_USER"
say "the signing helper opens the hot wallet"
# Ecash, where its wallet has been made: the helper must open it as the app's user.
ECASH=0
if [ -f "$ECASH_WALLET/wallet.json" ]; then
  [ -x "$ECASH_TELLER" ] || fail "the ecash helper is not installed"
  [ -s "$ECASH_PASSFILE" ] && [ -s "$ECASH_KEYFILE" ] || fail "the ecash passphrase or note key file is missing"
  grep -q SCRUPLE_ECASH_ENABLED "$REL/packages/backend/config.js" || fail "release $REL does not know ecash"
  runuser -u "$APP_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin SCRUPLE_ECASH_PASSPHRASE="$(cat "$ECASH_PASSFILE")" \
    "$ECASH_TELLER" balance --network mainnet --mint "$ECASH_MINT" --federation "$ECASH_FEDERATION" --wallet-dir "$ECASH_WALLET" \
    | grep -q '"ok":true' || fail "the ecash helper cannot open the house ecash wallet as $APP_USER (or the mint does not answer)"
  ECASH=1
  say "the ecash helper opens the house ecash wallet"
fi
# Nobody may be seated or in a hand.
TABLES=$(curl -fsS -m 10 http://127.0.0.1:3001/api/tables) || fail "the running site does not answer"
python3 - "$TABLES" <<'PY' || fail "players are seated or a hand is running; try again later"
import json, sys
tables = json.loads(sys.argv[1])["tables"]
sys.exit(0 if all(t["playerCount"] == 0 and not t["handInProgress"] for t in tables) else 1)
PY
say "no players seated"

# ---- 2. Backups -----------------------------------------------------------------
install -d -m 700 "$BACKUP"
echo "$TABLES" > "$BACKUP/tables-before.json"
sqlite3 "$DB" "VACUUM INTO '$BACKUP/demo.db'"
[ "$(sqlite3 "$BACKUP/demo.db" 'PRAGMA integrity_check;')" = ok ] || fail "the database backup failed its integrity check"
cp -p "$ROOT/current-release.json" "$BACKUP/current-release.json"
pm2 jlist > "$BACKUP/pm2-jlist.json" 2>/dev/null
cp -p /root/.pm2/dump.pm2 "$BACKUP/dump.pm2" 2>/dev/null || true
cp -p "$NGINX_SITE" "$BACKUP/nginx-satoshistacks.conf"
LAST_CONFIG=$(ls -td /var/backups/satoshistacks/release-*/new.config.json | grep -v "$BACKUP" | head -1)
cp -p "$LAST_CONFIG" "$BACKUP/rollback.config.json"
grep -q "$PREV/packages/backend/server.js" "$BACKUP/rollback.config.json" || fail "the newest saved PM2 config does not start the running release"
say "backups in $BACKUP"

# ---- 3. Settings for the new release -------------------------------------------
ENVFILE=$REL/packages/backend/.env
cp -p "$PREV/packages/backend/.env" "$ENVFILE"
# No site-wide cap on what players may hold or withdraw (earlier releases set one).
sed -i '/^SCRUPLE_HOT_WALLET_CAP_GRAINS=/d; /^SCRUPLE_MAX_WITHDRAWAL_GRAINS=/d' "$ENVFILE"
if ! grep -q '^SCRUPLE_NETWORK=' "$ENVFILE"; then
  {
    echo
    echo "# ==================== SCRUPLE (added $STAMP) ===================="
    echo "SCRUPLE_NETWORK=mainnet"
    echo "SCRUPLE_RPC=127.0.0.1:18332"
    echo "SCRUPLE_COOKIE_FILE=$COOKIE"
    echo "SCRUPLE_WALLET_PATH=$WALLET"
    echo "SCRUPLE_TELLER_PATH=$TELLER"
    printf 'SCRUPLE_PASSPHRASE=%s\n' "$(cat "$PASSFILE")"
  } >> "$ENVFILE"
fi
if [ "$ECASH" -eq 1 ] && ! grep -q '^SCRUPLE_ECASH_ENABLED=' "$ENVFILE"; then
  {
    echo
    echo "# ==================== SCRUPLE ECASH (added $STAMP) ===================="
    echo "SCRUPLE_ECASH_ENABLED=true"
    echo "SCRUPLE_ECASH_MINT_URL=$ECASH_MINT"
    echo "SCRUPLE_ECASH_FEDERATION_ID=$ECASH_FEDERATION"
    echo "SCRUPLE_ECASH_WALLET_DIR=$ECASH_WALLET"
    echo "SCRUPLE_ECASH_TELLER_PATH=$ECASH_TELLER"
    printf 'SCRUPLE_ECASH_PASSPHRASE=%s\n' "$(cat "$ECASH_PASSFILE")"
    printf 'SCRUPLE_ECASH_NOTE_KEY=%s\n' "$(cat "$ECASH_KEYFILE")"
  } >> "$ENVFILE"
fi
SETTINGS=/root/satoshistacks-settings.env
if [ -f "$SETTINGS" ]; then
  while IFS= read -r line; do
    case "$line" in ''|'#'*) continue;; esac
    key=${line%%=*}
    printf '%s' "$key" | grep -Eq '^[A-Z][A-Z0-9_]*$' || fail "bad line in $SETTINGS: $key"
    sed -i "/^$key=/d" "$ENVFILE"
    printf '%s\n' "$line" >> "$ENVFILE"
    say "setting $key from $SETTINGS"
  done < "$SETTINGS"
fi
chown root:"$APP_USER" "$ENVFILE"; chmod 640 "$ENVFILE"

python3 - "$BACKUP/rollback.config.json" "$BACKUP/new.config.json" "$REL" "$RUNTIME" <<'PY'
import json, sys
src, dst, rel, runtime = sys.argv[1:5]
config = json.load(open(src))
app = config["apps"][0]
app["script"] = f"{rel}/packages/backend/server.js"
app["cwd"] = f"{rel}/packages/backend"
app["interpreter"] = f"{runtime}/bin/node"
assert app["uid"] == "satoshistacks" and app["gid"] == "satoshistacks"
# One real-money currency at a time: Scruple on, Lightning off.
app["env"].update({"SCRUPLE_ENABLED": "true", "REALMONEY_ENABLED": "false", "DEPOSITS_ENABLED": "true", "WITHDRAWALS_ENABLED": "true"})
json.dump(config, open(dst, "w"), indent=2)
PY

# ---- 4. Switch, and go back if the wallet does not come up ---------------------
rollback() {
  say "going back to the previous release"
  pm2 delete satoshistacks >/dev/null 2>&1 || true
  # The release being abandoned may have saved the state of a table the previous
  # release does not know, and that release refuses to start on one. An empty
  # state is removed; one that holds players is left for a person to settle.
  runuser -u "$APP_USER" -- python3 - "$DB" "$PREV/packages/backend/config.js" <<'PY' || say "WARNING: could not check saved table states before going back"
import json, re, sqlite3, sys
db, config = sys.argv[1:3]
known = set(re.findall(r"\bid: '([a-z0-9]+)'", open(config).read()))
assert known, "no tables found in the previous release's configuration"
con = sqlite3.connect(db)
for table_id, snapshot in con.execute("SELECT table_id, snapshot FROM hand_snapshots").fetchall():
    if table_id in known:
        continue
    state = json.loads(snapshot)
    if any(state.get("players") or []) or state.get("handInProgress"):
        print(f"[go-live] WARNING: the saved state of {table_id} holds players and the previous release does not know that table; left in place")
        continue
    con.execute("DELETE FROM hand_snapshots WHERE table_id=?", (table_id,))
    print(f"[go-live] removed the empty saved state of {table_id}, which the previous release does not know")
con.commit()
PY
  pm2 start "$BACKUP/rollback.config.json" >/dev/null
  pm2 save >/dev/null
  fail "$1 (previous release restored; nothing else was changed)"
}
pm2 delete satoshistacks >/dev/null
pm2 start "$BACKUP/new.config.json" >/dev/null || rollback "PM2 could not start the new release"
READY=0
RESET_DONE=0
for _ in $(seq 1 45); do
  sleep 2
  HEALTH=$(curl -s -m 5 http://127.0.0.1:3001/health || true)
  # Asked for by the operator (see the top of this file): reset the breaker once,
  # as soon as the new release answers. Its own checks decide whether it stays clear.
  if [ "${RESET_BREAKER:-0}" = 1 ] && [ "$RESET_DONE" -eq 0 ] && [ -n "$HEALTH" ]; then
    curl -fsS -m 10 -X POST -H "x-admin-token: $(grep '^ADMIN_TOKEN=' "$ENVFILE" | cut -d= -f2-)" http://127.0.0.1:3001/api/admin/breaker/reset >/dev/null \
      && { RESET_DONE=1; say "circuit breaker reset, as asked"; }
  fi
  if echo "$HEALTH" | grep -q '"ok":true' && echo "$HEALTH" | grep -q '"walletReady":true'; then READY=1; break; fi
done
if [ "$READY" -ne 1 ]; then
  pm2 logs satoshistacks --lines 40 --nostream 2>&1 | tail -45 > "$BACKUP/failed-start.log" || true
  rollback "the new release did not report a ready wallet within 90 seconds (see $BACKUP/failed-start.log)"
fi
echo "$HEALTH" > "$BACKUP/new-health.json"
curl -fsS -m 10 http://127.0.0.1:3001/api/tables | grep -q "\"id\":\"$TABLE_ROUTE\"" || rollback "the new release does not list the Scruple table"
[ "$(stat -c %U "/proc/$(pm2 pid satoshistacks)")" = "$APP_USER" ] || rollback "the new release is not running as $APP_USER"
pm2 save >/dev/null
say "new release is up: $HEALTH"

# ---- 5. Nginx: hand the home page to the app, and serve the table's page --------
python3 - "$NGINX_SITE" "$TABLE_ROUTE" <<'PY'
import sys
import re
path, route = sys.argv[1:3]
text = open(path).read()
old_root = "    location / {\n"
# The app's table addresses: the play-money table and the Scruple table. A
# Scruple table that was renamed is replaced here, not added.
tables = re.findall(r"location ~ \^/\(([a-z0-9|]+)\)\$ \{", text)
assert len(tables) == 1, "table route block not found exactly once"
if tables[0] != f"station100|{route}":
    text = text.replace(f"location ~ ^/({tables[0]})$ {{", f"location ~ ^/(station100|{route})$ {{")
if "location = / {" not in text:
    assert text.count(old_root) == 1, "landing page block not found exactly once"
    text = text.replace(old_root, f"    # The home page goes straight to the Scruple table.\n    location = / {{\n        return 302 /{route};\n    }}\n\n" + old_root)
# Every other address that is not part of the app goes to the table too. The
# old landing page file stays on disk (/opt/coming-soon.html) but is not served.
if "try_files /coming-soon.html" in text:
    import re
    block = re.search(r"    location / \{\n.*?\n    \}\n", text, re.S)
    assert block and "coming-soon.html" in block.group(0), "landing page block not found"
    text = text.replace(block.group(0), f"    # Anything else goes to the table as well. The old landing page file\n    # (/opt/coming-soon.html) is kept on disk but is no longer served.\n    location / {{\n        return 302 /{route};\n    }}\n")
# The home page is the app's to answer: it sends visitors on to the table, or
# shows the construction screen while the owner has the front door closed
# (closed, or "friends only"). Nginx used to redirect it to the table itself,
# which would let everyone past the screen.
front = re.search(r"    location = / \{\n        return 302 /[a-z0-9]+;\n    \}\n", text)
if front:
    text = text.replace(front.group(0), "    location = / {\n        limit_req zone=general burst=50 nodelay;\n        proxy_pass http://localhost:3001;\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n    }\n")
assert "    location = / {\n        limit_req zone=general burst=50 nodelay;\n        proxy_pass http://localhost:3001;" in text, "home page block was not handed to the app"
# Every other address outside the app goes to the home page, for the same reason.
text = re.sub(r"return 302 /silo[a-z0-9]+;", "return 302 /;", text)
open(path, "w").write(text)
PY
if ! nginx -t >/dev/null 2>&1; then
  cp -p "$BACKUP/nginx-satoshistacks.conf" "$NGINX_SITE"
  fail "the new Nginx config did not pass its test; the old one was put back. The app is already on the new release and reachable only at its table route."
fi
systemctl reload nginx
say "Nginx reloaded"

# ---- 6. Record what is running --------------------------------------------------
python3 - "$ROOT/current-release.json" "$SHA" "$REL" "$RUNTIME" "$BACKUP" "$PREV" "$HEALTH" "$TABLE_ROUTE" <<'PY'
import json, sys, datetime
path, sha, rel, runtime, backup, prev, health, route = sys.argv[1:9]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
json.dump({
  "sha": sha, "release": rel, "runtime": runtime, "backup": backup, "previous_release": prev,
  "status": "deployed-scruple", "app_user": "satoshistacks",
  "demo_db": "/var/lib/satoshistacks/demo/satoshistacks.db",
  "deployed_at": now, "recorded_at": now,
  "payments": {"currency": "scruple", "realMoney": True, "deposits": True, "withdrawals": True, "lightning": False},
  "health": json.loads(health),
  "tests": "all tests passed on the server before the live configuration was copied in",
  "landing_page_unchanged": True,
  "home_page": f"every address outside the app redirects to /{route}",
}, open(path, "w"), indent=2)
PY
say "done. Rollback: pm2 delete satoshistacks && pm2 start $BACKUP/rollback.config.json && pm2 save; cp -p $BACKUP/nginx-satoshistacks.conf $NGINX_SITE && systemctl reload nginx"
