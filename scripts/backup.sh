#!/bin/sh
# Evvy — manual full backup (task 26). pg_dump inside the compose `db`
# service, gzipped into the current directory. This is the "real" backup;
# the per-event JSON dumps at GET /api/admin/backup/:slug are the app-level
# complement. No scheduler — wire this into cron/CI yourself.
#
# Usage: scripts/backup.sh [output.sql.gz]
set -eu

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="${1:-evvy-backup-$STAMP.sql.gz}"

# Uses the compose project in the current directory (or COMPOSE_DIR).
compose() {
  if [ -n "${COMPOSE_DIR:-}" ]; then
    docker compose -f "$COMPOSE_DIR/docker-compose.yml" --env-file "$COMPOSE_DIR/.env" "$@"
  else
    docker compose "$@"
  fi
}

echo "Dumping database to $OUT ..."
compose exec -T db sh -c 'pg_dump --no-owner --no-privileges -U "$POSTGRES_USER" "$POSTGRES_DB"' | gzip > "$OUT"

echo "Wrote $OUT ($(du -h "$OUT" | cut -f1))."
echo "Restore with: gunzip -c \"$OUT\" | docker compose exec -T db sh -c 'psql -U \$POSTGRES_USER -d \$POSTGRES_DB'"
