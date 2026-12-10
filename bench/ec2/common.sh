# Shared by the competitor run.sh scripts; see COMPETITORS.md for the contract.
# Env: BIND (listen address, default 0.0.0.0), PORT_BASE (local tests: ports become PORT_BASE+25/+24/+43/+80/+81),
# NAME_PREFIX (container name prefix, default haraka-bench), TLS_CERT / TLS_KEY (PEM files).

set -euo pipefail

EC2_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIND="${BIND:-0.0.0.0}"
NAME_PREFIX="${NAME_PREFIX:-haraka-bench}"
TLS_CERT="${TLS_CERT:-$EC2_DIR/tls/cert.pem}"
TLS_KEY="${TLS_KEY:-$EC2_DIR/tls/key.pem}"

if [[ -n "${PORT_BASE:-}" ]]; then
  SMTP_PORT=$((PORT_BASE + 25)) LMTP_PORT=$((PORT_BASE + 24)) IMAP_PORT=$((PORT_BASE + 43))
  HTTP_PORT=$((PORT_BASE + 80)) ADMIN_PORT=$((PORT_BASE + 81))
else
  SMTP_PORT=2525 LMTP_PORT=2424 IMAP_PORT=1143 HTTP_PORT=8080 ADMIN_PORT=8081
fi

# Address the host uses to reach a listener bound to $BIND.
probe_host() { [[ "$BIND" == "0.0.0.0" ]] && echo 127.0.0.1 || echo "$BIND"; }

wait_port() {
  local port=$1 deadline=$((SECONDS + ${2:-60})) host
  host=$(probe_host)
  until (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; do
    ((SECONDS < deadline)) || { echo "port $port did not open" >&2; docker logs --tail 30 "$NAME" >&2 || true; return 1; }
    sleep 0.2
  done
}

require_sink() {
  : "${SINK_HOST:?SINK_HOST (an IP address) is required}" "${SINK_PORT:?SINK_PORT is required}"
}

# Copies the certificate into the data directory, readable by the container's unprivileged user.
stage_tls() {
  mkdir -p "$1/tls"
  install -m 0644 "$TLS_CERT" "$1/tls/cert.pem"
  install -m 0644 "$TLS_KEY" "$1/tls/key.pem"
}

# Host PID of the container process whose command name is $1.
container_pid_of() { docker top "$NAME" -eo pid,comm | awk -v c="$1" '$2 == c { print $1; exit }'; }

# Every host PID in the container, for summing CPU/RSS over multi-process servers.
container_pids() { docker top "$NAME" -o pid | tail -n +2; }

stop_container() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }

# Haraka v3 and v4 run from this tree in a Node container, so they are measured like the other servers (one cgroup per
# server, the same --network host and limits). The tree has no native modules, so the host's node_modules work there.
REPO="$(cd "$EC2_DIR/../.." && pwd)"
NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

# run_node <workdir> <env...> -- <node args...>
run_node() {
  local work=$1 env=() vols=(-v "$REPO:$REPO" -v "$DATA:$DATA")
  # RESOLV_CONF: the bulk comparison's DNS server, which serves the simulated ISP's MX records
  if [[ -n "${RESOLV_CONF:-}" ]]; then vols+=(-v "$RESOLV_CONF:/etc/resolv.conf:ro"); fi
  if [[ -n "${DIST_DIR:-}" && -d "$DIST_DIR" && "$DIST_DIR" != "$REPO"/* && "$DIST_DIR" != "$DATA"/* ]]; then
    vols+=(-v "$DIST_DIR:$DIST_DIR")
  fi
  shift
  while [[ "$1" != -- ]]; do env+=(-e "$1"); shift; done
  shift
  docker run -d --name "$NAME" --network host --ulimit nofile=65536:65536 --user "$(id -u):$(id -g)" -e HOME=/tmp \
    ${env[@]+"${env[@]}"} "${vols[@]}" -w "$work" "$NODE_IMAGE" node "$@" >/dev/null
}

# Bench certificate as config/tls_key.pem and tls_cert.pem, the names Haraka v3 and v4 read by default.
haraka_tls() {
  install -m 0644 "$TLS_KEY" "$1/tls_key.pem"
  install -m 0644 "$TLS_CERT" "$1/tls_cert.pem"
}

# A v3 plain plugin, loaded by v3 and by v4's legacy stage: every session may relay (v3's relay ACL 0.0.0.0/0).
haraka_relay_plugin() {
  mkdir -p "$1"
  cat >"$1/bench_relay.js" <<'EOF'
exports.hook_connect = function (next, connection) {
  connection.relaying = true
  next()
}
EOF
}
