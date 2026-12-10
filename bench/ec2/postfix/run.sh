#!/usr/bin/env bash
# Postfix (IPL-1.0/EPL-2.0, black box: Ubuntu 24.04 package + postfix.org docs only). See ../COMPETITORS.md.
# SMTP in on $SMTP_PORT for example.com, queued in <datadir>/spool, relayed to $SINK_HOST:$SINK_PORT.
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

IMAGE=haraka-bench-postfix:3.8.6-1ubuntu0.1
NAME="$NAME_PREFIX-postfix"

start() {
  local data
  data="$(mkdir -p "$1" && cd "$1" && pwd)"
  require_sink
  stop_container
  docker image inspect "$IMAGE" >/dev/null 2>&1 || docker build -q -t "$IMAGE" "$EC2_DIR/postfix" >&2
  mkdir -p "$data/spool"
  stage_tls "$data"
  docker run -d --name "$NAME" --network host --ulimit nofile=65536:65536 \
    -e BIND="$BIND" -e SMTP_PORT="$SMTP_PORT" -e SINK_HOST="$SINK_HOST" -e SINK_PORT="$SINK_PORT" \
    -e OUTBOUND_CONCURRENCY="${OUTBOUND_CONCURRENCY:-50}" -e SMTPD_PROCESSES="${SMTPD_PROCESSES:-6000}" \
    -v "$data/spool:/var/spool/postfix" -v "$data/tls:/etc/postfix-tls:ro" "$IMAGE" >/dev/null
  wait_port "$SMTP_PORT" 60
  printf '{"server":"postfix","smtp":%d}\n' "$SMTP_PORT"
}

# postconf.5 defer_transports: mail for the smtp transport stays queued until released; postqueue -f then delivers it.
hold() { docker exec "$NAME" sh -c 'postconf -e defer_transports=smtp && postfix reload' >/dev/null 2>&1; }
release() { docker exec "$NAME" sh -c 'postconf -e defer_transports= && postfix reload && postqueue -f' >/dev/null 2>&1; }

case "${1:-}" in
  start) start "${2:?usage: run.sh start <datadir>}" ;;
  stop) stop_container ;;
  hold) hold ;;
  release) release ;;
  pid) container_pid_of master ;;
  pids) container_pids ;;
  *) echo "usage: run.sh start <datadir> | stop | hold | release | pid | pids" >&2; exit 2 ;;
esac
