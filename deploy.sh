#!/usr/bin/env bash
set -euo pipefail
cd "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
command=${1:-help}
case "$command" in
  dev) exec node_modules/.bin/astro dev --host 127.0.0.1 --port "${DEV_PORT:-3030}" ;;
  build|prod-build)
    npm ci --include=dev --no-audit --no-fund
    npm audit --omit=dev --audit-level=high
    npm run build
    node tests/pilot-verify.mjs
    python3 scripts/static-release.py stamp
    exit ;;
  prod|prod-swap|prod-rollback) exec python3 scripts/static-release.py "$command" ;;
  *) echo 'Usage: ./deploy.sh dev|build|prod-build|prod|prod-swap|prod-rollback'; exit 1 ;;
esac
