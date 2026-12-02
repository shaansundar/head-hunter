#!/usr/bin/env bash
# Runs a SQL query against the dev database (or DATABASE_URL). Usage: scripts/sql.sh "select 1"
set -euo pipefail
exec psql "${DATABASE_URL:-postgres://headhunter:headhunter@127.0.0.1:5442/headhunter}" -At -F ' | ' -c "$1"
