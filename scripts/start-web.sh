#!/usr/bin/env bash
# LaunchAgent entry point (local.headhunter.web): waits for Postgres, then serves the production dashboard build.
set -euo pipefail
cd "$(dirname "$0")/.."
./scripts/wait-for-db.sh
if [ ! -f apps/web/.next/BUILD_ID ]; then
  echo "No production build: run pnpm build" >&2
  exit 1
fi
cd apps/web
exec node ./node_modules/next/dist/bin/next start -H 127.0.0.1 -p 3737
