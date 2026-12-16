#!/usr/bin/env bash
# Haraka v4 from this tree (the haraka bin, packages/kernel/haraka/src/bin.ts), no filters. See ../COMPETITORS.md.
# MODE=relay (default): SMTP in on $SMTP_PORT, FS queue (fsync on), outbound smarthost [relay] to $SINK_HOST:$SINK_PORT.
# PREFILL=N (relay): the queue holds N messages of PREFILL_SIZE bytes before the start (bench/outbound/v4.ts's way); v4
# has no hold that works with nodes > 0 (see COMPETITORS.md).
# MODE=mailbox: bench/mailbox/run.ts's instance (SMTP → queue → deliver → store-sqlite + blob-pack + FTS5), user0..user7.
# MODE=imap: the daemon with the directory, store-sqlite + blob-pack + FTS5 and the IMAP service, users userN@example.com.
# MODE=bulk: bench/bulk/profile.ts's install for SCENARIO: outbound and bulk-inject (HTTP on $HTTP_PORT), the SQLite
# queue (QUEUE_POSTGRES=<url>: the Postgres queue), fsync on, traffic shaping; MX lookups through RESOLV_CONF.
# EVENTS=file|webhook: delivery event export (bulk-events) to data/events.ndjson or to EVENTS_URL (allowed EVENTS_ALLOW).
# Both: HARAKA_NODES workers (default cpus) sharing STORE_PROCESSES store processes (default 2, the product default).
# DIRECT_LOCAL=1 (mailbox): deliver.ini [main] direct_local = true (default off): local mail goes to the store at end of
# DATA, committed (and synced unless STORE_FSYNC=false) before the 250, instead of through a queue file.
# SEARCH=none (mailbox): no FTS5 index, a diagnostic for its cost. HARAKA_NODE_OPTIONS: NODE_OPTIONS for the server
# (e.g. --max-semi-space-size=64, which also turns off the workers' own cap).
# USE_DIST=1: stage compiled dist/*.js into DIST_DIR (default $REPO/.work/dist-tree) once via npm run build +
# tools/dist-stage.ts and run packages/kernel/haraka/dist/bin.js without runtime TypeScript stripping (keeping $REPO
# intact for bench/*.ts helpers). DIST_REBUILD=1 forces re-staging.
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

# haraka-v4-nofsync/run.sh runs this script as that server, with QUEUE_FSYNC=false
SERVER="${SERVER:-haraka-v4}"
NAME="$NAME_PREFIX-$SERVER"
USE_DIST="${USE_DIST:-0}"
DIST_DIR="${DIST_DIR:-$REPO/.work/dist-tree}"
if [[ "$USE_DIST" == 1 ]]; then
  CLI="$DIST_DIR/packages/kernel/haraka/dist/bin.js"
  DIST_JSON=true
else
  CLI="$REPO/packages/kernel/haraka/src/bin.ts"
  DIST_JSON=false
fi
MODE="${MODE:-relay}"
NODES="${HARAKA_NODES:-cpus}"
STORE_PROCESSES="${STORE_PROCESSES:-2}"
SEARCH="${SEARCH:-fts5}"
DIRECT_LOCAL_JSON=$([[ "${DIRECT_LOCAL:-0}" == 1 ]] && echo true || echo false)
ACCOUNTS=8
PASSWORD=bench-password-1234

relay_instance() {
  local inst=$1 cfg="$1/config"
  require_sink
  mkdir -p "$cfg"
  printf 'smtp\noutbound\n' >"$cfg/services"
  printf 'bench_relay\n' >"$cfg/plugins"
  echo haraka-v4.bench.test >"$cfg/me"
  printf '[main]\nlevel=warn\nformat=text\n' >"$cfg/log.ini"
  printf '[main]\nnodes=%s\nidle_timeout=600s\n[listener:smtp]\nhost=%s\nport=%s\ntls=starttls\nauth=none\nmax_connections=0\nmax_connections_per_ip=0\n' \
    "$NODES" "$BIND" "$SMTP_PORT" >"$cfg/smtp.ini"
  printf '[main]\ndir=data/queue\nfsync=%s\n' "${QUEUE_FSYNC:-true}" >"$cfg/queue.ini"
  printf '[main]\nmax_connections=%s\nmax_per_destination=%s\nlocal_mx_ok=true\n[tls]\nmta_sts=false\n[relay]\nhost=%s\nport=%s\n' \
    "${OUTBOUND_CONCURRENCY:-50}" "${OUTBOUND_CONCURRENCY:-50}" "$SINK_HOST" "$SINK_PORT" >"$cfg/outbound.ini"
  printf '[main]\nenabled=false\n' >"$cfg/http.ini"
  haraka_tls "$cfg"
  haraka_relay_plugin "$inst/plugins"
  echo '{"name":"bench-relay","private":true}' >"$inst/package.json"
  [[ -n "${PREFILL:-}" ]] && prefill "$inst/data/queue" "$PREFILL" "${PREFILL_SIZE:-4096}"
  run_node "$inst" ${HARAKA_NODE_OPTIONS:+"NODE_OPTIONS=$HARAKA_NODE_OPTIONS"} -- "$CLI" -c "$inst"
  wait_port "$SMTP_PORT" 60
  printf '{"server":"%s","mode":"relay","smtp":%d,"dist":%s}\n' "$SERVER" "$SMTP_PORT" "$DIST_JSON"
}

# N queue items as bench/outbound/v4.ts writes them: class remote, one recipient each, the durable FS queue.
prefill() {
  (cd "$REPO" && node --input-type=module -e "
    const { createLogger } = await import('haraka/core')
    const { createFsQueueStore } = await import('haraka/queue')
    const { envelopeAddress } = await import('haraka/outbound')
    const { MESSAGE } = await import('./bench/outbound/v4.ts')
    const log = createLogger({ sinks: [], level: 'warn' }, { scope: 'boot' })
    const store = createFsQueueStore({ dir: '$1', log, exclusive: true, watch: false })
    for (let i = 0; i < $2; i++) {
      await store.enqueue({
        traceId: 'p' + i, tenant: null, mailFrom: envelopeAddress('bench@src.test'), mailParams: {},
        rcpts: [{ address: envelopeAddress('u' + i + '@example.com'), params: {},
          destination: { class: 'remote', domain: 'example.com', transport: 'smtp', relay: null } }],
        notes: {}, origin: { session: null, txn: null, remoteIp: null, auth: null }, dsn: {},
        body: new Blob([MESSAGE(i, $3)]).stream(),
      })
    }
    await store.close()")
}

mailbox_instance() {
  local inst=$1
  BENCH_LISTEN_HOST="$BIND" node --input-type=module -e "
    const { writeMailboxInstance } = await import('$REPO/bench/mailbox/run.ts')
    writeMailboxInstance('$inst', { accounts: $ACCOUNTS, port: $SMTP_PORT, nodes: '$NODES',
      storeProcesses: $STORE_PROCESSES, search: '$SEARCH', queueFsync: ${QUEUE_FSYNC:-true},
      storeFsync: ${STORE_FSYNC:-true}, directLocal: $DIRECT_LOCAL_JSON })"
  run_node "$inst" ${HARAKA_NODE_OPTIONS:+"NODE_OPTIONS=$HARAKA_NODE_OPTIONS"} -- "$CLI" -c "$inst"
  wait_port "$SMTP_PORT" 60
  printf '{"server":"%s","mode":"mailbox","smtp":%d,"nodes":"%s","store_processes":%d,"direct_local":%s,"dist":%s}\n' \
    "$SERVER" "$SMTP_PORT" "$NODES" "$STORE_PROCESSES" "$DIRECT_LOCAL_JSON" "$DIST_JSON"
}

# The daemon with the directory (default scrypt hashing), the store and the IMAP service; no SMTP.
imap_instance() {
  local inst=$1 cfg="$1/config" accounts=""
  mkdir -p "$cfg"
  for ((i = 0; i < ACCOUNTS; i++)); do
    accounts+="${accounts:+,}{\"login\":\"user$i@example.com\",\"password\":\"$PASSWORD\"}"
  done
  printf '{"domains":["example.com"],"accounts":[%s]}\n' "$accounts" >"$cfg/accounts.json"
  printf 'auth\nstore\nimap\n' >"$cfg/services"
  : >"$cfg/plugins"
  echo haraka-v4.bench.test >"$cfg/me"
  printf '[main]\nlevel=warn\nformat=text\n' >"$cfg/log.ini"
  printf '[main]\nnodes=%s\n' "$NODES" >"$cfg/smtp.ini"
  printf '[main]\nenabled=false\n' >"$cfg/http.ini"
  # imaptest logs in with LOGIN over plain TCP, as against Dovecot and Stalwart
  printf '[main]\nplaintext_without_tls=true\n[directory]\npath=data/directory.sqlite\n[bootstrap]\naccounts=config/accounts.json\n' \
    >"$cfg/auth.ini"
  printf '[main]\ndriver=sqlite\nblob=pack\nsearch=fts5\n[processes]\ncount=%d\n[sqlite]\ndir=data/accounts\n[pack]\ndir=data/pack\n[search]\ndir=data/search\n' \
    "$STORE_PROCESSES" >"$cfg/store.ini"
  # IMAPS is unused here: port 0
  printf '[main]\nlogin_requires_tls=false\n[listener]\nimap=%s:%s\nimaps=%s:0\n' "$BIND" "$IMAP_PORT" "$BIND" >"$cfg/imap.ini"
  haraka_tls "$cfg"
  echo '{"name":"bench-imap","private":true}' >"$inst/package.json"
  run_node "$inst" ${HARAKA_NODE_OPTIONS:+"NODE_OPTIONS=$HARAKA_NODE_OPTIONS"} -- "$CLI" -c "$inst"
  wait_port "$IMAP_PORT" 60
  printf '{"server":"haraka-v4","mode":"imap","imap":%d,"nodes":"%s","store_processes":%d,"dist":%s}\n' \
    "$IMAP_PORT" "$NODES" "$STORE_PROCESSES" "$DIST_JSON"
}

bulk_instance() {
  local inst=$1
  (cd "$REPO" && node bench/bulk/profile.ts v4 "$inst" "${SCENARIO:?SCENARIO is required}" --bind "$BIND" \
    --http-port "$HTTP_PORT" --nodes "$NODES" ${QUEUE_POSTGRES:+--postgres "$QUEUE_POSTGRES"} \
    ${EVENTS:+--events "$EVENTS" --events-url "$EVENTS_URL" --events-allow "$EVENTS_ALLOW"})
  # the event webhook's certificate is the bench's own
  run_node "$inst" ${HARAKA_NODE_OPTIONS:+"NODE_OPTIONS=$HARAKA_NODE_OPTIONS"} \
    ${EVENTS:+"NODE_EXTRA_CA_CERTS=$TLS_CERT"} -- "$CLI" -c "$inst"
  wait_port "$HTTP_PORT" 60
  printf '{"server":"%s","mode":"bulk","http":%d,"nodes":"%s","dist":%s}\n' "$SERVER" "$HTTP_PORT" "$NODES" "$DIST_JSON"
}

prepare_dist() {
  [[ "$USE_DIST" == 1 ]] || return 0
  if [[ -f "$DIST_DIR/.staged" && "${DIST_REBUILD:-0}" != 1 ]]; then return 0; fi
  local tmp="${DIST_DIR}.tmp.$$"
  rm -rf "$tmp"
  mkdir -p "$(dirname "$DIST_DIR")" "$tmp"
  if ! (
    set -e
    (cd "$REPO" && npm run build >/dev/null)
    # what the Docker runtime image holds (packages/kernel/suite/docker/Dockerfile)
    cp -a "$REPO/package.json" "$REPO/package-lock.json" "$REPO/packages" "$REPO/node_modules" "$tmp/"
    (cd "$REPO" && node --input-type=module -e \
      "import { stageDist } from './tools/dist-stage.ts'; stageDist({ root: process.argv[1] })" "$tmp") >/dev/null
    touch "$tmp/.staged"
  ); then
    rm -rf "$tmp"
    return 1
  fi
  rm -rf "$DIST_DIR"
  mv "$tmp" "$DIST_DIR"
}

start() {
  DATA="$(mkdir -p "$1" && cd "$1" && pwd)"
  prepare_dist
  stop_container
  rm -rf "$DATA/haraka"
  "${MODE}_instance" "$DATA/haraka"
}

# halt: stop the container and keep it and its data; resume: start it again (a restart on the same queue)
case "${1:-}" in
  start) start "${2:?usage: run.sh start <datadir>}" ;;
  stop) stop_container ;;
  halt) docker stop -t "${STOP_TIMEOUT:-120}" "$NAME" >/dev/null ;;
  resume) docker start "$NAME" >/dev/null && wait_port "${RESUME_PORT:-$HTTP_PORT}" 600 ;;
  pid) container_pid_of node ;;
  pids) container_pids ;;
  *) echo "usage: run.sh start <datadir> | stop | halt | resume | pid | pids" >&2; exit 2 ;;
esac
