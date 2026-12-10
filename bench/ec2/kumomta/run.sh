#!/usr/bin/env bash
# KumoMTA (Apache-2.0): official image + docs.kumomta.com. See ../COMPETITORS.md.
# SMTP in on $SMTP_PORT for example.com, spooled in <datadir>/spool, relayed to $SINK_HOST:$SINK_PORT.
# Default spool: LocalDisk with flush=true, the configuration that syncs before 250. SPOOL_KIND=RocksDB (the
# recommended spool) and SPOOL_FLUSH=false select the faster, unsynced variants.
# MODE=bulk: bulk.lua for SCENARIO (bench/bulk/profile.ts writes its shaping.toml): HTTP injection on $HTTP_PORT from
# TRUSTED_HOSTS, MX delivery through RESOLV_CONF's DNS server, the tsa-daemon in a second container
# ($NAME-tsa, its CPU and memory count as KumoMTA's), LocalDisk spool with flush.
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

IMAGE=ghcr.io/kumocorp/kumomta:2026.09.29-b90d8bc1@sha256:44b4b1da88c506630ac2fa6a064db60b2afe23fca862a52823223045564a839c
NAME="$NAME_PREFIX-kumomta"

start() {
  local data
  data="$(mkdir -p "$1" && cd "$1" && pwd)"
  require_sink
  stop_container
  mkdir -p "$data/spool"
  chmod 0777 "$data/spool"
  stage_tls "$data"
  docker run -d --name "$NAME" --network host --ulimit nofile=65536:65536 \
    -e BIND="$BIND" -e SMTP_PORT="$SMTP_PORT" -e HTTP_PORT="$ADMIN_PORT" -e SINK_HOST="$SINK_HOST" -e SINK_PORT="$SINK_PORT" \
    -e OUTBOUND_CONCURRENCY="${OUTBOUND_CONCURRENCY:-50}" -e SPOOL_KIND="${SPOOL_KIND:-LocalDisk}" -e SPOOL_FLUSH="${SPOOL_FLUSH:-true}" -e MIN_FREE_SPACE="${MIN_FREE_SPACE:-10%}" \
    -v "$EC2_DIR/kumomta/init.lua:/opt/kumomta/etc/policy/init.lua:ro" \
    -v "$data/spool:/var/spool/kumomta" -v "$data/tls:/etc/kumo-tls:ro" "$IMAGE" >/dev/null
  wait_port "$SMTP_PORT" 60
  printf '{"server":"kumomta","smtp":%d,"admin":%d}\n' "$SMTP_PORT" "$ADMIN_PORT"
}

TSA_PORT=${TSA_PORT:-8008}

start_bulk() {
  local data policy retry resolv=()
  data="$(mkdir -p "$1" && cd "$1" && pwd)"
  policy="$data/policy"
  stop_container
  docker rm -f "$NAME-tsa" >/dev/null 2>&1 || true
  mkdir -p "$data/spool" "$policy"
  chmod 0777 "$data/spool"
  (cd "$REPO" && node bench/bulk/profile.ts kumo "$policy" "${SCENARIO:?SCENARIO is required}")
  retry=$(cd "$REPO" && node bench/bulk/profile.ts json "$SCENARIO" | node -pe 'JSON.parse(require("node:fs").readFileSync(0)).retry')
  cp "$EC2_DIR/kumomta/bulk.lua" "$policy/init.lua"
  cp "$EC2_DIR/kumomta/tsa_init.lua" "$policy/tsa_init.lua"
  if [[ -n "${RESOLV_CONF:-}" ]]; then resolv=(-v "$RESOLV_CONF:/etc/resolv.conf:ro"); fi
  # as the single-node-docker example of the KumoMTA repository runs it
  docker run -d --name "$NAME-tsa" --network host --restart unless-stopped -e TSA_PORT="$TSA_PORT" \
    ${resolv[@]+"${resolv[@]}"} -v "$policy:/opt/kumomta/etc/policy:ro" -v "$data/spool:/var/spool/kumomta" "$IMAGE" \
    runuser -u kumod -- /opt/kumomta/sbin/tsa-daemon --policy /opt/kumomta/etc/policy/tsa_init.lua >/dev/null
  # a request that reaches the daemon before it has loaded its state panics it ("tsa_state missing"): kumod starts after
  local deadline=$((SECONDS + 60))
  until docker logs "$NAME-tsa" 2>&1 | grep -q 'initialization complete'; do
    ((SECONDS < deadline)) || { echo "tsa-daemon did not start" >&2; docker logs --tail 30 "$NAME-tsa" >&2; return 1; }
    sleep 0.2
  done
  docker run -d --name "$NAME" --network host --ulimit nofile=65536:65536 ${resolv[@]+"${resolv[@]}"} \
    -e BIND="$BIND" -e HTTP_PORT="$HTTP_PORT" -e TSA_PORT="$TSA_PORT" -e RETRY_INTERVAL="$retry" \
    -e TRUSTED_HOSTS="${TRUSTED_HOSTS:-127.0.0.1}" -e MIN_FREE_SPACE="${MIN_FREE_SPACE:-10%}" \
    -v "$policy:/opt/kumomta/etc/policy:ro" -v "$data/spool:/var/spool/kumomta" "$IMAGE" >/dev/null
  wait_port "$HTTP_PORT" 60
  printf '{"server":"kumomta","mode":"bulk","http":%d}\n' "$HTTP_PORT"
}

kcli() { docker exec "$NAME" kcli --endpoint "http://$(probe_host):$ADMIN_PORT" "$@"; }

# reference/kcli/suspend and faq/flush_queue: suspend every queue, then cancel the suspension and flush.
hold() { kcli suspend --everything --reason bench-hold --duration 1d >/dev/null; }
release() {
  local id
  for id in $(kcli suspend-list | grep -o '"id": *"[^"]*"' | cut -d'"' -f4); do
    kcli suspend-cancel --id "$id" >/dev/null
  done
  kcli rebind --everything --always-flush --reason bench-release >/dev/null
}

# halt: stop kumod and keep it and its spool; resume: start it again (a restart on the same spool)
case "${1:-}" in
  start) if [[ "${MODE:-relay}" == bulk ]]; then start_bulk "${2:?usage: run.sh start <datadir>}"; else start "${2:?usage: run.sh start <datadir>}"; fi ;;
  stop) stop_container; docker rm -f "$NAME-tsa" >/dev/null 2>&1 || true ;;
  halt) docker stop -t "${STOP_TIMEOUT:-120}" "$NAME" >/dev/null ;;
  resume) docker start "$NAME" >/dev/null && wait_port "${RESUME_PORT:-$HTTP_PORT}" 600 ;;
  hold) hold ;;
  release) release ;;
  pid) container_pid_of kumod ;;
  pids) container_pids ;;
  *) echo "usage: run.sh start <datadir> | stop | halt | resume | hold | release | pid | pids" >&2; exit 2 ;;
esac
