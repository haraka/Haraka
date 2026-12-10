#!/usr/bin/env bash
# Stalwart (AGPL-3.0, black box: official image + stalw.art docs only). See ../COMPETITORS.md.
# MODE=relay (default): SMTP in on $SMTP_PORT, every recipient relayed to $SINK_HOST:$SINK_PORT.
# MODE=mailbox: example.com is local with user0..user7 (log in as userN@example.com, password bench-password-1234),
# mail is delivered to mailboxes; IMAP, JMAP (http://<host>:$HTTP_PORT/jmap, PUBLIC_URL sets the advertised base) and
# LMTP (loading) are served.
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

IMAGE=stalwartlabs/stalwart:v1.2.2@sha256:7e81ee9912eb3b45eee2e5b75c3c85b316162fdb88257c22a891506d19e4ffa2
CLI_IMAGE=stalwartlabs/cli:2.0.1@sha256:4380a49b2bcd46094b8e2aa022d9ed94dc36b9dee004d74e9fb94d0668d7360b
NAME="$NAME_PREFIX-stalwart"
MODE="${MODE:-relay}"
OUTBOUND_CONCURRENCY="${OUTBOUND_CONCURRENCY:-50}"
ADMIN="admin:bench-admin-1234"
HERE="$EC2_DIR/stalwart"

run_server() {
  docker run -d --name "$NAME" --network host --init --ulimit nofile=65536:65536 \
    -e STALWART_RECOVERY_ADMIN="$ADMIN" -e STALWART_HOSTNAME=stalwart.bench.test \
    -e STALWART_PUBLIC_URL="${PUBLIC_URL:-http://$(probe_host):$HTTP_PORT}" "$@" \
    -v "$DATA/etc:/etc/stalwart" -v "$DATA/data:/var/lib/stalwart" -v "$DATA/tls:/etc/stalwart-tls:ro" \
    "$IMAGE" >/dev/null
}

apply_plan() {
  docker run --rm --network host -v "$DATA:/work" -w /work \
    -e STALWART_URL="http://$(probe_host):$HTTP_PORT" -e STALWART_USER="${ADMIN%%:*}" -e STALWART_PASSWORD="${ADMIN#*:}" \
    "$CLI_IMAGE" --no-color "$@"
}

# mta/outbound/queue/management: a paused queue accepts and queues mail but delivers nothing (state is in memory).
queue_action() { DATA="$(pwd)" apply_plan create "Action/$1" --json '{}' >/dev/null; }

render_plan() {
  {
    cat "$HERE/plan.ndjson"
    [[ "$MODE" == mailbox ]] && cat "$HERE/plan-mailbox.ndjson"
    [[ "${1:-}" == init ]] && cat "$HERE/plan-init.ndjson"
    true
  } | sed -e "s/@SMTP_BIND@/$BIND:$SMTP_PORT/" -e "s/@IMAP_BIND@/$BIND:$IMAP_PORT/" -e "s/@HTTP_BIND@/$BIND:$HTTP_PORT/" -e "s/@LMTP_BIND@/$BIND:$LMTP_PORT/" \
      -e "s/@SINK_HOST@/$SINK_HOST/" -e "s/@SINK_PORT@/$SINK_PORT/" -e "s/@OUTBOUND_CONCURRENCY@/$OUTBOUND_CONCURRENCY/" \
    >"$DATA/plan-${1:-update}.ndjson"
}

start() {
  DATA="$(mkdir -p "$1" && cd "$1" && pwd)"
  if [[ "$MODE" == relay ]]; then require_sink; else SINK_HOST="${SINK_HOST:-127.0.0.1}" SINK_PORT="${SINK_PORT:-25}"; fi
  stop_container
  mkdir -p "$DATA/etc" "$DATA/data"
  chmod 0777 "$DATA/etc" "$DATA/data"
  stage_tls "$DATA"
  render_plan init
  render_plan
  if [[ ! -f "$DATA/etc/config.json" ]]; then
    echo '{"@type":"RocksDb","path":"/var/lib/stalwart/"}' >"$DATA/etc/config.json"
    # Declarative deployment (stalw.art/docs/configuration/declarative-deployments): apply in recovery mode, so the
    # default listeners (ports 25, 443, ...) are never created.
    run_server -e STALWART_RECOVERY_MODE=1 -e STALWART_RECOVERY_MODE_PORT="$HTTP_PORT" -e STALWART_RECOVERY_MODE_BIND="$BIND"
    wait_port "$HTTP_PORT" 120
    apply_plan apply --file plan-init.ndjson >&2
    stop_container
  fi
  run_server
  wait_port "$SMTP_PORT" 120
  wait_port "$HTTP_PORT" 30
  # The first normal start creates defaults (inbound throttles, a queue quota) that this second pass removes.
  apply_plan apply --file plan-update.ndjson >&2
  apply_plan create Action/ReloadSettings --json '{}' >&2
  printf '{"server":"stalwart","mode":"%s","smtp":%d,"lmtp":%d,"imap":%d,"jmap":%d}\n' \
    "$MODE" "$SMTP_PORT" "$LMTP_PORT" "$IMAP_PORT" "$HTTP_PORT"
}

case "${1:-}" in
  start) start "${2:?usage: run.sh start <datadir>}" ;;
  stop) stop_container ;;
  hold) queue_action PauseMtaQueue ;;
  release) queue_action ResumeMtaQueue ;;
  pid) container_pid_of stalwart ;;
  pids) container_pids ;;
  *) echo "usage: run.sh start <datadir> | stop | hold | release | pid | pids" >&2; exit 2 ;;
esac
