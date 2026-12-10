#!/usr/bin/env bash
# Haraka v3.4.2 (bench/v3, MIT): SMTP in on $SMTP_PORT, queued on disk (v3 does not fsync), relayed to
# $SINK_HOST:$SINK_PORT by outbound with a get_mx hook. See ../COMPETITORS.md.
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

NAME="$NAME_PREFIX-haraka-v3"
BIN="$REPO/bench/v3/node_modules/Haraka/bin/haraka"
NODES="${HARAKA_NODES:-cpus}"

outbound_ini() {
  printf '[main]\nconcurrency_max=%s\nlocal_mx_ok=true\ndisabled=%s\n' "${OUTBOUND_CONCURRENCY:-50}" "$1"
}

start() {
  DATA="$(mkdir -p "$1" && cd "$1" && pwd)"
  require_sink
  stop_container
  local inst="$DATA/haraka"
  rm -rf "$inst"
  node "$BIN" -i "$inst" >/dev/null
  local cfg="$inst/config"
  printf '[main]\nlisten=%s:%s\nnodes=%s\ninactivity_timeout=600\n' "$BIND" "$SMTP_PORT" "$NODES" >"$cfg/smtp.ini"
  printf '[main]\nlevel=warn\ntimestamps=false\nformat=default\n' >"$cfg/log.ini"
  echo haraka-v3.bench.test >"$cfg/me"
  printf 'bench_relay\ntls\nbench_mx\n' >"$cfg/plugins"
  outbound_ini false >"$cfg/outbound.ini"
  haraka_tls "$cfg"
  # The tls plugin generates dhparams.pem with openssl on first use; the Node image has no openssl.
  local dh
  dh="$(dirname "$TLS_CERT")/dhparams.pem"
  [[ -f "$dh" ]] || openssl dhparam -dsaparam -out "$dh" 2048 2>/dev/null
  install -m 0644 "$dh" "$cfg/dhparams.pem"
  haraka_relay_plugin "$inst/plugins"
  cat >"$inst/plugins/bench_mx.js" <<'EOF'
exports.hook_get_mx = function (next, hmail, domain) {
  next(OK, { exchange: process.env.BENCH_SINK_HOST, port: Number(process.env.BENCH_SINK_PORT), priority: 10 })
}
EOF
  run_node "$inst" "BENCH_SINK_HOST=$SINK_HOST" "BENCH_SINK_PORT=$SINK_PORT" -- "$BIN" -c "$inst"
  wait_port "$SMTP_PORT" 60
  printf '{"server":"haraka-v3","smtp":%d}\n' "$SMTP_PORT"
}

# outbound.ini `disabled` (v3 outbound/config.js): queued mail waits and is retried each second. v3 picks up
# disabled=false on its config reload but not disabled=true, so hold restarts the (empty-queued) server. Written inside
# the container, so the server's file watch sees it on every platform.
set_disabled() {
  local file
  file="$(docker inspect -f '{{.Config.WorkingDir}}' "$NAME")/config/outbound.ini"
  docker exec "$NAME" node -e 'require("node:fs").writeFileSync(process.argv[1], process.argv[2])' "$file" "$(outbound_ini "$1")"
  if [[ "$1" == true ]]; then
    docker restart "$NAME" >/dev/null
    wait_port "$SMTP_PORT" 60
  else
    sleep 2
  fi
}

case "${1:-}" in
  start) start "${2:?usage: run.sh start <datadir>}" ;;
  stop) stop_container ;;
  hold) set_disabled true ;;
  release) set_disabled false ;;
  pid) container_pid_of node ;;
  pids) container_pids ;;
  *) echo "usage: run.sh start <datadir> | stop | hold | release | pid | pids" >&2; exit 2 ;;
esac
