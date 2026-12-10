#!/usr/bin/env bash
# Daily database backup (run by /etc/cron.d/gmp-backup). Keeps the newest 7 dumps.
set -euo pipefail
APP_DIR="${APP_DIR:-/opt/god-member-panel}"
cd "$APP_DIR"
set -a
# shellcheck disable=SC1091
source "$APP_DIR/.env"
set +a
# shellcheck source=lib-deploy.sh
source "$APP_DIR/scripts/lib-deploy.sh"
backup_db daily
