#!/usr/bin/env bash
# LaunchAgent entry point (local.headhunter.worker): waits for Postgres, applies migrations, then runs the worker.
set -euo pipefail
cd "$(dirname "$0")/.."
./scripts/wait-for-db.sh
./node_modules/.bin/tsx apps/cli/src/main.ts db:migrate
exec ./node_modules/.bin/tsx apps/worker/src/main.ts
