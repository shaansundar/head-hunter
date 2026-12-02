#!/usr/bin/env bash
# Waits (up to ~15 minutes after login) for Docker and the Postgres container; starts Colima once if it is installed.
set -uo pipefail
cd "$(dirname "$0")/.."
tried_colima=0
for _ in $(seq 1 90); do
  if docker info >/dev/null 2>&1; then
    if ./scripts/db-up.sh >/dev/null 2>&1; then exit 0; fi
  elif [ "$tried_colima" = 0 ] && command -v colima >/dev/null 2>&1; then
    tried_colima=1
    colima start >/dev/null 2>&1 || true
  fi
  sleep 10
done
echo "Postgres did not come up (is Docker/Colima running?)" >&2
exit 1
