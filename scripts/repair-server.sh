#!/usr/bin/env bash
# Run on the Ubuntu server as root:
#   curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/scripts/repair-server.sh | bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/god-member-panel}"
cd "$APP_DIR"

echo "=== GMP repair ==="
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

echo "[4] recreate PM2 apps"
# Filename MUST contain "ecosystem.config" or PM2 runs the file as a script
# instead of launching the apps inside it.
cat > "$APP_DIR/ecosystem.config.cjs" <<EOF
module.exports = {
  apps: [
    {
      name: "gmp-api",
      cwd: "${APP_DIR}/apps/api",
      script: "dist/index.js",
      instances: 1,
      autorestart: true,
      max_memory_restart: "512M",
      env: { NODE_ENV: "production" },
    },
    {
      name: "gmp-worker",
      cwd: "${APP_DIR}/apps/worker",
      script: "dist/index.js",
      instances: 1,
      autorestart: true,
      max_memory_restart: "512M",
      env: { NODE_ENV: "production" },
    },
    {
      name: "gmp-web",
      cwd: "${APP_DIR}/apps/web",
      script: "${APP_DIR}/node_modules/next/dist/bin/next",
      args: "start -p 3000 -H 0.0.0.0",
      instances: 1,
      autorestart: true,
      max_memory_restart: "512M",
      env: { NODE_ENV: "production", PORT: "3000", HOSTNAME: "0.0.0.0" },
    },
  ],
};
EOF

pm2 delete all >/dev/null 2>&1 || true
pm2 start "$APP_DIR/ecosystem.config.cjs"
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
