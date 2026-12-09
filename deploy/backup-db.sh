#!/usr/bin/env bash
# Daily database backup for THE KITCHEN (works with Neon or PostgreSQL on the VPS).
# Install: chmod +x deploy/backup-db.sh, then add to crontab (DEPLOY-VPS.md step 11):
#   30 2 * * * /home/kitchen/thekitchen/deploy/backup-db.sh >> /home/kitchen/backups/backup.log 2>&1
# Keeps the last 14 days. Copy the backups off the server regularly as well.
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$HOME/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

# Read DATABASE_URL from the app's .env without printing it.
DATABASE_URL="$(grep -E '^DATABASE_URL=' "$APP_DIR/.env" | head -n1 | cut -d= -f2-)"
if [ -z "$DATABASE_URL" ]; then
  echo "$(date -Is) DATABASE_URL is empty in $APP_DIR/.env" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
FILE="$BACKUP_DIR/thekitchen-$(date +%Y-%m-%d-%H%M).sql.gz"

pg_dump --no-owner --no-privileges "$DATABASE_URL" | gzip > "$FILE"
chmod 600 "$FILE"
find "$BACKUP_DIR" -name 'thekitchen-*.sql.gz' -mtime +"$KEEP_DAYS" -delete

echo "$(date -Is) backup saved: $FILE ($(du -h "$FILE" | cut -f1))"
