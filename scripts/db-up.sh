#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if ! docker info >/dev/null 2>&1; then
  echo "Docker daemon is not reachable. Start Docker Desktop or run: colima start" >&2
  exit 1
fi
./scripts/compose.sh up -d postgres
echo -n "waiting for postgres"
for _ in $(seq 1 60); do
  status=$(docker inspect -f '{{.State.Health.Status}}' headhunter-postgres-1 2>/dev/null || echo starting)
  if [ "$status" = "healthy" ]; then echo " ready (127.0.0.1:5442)"; exit 0; fi
  echo -n "."; sleep 1
done
echo " timed out" >&2; exit 1
