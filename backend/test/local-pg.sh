#!/usr/bin/env bash
# Start a throwaway local Postgres for the access-boundary tests.
# Usage: test/local-pg.sh start|stop     (prints the connection URL on start)
set -euo pipefail
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"
DIR="${VCS_PG_DIR:-/var/lib/postgresql/vcs-test}"
PORT="${VCS_PG_PORT:-54329}"
run() { if [ "$(id -u)" = 0 ]; then su postgres -c "$*"; else bash -c "$*"; fi; }

case "${1:-start}" in
  start)
    if [ ! -d "$DIR/data" ]; then
      run "mkdir -p '$DIR' && '$PGBIN/initdb' -D '$DIR/data' -A trust -U postgres >/dev/null"
    fi
    if ! run "'$PGBIN/pg_ctl' -D '$DIR/data' status" >/dev/null 2>&1; then
      run "'$PGBIN/pg_ctl' -D '$DIR/data' -o '-p $PORT -k $DIR -c listen_addresses=127.0.0.1' -l '$DIR/log' -w start" >/dev/null
    fi
    echo "postgres://postgres@127.0.0.1:$PORT/postgres"
    ;;
  stop)
    run "'$PGBIN/pg_ctl' -D '$DIR/data' -m fast stop" || true
    ;;
esac
