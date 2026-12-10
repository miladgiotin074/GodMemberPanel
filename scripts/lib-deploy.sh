#!/usr/bin/env bash
# Shared deploy steps of install-ubuntu.sh and scripts/repair-server.sh.
# Sourced after the code was pulled; expects APP_DIR, log/warn/die and the
# variables of .env (load_env) to be set.
#
# Update order (the old version keeps serving until the swap):
#   backup → schema guard → stop worker → db push (rollback on failure)
#   → builds (web into a second directory) → start api, worker, web → wait ready

: "${APP_DIR:?APP_DIR is not set}"
BACKUP_DIR="${BACKUP_DIR:-$APP_DIR/backups}"
WEB_DIR="$APP_DIR/apps/web"
PRISMA="node node_modules/prisma/build/index.js"
SCHEMA="packages/db/prisma/schema.prisma"

if ! declare -F log >/dev/null; then
  log() { echo -e "\033[0;32m[+]\033[0m $*"; }
  warn() { echo -e "\033[1;33m[!]\033[0m $*"; }
  die() { echo -e "\033[0;31m[x]\033[0m $*"; exit 1; }
fi

# postgresql://… without ?schema=… (psql / pg_dump refuse unknown URI parameters)
pg_url() {
  printf '%s' "${DATABASE_URL%%\?*}"
}

# Start whichever Postgres cluster this machine has (no hard-coded version)
pg_start_clusters() {
  systemctl enable --now postgresql >/dev/null 2>&1 || true
  if command -v pg_lsclusters >/dev/null 2>&1; then
    pg_lsclusters -h 2>/dev/null | while read -r ver cluster _rest; do
      [[ -n "$ver" && -n "$cluster" ]] && pg_ctlcluster "$ver" "$cluster" start >/dev/null 2>&1 || true
    done
  fi
}

# Delayed jobs (scheduled orders, retries) must survive a Redis restart
ensure_redis_persistence() {
  if [[ "$(redis-cli CONFIG GET appendonly 2>/dev/null | tail -n 1)" != "yes" ]]; then
    log "Enabling Redis append-only persistence..."
    redis-cli CONFIG SET appendonly yes >/dev/null 2>&1 || warn "Could not enable Redis appendonly"
    redis-cli CONFIG REWRITE >/dev/null 2>&1 || warn "Could not write redis.conf (appendonly stays on until Redis restarts)"
  fi
}

# Idempotent .env fixes for installs made by older versions
migrate_env() {
  local env_file="$APP_DIR/.env"
  [[ -f "$env_file" ]] || return 0
  # The API sits behind nginx: only reachable from this machine
  if grep -q '^API_HOST=0\.0\.0\.0' "$env_file"; then
    log "Binding the API to 127.0.0.1 (nginx proxies it)..."
    sed -i 's/^API_HOST=0\.0\.0\.0.*/API_HOST=127.0.0.1/' "$env_file"
  fi
  grep -q '^API_HOST=' "$env_file" || echo 'API_HOST=127.0.0.1' >>"$env_file"
  chmod 600 "$env_file"
}

# pg_dump before anything touches the schema; keep the last 7
backup_db() {
  local tag="${1:-manual}"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
  local stamp file
  stamp="$(date +%Y%m%d-%H%M%S)"
  file="$BACKUP_DIR/${stamp}-${tag}.dump"
  log "Backing up the database to ${file}..."
  if ! pg_dump -Fc --no-owner "$(pg_url)" -f "$file"; then
    rm -f "$file"
    die "Database backup failed — update stopped, nothing was changed."
  fi
  cp "$APP_DIR/.env" "$BACKUP_DIR/${stamp}-${tag}.env" 2>/dev/null || true
  chmod 600 "$BACKUP_DIR"/* 2>/dev/null || true
  # keep the newest 7 dumps (and their .env copies)
  ls -1t "$BACKUP_DIR"/*.dump 2>/dev/null | tail -n +8 | while read -r old; do
    rm -f "$old" "${old%.dump}.env"
  done
}

# Daily backup at 04:00 (root crontab file)
install_backup_cron() {
  local cron="/etc/cron.d/gmp-backup"
  cat >"$cron" <<EOF
# God Member Panel — daily database backup (keeps 7)
0 4 * * * root APP_DIR=$APP_DIR bash $APP_DIR/scripts/backup-db.sh >/var/log/gmp-backup.log 2>&1
EOF
  chmod 644 "$cron"
}

# Does the database already hold the panel's tables?
db_has_tables() {
  [[ "$(psql "$(pg_url)" -tAc "SELECT to_regclass('public.\"Order\"') IS NOT NULL" 2>/dev/null | tr -d '[:space:]')" == "t" ]]
}

# The SQL `db push` would run, checked for anything that can lose data.
# Prints the offending lines and returns 1 when the update must stop.
schema_guard() {
  db_has_tables || return 0
  local sql
  if ! sql="$($PRISMA migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel "$SCHEMA" --script 2>&1)"; then
    echo "$sql" | tail -n 20
    warn "Could not compute the schema difference."
    return 1
  fi
  local verdict
  if ! verdict="$(echo "$sql" | node scripts/schema-guard.js)"; then
    warn "This update would change the database in a way that can lose data:"
    echo "$verdict"
    return 1
  fi
  log "Schema check passed (${verdict})."
  return 0
}

# Put the code (and the generated client) back to the commit that was running
rollback_code() {
  local prev="$1"
  [[ -n "$prev" ]] || return 0
  warn "Restoring the previous version (${prev:0:8})..."
  git -C "$APP_DIR" reset --hard "$prev" >/dev/null
  (cd "$APP_DIR" && $PRISMA generate --schema "$SCHEMA" >/dev/null 2>&1) || true
}

# Next builds into the directory that is NOT serving right now; the swap is a restart
web_dist_current() {
  cat "$WEB_DIR/.next-current" 2>/dev/null || echo ".next"
}
web_dist_next() {
  if [[ "$(web_dist_current)" == ".next-a" ]]; then echo ".next-b"; else echo ".next-a"; fi
}

# Everything after a successful schema step: compile, build the web next to the live one
build_all() {
  cd "$APP_DIR"
  node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json
  node node_modules/typescript/bin/tsc -p packages/db/tsconfig.json
  node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
  node node_modules/typescript/bin/tsc -p apps/worker/tsconfig.json
  mkdir -p "$WEB_DIR"
  cat >"$WEB_DIR/.env.local" <<EOF
NEXT_PUBLIC_API_URL=${PUBLIC_API_URL}
NEXT_PUBLIC_ALLOW_DEV_LOGIN=false
EOF
  local dist
  dist="$(web_dist_next)"
  log "Building the panel into apps/web/${dist} (the running panel keeps serving)..."
  rm -rf "${WEB_DIR:?}/${dist}"
  (cd "$WEB_DIR" && NEXT_DIST_DIR="$dist" node ../../node_modules/next/dist/bin/next build)
  echo "$dist" >"$WEB_DIR/.next-built"
}

# Install / update: guarded schema change + builds. $1 = commit that was running before the pull
deploy_code() {
  local prev="${1:-}"
  cd "$APP_DIR"
  log "Installing npm dependencies..."
  npm install --no-fund --no-audit
  $PRISMA generate --schema "$SCHEMA"

  if db_has_tables; then
    backup_db "$(git -C "$APP_DIR" rev-parse --short HEAD 2>/dev/null || echo update)"
  fi
  if ! schema_guard; then
    rollback_code "$prev"
    die "Update stopped before touching the database. The panel keeps running the previous version. Backups: $BACKUP_DIR"
  fi

  # The worker drains (accounts leave their groups) before the tables change
  if pm2 describe gmp-worker >/dev/null 2>&1; then
    log "Stopping the worker (it finishes the current requests first)..."
    pm2 stop gmp-worker >/dev/null 2>&1 || true
  fi
  log "Applying the database schema..."
  # DATABASE_URL comes from .env (load_env exported it); no --accept-data-loss: Prisma refuses anything risky
  if ! $PRISMA db push --schema "$SCHEMA" --skip-generate; then
    rollback_code "$prev"
    pm2 start gmp-worker >/dev/null 2>&1 || true
    die "Database update failed — the previous version is running again. Backups: $BACKUP_DIR"
  fi

  build_all
}

ensure_logrotate() {
  if ! pm2 describe pm2-logrotate >/dev/null 2>&1; then
    log "Installing pm2-logrotate (10 MB × 7 files)..."
    pm2 install pm2-logrotate >/dev/null 2>&1 || { warn "pm2-logrotate could not be installed"; return 0; }
  fi
  pm2 set pm2-logrotate:max_size 10M >/dev/null 2>&1 || true
  pm2 set pm2-logrotate:retain 7 >/dev/null 2>&1 || true
}

# Start (or restart) api → worker → web with the right flags
start_services() {
  cd "$APP_DIR"
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
  export NODE_ENV=production
  local dist
  dist="$(cat "$WEB_DIR/.next-built" 2>/dev/null || web_dist_current)"

  pm2 delete gmp-api >/dev/null 2>&1 || true
  pm2 start "$APP_DIR/apps/api/dist/index.js" --name gmp-api --cwd "$APP_DIR/apps/api" --max-memory-restart 1G --kill-timeout 15000

  pm2 delete gmp-worker >/dev/null 2>&1 || true
  # 120 s: a draining worker finishes its requests and the accounts leave their groups
  pm2 start "$APP_DIR/apps/worker/dist/index.js" --name gmp-worker --cwd "$APP_DIR/apps/worker" --max-memory-restart 1500M --kill-timeout 120000

  pm2 delete gmp-web >/dev/null 2>&1 || true
  NEXT_DIST_DIR="$dist" pm2 start "$APP_DIR/node_modules/next/dist/bin/next" --name gmp-web --cwd "$WEB_DIR" --max-memory-restart 1G -- start -H 127.0.0.1 -p 3000
  echo "$dist" >"$WEB_DIR/.next-current"
  # The previous build is no longer served
  for old in .next .next-a .next-b; do
    [[ "$old" != "$dist" && -d "$WEB_DIR/$old" ]] && rm -rf "${WEB_DIR:?}/$old"
  done

  pm2 save >/dev/null
  pm2 startup systemd -u root --hp /root 2>/dev/null | sed -n 's/^\$ //p' | bash >/dev/null 2>&1 || true
  ensure_logrotate
}

# Wait until the API, the database, Redis and the worker answer
wait_ready() {
  log "Waiting for the panel to become ready..."
  local out=""
  for _ in $(seq 1 30); do
    out="$(curl -sS -m 4 http://127.0.0.1:4000/health/ready 2>/dev/null || true)"
    if echo "$out" | grep -q '"ok":true'; then
      log "Ready: $out"
      return 0
    fi
    sleep 2
  done
  warn "Not ready after 60 s: ${out:-no answer}"
  warn "Check: pm2 logs gmp-api --lines 50 ; pm2 logs gmp-worker --lines 50"
  return 0
}
