#!/usr/bin/env bash
# Runs docker compose with whichever binary is available (plugin or standalone).
set -euo pipefail
cd "$(dirname "$0")/.."
if docker compose version >/dev/null 2>&1; then
  exec docker compose "$@"
elif command -v docker-compose >/dev/null 2>&1; then
  exec docker-compose "$@"
else
  echo "docker compose not found. Install Docker Desktop, or: brew install colima docker docker-compose && colima start" >&2
  exit 1
fi
