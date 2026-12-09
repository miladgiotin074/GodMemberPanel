#!/usr/bin/env bash
# God Member Panel — install or update
# First run asks for secrets. Every later run updates code, rebuilds, and restarts.
#   curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/install-ubuntu.sh -o /tmp/gmp-install.sh && sudo bash /tmp/gmp-install.sh
# Avoid: curl ... | bash   (stdin is the script pipe — the first-run prompts will hang)
set -euo pipefail

APP_NAME="god-member-panel"
APP_DIR="${APP_DIR:-/opt/$APP_NAME}"
REPO_URL="${REPO_URL:-https://github.com/miladgiotin074/GodMemberPanel.git}"
NODE_MAJOR=20
BRANCH="${BRANCH:-main}"
INPUT_FD=0

RED='\033[0;31m';GREEN='\033[0;32m';YELLOW='\033[1;33m'
NC='\033[0m'

log()  { echo -e "${GREEN}[+]${NC} $*"; }
warn() { echo -e "${YELLOW}[!]${NC} $*"; }
die()  { echo -e "${RED}[x]${NC} $*"; exit 1; }

need_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "Run as root: sudo bash install-ubuntu.sh"
  fi
}

# If started via curl|bash, reopen prompts on the real terminal
ensure_tty_input() {
  if [[ ! -t 0 ]] && [[ -r /dev/tty ]]; then
    exec </dev/tty
    INPUT_FD=0
    warn "Reopened /dev/tty for interactive prompts (do not use curl|bash next time)."
  elif [[ ! -t 0 ]]; then
    die "No interactive TTY. Run:\n  curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/install-ubuntu.sh -o /tmp/gmp-install.sh && sudo bash /tmp/gmp-install.sh"
  fi
}

prompt() {
  local var="$1" msg="$2" def="${3:-}"
  local val=""
  if [[ -n "$def" ]]; then
    read -r -p "$msg [$def]: " val || true
    val="${val:-$def}"
  else
    while [[ -z "${val}" ]]; do
      read -r -p "$msg: " val || true
    done
  fi
  printf -v "$var" '%s' "$val"
}

prompt_secret() {
  local var="$1" msg="$2" def="${3:-}"
  local val=""
  if [[ -n "$def" ]]; then
    read -r -s -p "$msg [hidden default]: " val || true
    echo
    val="${val:-$def}"
  else
    while [[ -z "${val}" ]]; do
      read -r -s -p "$msg: " val || true
      echo
    done
  fi
  printf -v "$var" '%s' "$val"
}

rand_hex() {
  openssl rand -hex 32
}

install_packages() {
  log "Updating apt & installing system packages..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y curl ca-certificates gnupg git build-essential \
    redis-server postgresql postgresql-contrib nginx ufw openssl

  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/v//;s/\..*//')" -lt "$NODE_MAJOR" ]]; then
    log "Installing Node.js ${NODE_MAJOR}.x..."
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    apt-get install -y nodejs
  fi

  if ! command -v pm2 >/dev/null 2>&1; then
    npm install -g pm2@latest
  fi
  systemctl enable --now postgresql || warn "PostgreSQL service did not start"
  systemctl enable --now redis-server || warn "Redis service did not start"
}

ensure_packages() {
  if command -v node >/dev/null 2>&1 \
    && command -v psql >/dev/null 2>&1 \
    && command -v nginx >/dev/null 2>&1 \
    && command -v redis-server >/dev/null 2>&1 \
    && command -v git >/dev/null 2>&1 \
    && command -v pm2 >/dev/null 2>&1; then
    log "System packages already installed"
    systemctl enable --now postgresql || warn "PostgreSQL service did not start"
    systemctl enable --now redis-server || warn "Redis service did not start"
    return
  fi
  install_packages
}

setup_postgres() {
  local db_user="$1" db_pass="$2" db_name="$3"
  log "Configuring PostgreSQL..."
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='${db_user}'" | grep -q 1 \
    || sudo -u postgres psql -c "CREATE USER ${db_user} WITH PASSWORD '${db_pass}';"
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='${db_name}'" | grep -q 1 \
    || sudo -u postgres psql -c "CREATE DATABASE ${db_name} OWNER ${db_user};"
  sudo -u postgres psql -c "ALTER USER ${db_user} WITH PASSWORD '${db_pass}';" >/dev/null
  sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE ${db_name} TO ${db_user};" >/dev/null
}

clone_or_update() {
  local url="$1"
  if [[ -d "$APP_DIR/.git" ]]; then
    log "Updating existing repo in $APP_DIR..."
    git -C "$APP_DIR" fetch --all
    git -C "$APP_DIR" checkout "$BRANCH"
    git -C "$APP_DIR" pull --ff-only origin "$BRANCH" || true
  else
    log "Cloning into $APP_DIR..."
    mkdir -p "$(dirname "$APP_DIR")"
    git clone --branch "$BRANCH" "$url" "$APP_DIR"
  fi
}

dotenv_quote() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  v=${v//$'\r'/}
  v=${v//$'\n'/}
  printf '"%s"' "$v"
}

write_env() {
  local env_file="$APP_DIR/.env"
  cat > "$env_file" <<EOF
DATABASE_URL=$(dotenv_quote "$DATABASE_URL")
REDIS_URL=redis://127.0.0.1:6379

API_PORT=4000
API_HOST=0.0.0.0
JWT_SECRET=$(dotenv_quote "$JWT_SECRET")
CORS_ORIGIN=$(dotenv_quote "$PUBLIC_WEB_URL")
PUBLIC_API_URL=$(dotenv_quote "$PUBLIC_API_URL")
PUBLIC_WEB_URL=$(dotenv_quote "$PUBLIC_WEB_URL")

BOT_TOKEN=$(dotenv_quote "$BOT_TOKEN")
BOT_USERNAME=$(dotenv_quote "$BOT_USERNAME")
ADMIN_TELEGRAM_IDS=$(dotenv_quote "$ADMIN_TELEGRAM_IDS")

TG_API_ID=${TG_API_ID}
TG_API_HASH=$(dotenv_quote "$TG_API_HASH")

PROXY_HOST=${PROXY_HOST}
PROXY_PORT=${PROXY_PORT}
PROXY_USERNAME=$(dotenv_quote "$PROXY_USERNAME")
PROXY_PASSWORD=$(dotenv_quote "$PROXY_PASSWORD")

WORKER_CONCURRENCY=${WORKER_CONCURRENCY}
ALLOW_DEV_LOGIN=false
NEXT_PUBLIC_API_URL=${PUBLIC_API_URL}
NEXT_PUBLIC_ALLOW_DEV_LOGIN=false
EOF
  chmod 600 "$env_file"

  mkdir -p "$APP_DIR/apps/web"
  cat > "$APP_DIR/apps/web/.env.local" <<EOF
NEXT_PUBLIC_API_URL=${PUBLIC_API_URL}
NEXT_PUBLIC_ALLOW_DEV_LOGIN=false
EOF
}

load_env() {
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
  DOMAIN="${PUBLIC_WEB_URL#*://}"
  DOMAIN="${DOMAIN%%/*}"
}

sync_database_password() {
  local url="${DATABASE_URL}"
  local rest="${url#postgresql://}"
  local userpass="${rest%%@*}"
  local dbuser="${userpass%%:*}"
  local dbpass="${userpass#*:}"
  local sqlpass="${dbpass//\'/\'\'}"
  local afterhost="${rest#*@}"
  local dbname="${afterhost#*/}"
  dbname="${dbname%%\?*}"

  log "Checking PostgreSQL login for ${dbuser}..."
  if ! pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
    systemctl enable --now postgresql || true
    pg_ctlcluster 16 main start || true
  fi

  sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='${dbuser}'" | grep -q 1 \
    || sudo -u postgres psql -c "CREATE USER ${dbuser} WITH PASSWORD '${sqlpass}';"
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='${dbname}'" | grep -q 1 \
    || sudo -u postgres psql -c "CREATE DATABASE ${dbname} OWNER ${dbuser};"
  sudo -u postgres psql -c "ALTER USER ${dbuser} WITH PASSWORD '${sqlpass}';" >/dev/null
  sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE ${dbname} TO ${dbuser};" >/dev/null
  sudo -u postgres psql -d "$dbname" -c "GRANT ALL ON SCHEMA public TO ${dbuser};" >/dev/null

  if ! PGPASSWORD="$dbpass" psql -h 127.0.0.1 -U "$dbuser" -d "$dbname" -c "select 1" >/dev/null; then
    warn "127.0.0.1:5432 rejected the panel database login."
    ss -ltnp | grep 5432 || true
    die "Another program is using port 5432. Stop that Postgres or Docker container, then run this script again."
  fi
}

ensure_redis() {
  if redis-cli ping 2>/dev/null | grep -q PONG; then
    return
  fi
  log "Starting Redis..."
  systemctl enable --now redis-server || true
  systemctl restart redis-server || true
  if ! redis-cli ping 2>/dev/null | grep -q PONG; then
    warn "Redis is not answering."
    journalctl -u redis-server -n 30 --no-pager || true
    ss -ltnp | grep 6379 || true
    die "Free port 6379 and run this script again."
  fi
}

build_app() {
  log "Installing npm dependencies & building..."
  cd "$APP_DIR"
  npm install --no-fund --no-audit
  node node_modules/prisma/build/index.js generate --schema packages/db/prisma/schema.prisma
  node scripts/with-env.js node node_modules/prisma/build/index.js db push --schema packages/db/prisma/schema.prisma --accept-data-loss
  node node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json
  node node_modules/typescript/bin/tsc -p packages/db/tsconfig.json
  node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
  node node_modules/typescript/bin/tsc -p apps/worker/tsconfig.json
  mkdir -p "$APP_DIR/apps/web"
  cat > "$APP_DIR/apps/web/.env.local" <<EOF
NEXT_PUBLIC_API_URL=${PUBLIC_API_URL}
NEXT_PUBLIC_ALLOW_DEV_LOGIN=false
EOF
  (cd apps/web && node ../../node_modules/next/dist/bin/next build)
}

nginx_proxy_locations() {
  cat <<'EOF'
    client_max_body_size 32m;

    location /api/ {
        proxy_pass http://127.0.0.1:4000/api/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }

    location /health {
        proxy_pass http://127.0.0.1:4000/health;
    }

    location / {
        proxy_pass http://127.0.0.1:3000/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
EOF
}

reload_nginx() {
  if nginx -t; then
    systemctl enable nginx || true
    systemctl reload nginx || systemctl restart nginx || warn "Nginx did not reload. Port 80 may belong to another program."
  else
    warn "Nginx config test failed. The app can still run on ports 3000 and 4000."
  fi
}

setup_nginx() {
  local domain="$1"
  local cert="/etc/letsencrypt/live/${domain}/fullchain.pem"
  local key="/etc/letsencrypt/live/${domain}/privkey.pem"
  log "Configuring Nginx reverse proxy for ${domain}..."

  if [[ ! -f "$cert" && "${PUBLIC_WEB_URL:-}" == https://* ]]; then
    log "HTTPS certificate missing. Requesting one with certbot..."
    apt-get install -y certbot python3-certbot-nginx
    # Temporary HTTP site so certbot can validate the domain.
    cat > "/etc/nginx/sites-available/${APP_NAME}" <<EOF
server {
    listen 80;
    server_name ${domain};
$(nginx_proxy_locations)
}
EOF
    ln -sfn "/etc/nginx/sites-available/${APP_NAME}" "/etc/nginx/sites-enabled/${APP_NAME}"
    rm -f /etc/nginx/sites-enabled/default
    reload_nginx
    certbot --nginx -d "$domain" --non-interactive --agree-tos --register-unsafely-without-email --redirect \
      || warn "Certbot failed. The Mini App stays down until HTTPS works for ${domain}."
  fi

  if [[ -f "$cert" && -f "$key" ]]; then
    local ssl_opts="ssl_protocols TLSv1.2 TLSv1.3;"
    [[ -f /etc/letsencrypt/options-ssl-nginx.conf ]] && ssl_opts="include /etc/letsencrypt/options-ssl-nginx.conf;"
    cat > "/etc/nginx/sites-available/${APP_NAME}" <<EOF
server {
    listen 80;
    server_name ${domain};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl;
    server_name ${domain};
    ssl_certificate ${cert};
    ssl_certificate_key ${key};
    ${ssl_opts}

$(nginx_proxy_locations)
}
EOF
    log "HTTPS is configured for ${domain}"
  else
    cat > "/etc/nginx/sites-available/${APP_NAME}" <<EOF
server {
    listen 80;
    server_name ${domain};
$(nginx_proxy_locations)
}
EOF
    warn "No TLS certificate. Telegram Mini App needs https://${domain}"
  fi

  ln -sfn "/etc/nginx/sites-available/${APP_NAME}" "/etc/nginx/sites-enabled/${APP_NAME}"
  rm -f /etc/nginx/sites-enabled/default
  reload_nginx
}

setup_pm2() {
  log "Starting services with PM2..."
  cd "$APP_DIR"
  set -a
  # shellcheck disable=SC1091
  source "$APP_DIR/.env"
  set +a
  export NODE_ENV=production
  pm2 delete gmp-api >/dev/null 2>&1 || true
  pm2 delete gmp-worker >/dev/null 2>&1 || true
  pm2 delete gmp-web >/dev/null 2>&1 || true
  pm2 start "$APP_DIR/apps/api/dist/index.js" --name gmp-api --cwd "$APP_DIR/apps/api"
  pm2 start "$APP_DIR/apps/worker/dist/index.js" --name gmp-worker --cwd "$APP_DIR/apps/worker"
  pm2 start "$APP_DIR/node_modules/next/dist/bin/next" --name gmp-web --cwd "$APP_DIR/apps/web" -- start -H 127.0.0.1 -p 3000
  pm2 save
  pm2 startup systemd -u root --hp /root | sed -n 's/^\$ //p' | bash || true
  sleep 3
  echo -n "API  :4000/health -> "
  curl -sS -m 5 http://127.0.0.1:4000/health || echo FAIL
  echo
  echo -n "WEB  :3000        -> "
  curl -sS -m 5 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/ || echo FAIL
}

print_summary() {
  cat <<EOF

${GREEN}========================================${NC}
 God Member Panel is ready
${GREEN}========================================${NC}
 App dir:     ${APP_DIR}
 Web URL:     ${PUBLIC_WEB_URL}
 API URL:     ${PUBLIC_API_URL}
 Domain:      ${DOMAIN}
 Proxy:       socks5://${PROXY_HOST}:${PROXY_PORT}

 Useful:
   pm2 status
   pm2 logs
   pm2 restart all
   curl -fsSL https://raw.githubusercontent.com/miladgiotin074/GodMemberPanel/main/install-ubuntu.sh -o /tmp/gmp-install.sh && sudo bash /tmp/gmp-install.sh

 Next:
   1) Point DNS A record of ${DOMAIN} to this server
   2) Mini App requires HTTPS. Re-run this script if https://${DOMAIN} does not open
   3) In BotFather set Mini App URL to ${PUBLIC_WEB_URL}
   4) Ensure SOCKS5 proxy is listening on ${PROXY_HOST}:${PROXY_PORT}
${GREEN}========================================${NC}
EOF
}

pull_latest() {
  log "Updating code in ${APP_DIR}..."
  git -C "$APP_DIR" fetch origin
  git -C "$APP_DIR" checkout "$BRANCH"
  git -C "$APP_DIR" reset --hard "origin/${BRANCH}"
}

deploy_release() {
  pull_latest
  load_env
  sync_database_password
  ensure_redis
  build_app
  setup_nginx "$DOMAIN"
  setup_pm2
  print_summary
}

main() {
  need_root
  echo
  echo "=== GMP installer v7 ==="
  if [[ -f "$APP_DIR/.env" && -d "$APP_DIR/.git" ]]; then
    echo "=== God Member Panel — update ==="
    echo
    log "Existing install found. Updating without questions."
    ensure_packages
    deploy_release
    exit 0
  fi

  ensure_tty_input
  echo "=== God Member Panel — Ubuntu installer ==="
  echo

  prompt REPO_URL "GitHub repo URL" "${REPO_URL}"

  prompt DOMAIN "Public domain / server IP for Mini App (e.g. panel.example.com or 1.2.3.4)"
  prompt PUBLIC_SCHEME "http or https (use http if no TLS yet)" "http"
  PUBLIC_WEB_URL="${PUBLIC_SCHEME}://${DOMAIN}"
  PUBLIC_API_URL="${PUBLIC_SCHEME}://${DOMAIN}"

  prompt_secret BOT_TOKEN "Telegram BOT_TOKEN"
  prompt BOT_USERNAME "Bot username without @"
  prompt ADMIN_TELEGRAM_IDS "Admin Telegram user IDs (comma-separated)"
  prompt TG_API_ID "Telegram api_id (my.telegram.org)"
  prompt_secret TG_API_HASH "Telegram api_hash"
  prompt PROXY_HOST "SOCKS5 proxy host" "127.0.0.1"
  prompt PROXY_PORT "SOCKS5 proxy port" "10808"
  prompt PROXY_USERNAME "SOCKS5 username (press Enter if none)" "-"
  prompt PROXY_PASSWORD "SOCKS5 password (press Enter if none)" "-"
  [[ "$PROXY_USERNAME" == "-" ]] && PROXY_USERNAME=""
  [[ "$PROXY_PASSWORD" == "-" ]] && PROXY_PASSWORD=""
  prompt WORKER_CONCURRENCY "Worker concurrency" "5"

  DB_USER="gmp"
  DB_NAME="god_member_panel"
  DB_PASS="$(rand_hex)"
  JWT_SECRET="$(rand_hex)"
  DATABASE_URL="postgresql://${DB_USER}:${DB_PASS}@127.0.0.1:5432/${DB_NAME}?schema=public"

  install_packages
  setup_postgres "$DB_USER" "$DB_PASS" "$DB_NAME"
  clone_or_update "$REPO_URL"
  write_env
  deploy_release
}

main "$@"
