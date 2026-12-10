#!/usr/bin/env bash
# Run on the Ubuntu server as root:
#   curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/scripts/repair-server.sh | bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/god-member-panel}"
cd "$APP_DIR"

echo "=== GMP repair v6 ==="
PREV_SHA="$(git rev-parse HEAD 2>/dev/null || true)"
echo "[1] git pull"
git fetch --all
git reset --hard origin/main

echo "[2] env check"
if [[ ! -f .env ]]; then
  echo "MISSING .env in $APP_DIR"
  exit 1
fi
# shellcheck source=lib-deploy.sh
source "$APP_DIR/scripts/lib-deploy.sh"
migrate_env
set -a
# shellcheck disable=SC1091
source .env
set +a
echo "BOT_TOKEN set: $([[ -n "${BOT_TOKEN:-}" ]] && echo yes || echo NO)"
echo "PUBLIC_WEB_URL=${PUBLIC_WEB_URL:-}"
echo "PUBLIC_API_URL=${PUBLIC_API_URL:-}"
echo "ADMIN_TELEGRAM_IDS=${ADMIN_TELEGRAM_IDS:-}"

echo "[3] database, Redis, npm install + build (backup and schema check first)"
pg_start_clusters
systemctl enable --now redis-server >/dev/null 2>&1 || true
ensure_redis_persistence
deploy_code "$PREV_SHA"
install_backup_cron

echo "[4] start api / worker / web"
# Only the panel's own processes are touched (other PM2 apps on this server stay)
start_services

echo "[5] health"
wait_ready
echo -n "WEB :3000       -> "; curl -sS -m 5 -o /dev/null -w "%{http_code}" http://127.0.0.1:3000/ || echo FAIL
echo
if [[ -n "${PUBLIC_WEB_URL:-}" ]]; then
  echo -n "PUBLIC           -> "; curl -skS -m 8 -o /dev/null -w "%{http_code}" "${PUBLIC_WEB_URL}/" || echo FAIL
  echo
fi

echo "[6] pm2 status"
pm2 status
echo
echo "---- gmp-api logs ----"
pm2 logs gmp-api --lines 40 --nostream || true
echo "Done."
