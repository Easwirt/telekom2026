#!/usr/bin/env bash
# Evvy one-command deploy (task 10): rsync the project to a VPS, bring the
# prod compose stack up there and poll /api/health until it answers.
#
#   scripts/deploy.sh <ssh-host> [--dry-run]
#
#   <ssh-host>   ssh target, e.g. evvy@example.com (must have docker + compose)
#   --dry-run    print every command instead of running it (no network use)
#
# The remote ~/evvy/.env is NOT synced (secrets stay local); create it on the
# server first — see DEPLOY.md for the checklist.
set -euo pipefail

usage() {
  echo "usage: $0 <ssh-host> [--dry-run]" >&2
  exit 2
}

HOST="${1:-}"
if [ -z "$HOST" ] || [ "${HOST#-}" != "$HOST" ]; then
  usage
fi

DRY_RUN=0
case "${2:-}" in
  "") ;;
  --dry-run) DRY_RUN=1 ;;
  *) usage ;;
esac

REMOTE_DIR='~/evvy'
PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
COMPOSE_CMD='docker compose -f docker-compose.yml -f docker-compose.prod.yml'

RSYNC_CMD="rsync -az --delete \
  --exclude .env --exclude node_modules --exclude .git --exclude .claude \
  \"$PROJECT_DIR/\" \"$HOST:$REMOTE_DIR/\""

SSH_UP_CMD="ssh $HOST \"cd $REMOTE_DIR && $COMPOSE_CMD up -d --build\""

# Health poll runs inside the app container, so no host port has to be known.
SSH_POLL_CMD="ssh $HOST \"cd $REMOTE_DIR && for i in \\\$(seq 1 60); do \
  $COMPOSE_CMD exec -T app wget -qO- http://127.0.0.1:8080/api/health && exit 0; \
  sleep 2; done; echo 'health check failed' >&2; exit 1\""

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] $RSYNC_CMD"
  echo "[dry-run] $SSH_UP_CMD"
  echo "[dry-run] $SSH_POLL_CMD"
  echo "[dry-run] nothing was executed"
  exit 0
fi

echo "==> Syncing project to $HOST:$REMOTE_DIR"
eval "$RSYNC_CMD"

echo "==> Building and starting the stack on $HOST"
eval "$SSH_UP_CMD"

echo "==> Waiting for /api/health"
eval "$SSH_POLL_CMD"

echo "==> Deployed. Sign in on the server and finish setup — see DEPLOY.md."
