#!/usr/bin/env bash
# Run on the Ubuntu server as root:
#   curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/scripts/repair-server.sh | bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/god-member-panel}"
cd "$APP_DIR"

echo "=== GMP repair v5 ==="
echo "[1] git pull"
git fetch --all
git reset --hard origin/main

echo "[2] env check"
if [[ ! -f .env ]]; then
  echo "MISSING .env in $APP_DIR"
  exit 1
fi
# shellcheck disable=SC1091
set -a
source .env
set +a
echo "BOT_TOKEN set: $([[ -n "${BOT_TOKEN:-}" ]] && echo yes || echo NO)"
echo "PUBLIC_WEB_URL=${PUBLIC_WEB_URL:-}"
echo "PUBLIC_API_URL=${PUBLIC_API_URL:-}"
echo "ADMIN_TELEGRAM_IDS=${ADMIN_TELEGRAM_IDS:-}"

echo "[3] npm install + build"
npm install --no-fund --no-audit
node node_modules/prisma/build/index.js generate --schema packages/db/prisma/schema.prisma
node scripts/with-env.js node node_modules/prisma/build/index.js db push --schema packages/db/prisma/schema.prisma
node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json
node node_modules/typescript/bin/tsc -p packages/db/tsconfig.json
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
node node_modules/typescript/bin/tsc -p apps/worker/tsconfig.json
mkdir -p apps/web
cat > apps/web/.env.local <<EOF
NEXT_PUBLIC_API_URL=${PUBLIC_API_URL}
NEXT_PUBLIC_ALLOW_DEV_LOGIN=false
EOF
(cd apps/web && node ../../node_modules/next/dist/bin/next build)

echo "[4] start api / worker / web directly"
# Do NOT `pm2 start ecosystem*.cjs` on this server: PM2 executes that file as
# one process named ecosystem.production and never opens ports 3000/4000.
export NODE_ENV=production
pm2 delete all >/dev/null 2>&1 || true
pm2 start "$APP_DIR/apps/api/dist/index.js" --name gmp-api --cwd "$APP_DIR/apps/api"
pm2 start "$APP_DIR/apps/worker/dist/index.js" --name gmp-worker --cwd "$APP_DIR/apps/worker"
pm2 start "$APP_DIR/node_modules/next/dist/bin/next" --name gmp-web --cwd "$APP_DIR/apps/web" -- start -H 127.0.0.1 -p 3000
pm2 save

echo "[5] local health"
sleep 3
echo -n "API :4000/health -> "; curl -sS -m 5 http://127.0.0.1:4000/health || echo FAIL
echo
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
