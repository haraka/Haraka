#!/usr/bin/env bash
# Haraka v4 bulk (MODE=bulk) with the Postgres queue (@haraka/queue-postgres): a postgres:17 container on this host,
# data in <datadir>/pg, its default durability (synchronous_commit on). Its CPU and memory count as v4's (bulk.sh).
# PG_MAX_CONNECTIONS (200): the default 100 is below 16 workers × queue.ini [postgres] pool (10).
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

NAME="$NAME_PREFIX-haraka-v4-pg"
DB="$NAME-db"
PG_PORT=$((HTTP_PORT + 2))

case "${1:-}" in
  start)
    data="$(mkdir -p "$2" && cd "$2" && pwd)"
    docker rm -f "$DB" >/dev/null 2>&1 || true
    docker run -d --name "$DB" --network host -e POSTGRES_PASSWORD=bench -e PGPORT="$PG_PORT" \
      -v "$data/pg:/var/lib/postgresql/data" postgres:17 -c max_connections="${PG_MAX_CONNECTIONS:-200}" >/dev/null
    BIND=127.0.0.1 wait_port "$PG_PORT" 60
    until docker exec "$DB" pg_isready -q -p "$PG_PORT"; do sleep 0.5; done
    ;;
  stop) docker rm -f "$DB" >/dev/null 2>&1 || true ;;
esac
SERVER=haraka-v4-pg QUEUE_POSTGRES="postgres://postgres:bench@127.0.0.1:$PG_PORT/postgres" \
  exec "$(dirname "${BASH_SOURCE[0]}")/../haraka-v4/run.sh" "$@"
