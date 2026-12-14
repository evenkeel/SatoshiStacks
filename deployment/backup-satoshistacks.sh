#!/bin/bash
# Nightly SatoshiStacks database backup. Installed by harden.sh as
# /usr/local/bin/backup-satoshistacks.sh and run from /etc/cron.d.
#
# Backs up every database under /var/lib/satoshistacks/<name>/satoshistacks.db
# (plus any paths in EXTRA_DB_PATHS) to /var/backups/satoshistacks/nightly/.
# Each copy is taken with VACUUM INTO (consistent while the app is running),
# integrity-checked, compressed, and kept for 30 days.
#
# In the same run it copies the wallets that hold the money those databases
# record: the on-chain hot wallet file and the house ecash wallet folder
# (WALLET_GLOB, plus any paths in EXTRA_WALLET_PATHS). A database and a wallet
# from different moments disagree about what has been paid, so they are taken
# together and carry the same time stamp. The copies are exactly as encrypted
# as the originals; their passphrases are not backed up here and must not be.
# A site with no wallet (demo chips) simply has none to copy.
#
# Exits non-zero and logs FAILED if any database or wallet could not be backed
# up, or if the database the running app uses is not one of those backed up.
set -uo pipefail
export HOME="${HOME:-/root}"
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"

BACKUP_DIR="${BACKUP_DIR:-/var/backups/satoshistacks/nightly}"
LOGFILE="${LOGFILE:-/var/log/satoshistacks-backup.log}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
DB_GLOB="${DB_GLOB:-/var/lib/satoshistacks/*/satoshistacks.db}"
WALLET_GLOB="${WALLET_GLOB:-/var/lib/satoshistacks/*/hot-wallet.json /var/lib/satoshistacks/*/ecash-wallet}"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
FAILED=0

log() { echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC'): $*" >> "$LOGFILE"; }

mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR" || { log "FAILED — cannot create $BACKUP_DIR"; exit 1; }

# shellcheck disable=SC2206
DBS=( $DB_GLOB ${EXTRA_DB_PATHS:-} )
FOUND=()
for db in "${DBS[@]}"; do [ -f "$db" ] && FOUND+=("$db"); done
if [ "${#FOUND[@]}" -eq 0 ]; then
    log "FAILED — no database found (looked for: $DB_GLOB ${EXTRA_DB_PATHS:-})"
    exit 1
fi

for db in "${FOUND[@]}"; do
    label=$(basename "$(dirname "$db")")
    out="$BACKUP_DIR/$label-$STAMP.db"
    rm -f "$out"
    if ! err=$(sqlite3 "$db" "VACUUM INTO '$out'" 2>&1); then
        log "FAILED — $db: could not copy: $err"; rm -f "$out"; FAILED=1; continue
    fi
    check=$(sqlite3 "$out" "PRAGMA integrity_check;" 2>&1)
    if [ "$check" != "ok" ]; then
        log "FAILED — $db: backup copy failed its integrity check: $check"; rm -f "$out"; FAILED=1; continue
    fi
    gzip -f "$out" && chmod 600 "$out.gz" || { log "FAILED — $db: could not compress"; FAILED=1; continue; }
    log "OK — $db -> $out.gz ($(stat -c%s "$out.gz") bytes)"
done

# Wallet files and folders, archived as they are (never unpacked or printed).
# shellcheck disable=SC2206
WALLETS=( $WALLET_GLOB ${EXTRA_WALLET_PATHS:-} )
for wallet in "${WALLETS[@]}"; do
    [ -e "$wallet" ] || continue
    label=$(basename "$(dirname "$wallet")")-$(basename "$wallet" .json)
    out="$BACKUP_DIR/wallet-$label-$STAMP.tar.gz"
    rm -f "$out"
    if ! err=$( (umask 077; tar -czf "$out" -C "$(dirname "$wallet")" "$(basename "$wallet")") 2>&1 ); then
        log "FAILED — $wallet: could not archive: $err"; rm -f "$out"; FAILED=1; continue
    fi
    if ! tar -tzf "$out" >/dev/null 2>&1; then
        log "FAILED — $wallet: the archive cannot be read back"; rm -f "$out"; FAILED=1; continue
    fi
    chmod 600 "$out"
    log "OK — $wallet -> $out ($(wc -c < "$out" | tr -d ' ') bytes)"
done

find "$BACKUP_DIR" \( -name '*.db.gz' -o -name 'wallet-*.tar.gz' \) -mtime +"$RETENTION_DAYS" -delete

# The app's database has moved before without this job following it. If PM2 is
# reachable, make sure the database the running app uses was among those copied.
if command -v pm2 >/dev/null 2>&1; then
    live=$(pm2 jlist 2>/dev/null | grep -o '"SATOSHISTACKS_DB_PATH":"[^"]*"' | head -1 | cut -d'"' -f4)
    if [ -n "$live" ] && [ "$live" != ":memory:" ]; then
        covered=0
        for db in "${FOUND[@]}"; do [ "$db" = "$live" ] && covered=1; done
        if [ "$covered" -eq 0 ]; then
            log "FAILED — the running app uses $live, which this job does not back up. Add it to EXTRA_DB_PATHS in /etc/cron.d/satoshistacks-backup."
            FAILED=1
        fi
    fi
fi

exit "$FAILED"
