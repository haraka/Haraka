#!/usr/bin/env bash
# Competitor comparison on the bench/ec2 pair: Haraka v3 and v4 against Postfix, KumoMTA, Stalwart and Dovecot, one
# server at a time on this (server) box, load from the load generator box. Method and settings: COMPETITORS.md.
#
# usage: bench/ec2/compare.sh <loadgen-ip|local> <server-ip> <out-dir>
#   (from the tree root; `local` runs the load generator, sink and imaptest on this machine, for smoke tests)
# env: REPS (5), SERVERS, ROWS (all below), DURATION (10 s), WARMUP (2 s), CONNS (50), PROCS (4),
#   DRAIN_MESSAGES (20000), IMAPTEST_SECS (300), SINK_PORT (2600), SINK_CONTROL (2601), plus the run.sh variables
#   (common.sh). LABEL is appended to the server name in the samples, to tell settings apart (e.g. `-sp4`).
# Writes <out-dir>/compare/samples.jsonl (one JSON object per run) and summary.md (median and min–max).
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

LOADGEN=${1:?usage: compare.sh <loadgen-ip|local> <server-ip> <out-dir>}
SERVER_IP=${2:?server ip}
OUT="${3:?out dir}/compare"
REPS=${REPS:-5}
DURATION=${DURATION:-10}
WARMUP=${WARMUP:-2}
DRAIN_MESSAGES=${DRAIN_MESSAGES:-20000}
IMAPTEST_SECS=${IMAPTEST_SECS:-300}
CONNS=${CONNS:-50}
PROCS=${PROCS:-4}
SINK_PORT=${SINK_PORT:-2600}
SINK_CONTROL=${SINK_CONTROL:-2601}
SERVERS=(${SERVERS:-haraka-v3 haraka-v4 haraka-v4-nofsync postfix kumomta stalwart dovecot})
ROWS=(${ROWS:-relay-2k-c50 relay-2k-1msg-starttls-c50 outbound-drain mailbox-1 mailbox-8 imap-stress})
WORK="${WORK:-$(dirname "$OUT")/compare-work}"
IMAPTEST_IMAGE=dovecot/imaptest:latest@sha256:34e3a745a033e16faccf03e68309b97311cd2a42d0c377b5d983bd2b88dbf918
IMAPTEST_TESTS="$REPO/conformance/work/imaptest-src/src/tests"
USER0=user0@example.com
PASSWORD=bench-password-1234
STALL_S=${STALL_S:-120}

if [[ "$LOADGEN" == local ]]; then
  SINK_HOST=127.0.0.1 SINK_BIND=127.0.0.1
  on_loadgen() { bash -c "cd '$REPO' && $1"; }
else
  SINK_HOST=$LOADGEN SINK_BIND=0.0.0.0
  on_loadgen() { ssh -o BatchMode=yes "ubuntu@$LOADGEN" "cd '$REPO' && $1"; }
fi
export SINK_HOST SINK_PORT
SINK_URL="http://$SINK_HOST:$SINK_CONTROL"
SINK_NAME="$NAME_PREFIX-sink"

now_ms() { node -e 'console.log(Date.now())'; }

log() { printf '%s compare: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

# which rows a server takes part in
supports() {
  case "$1:$2" in
    haraka-v3:relay-* | haraka-v3:outbound-drain) ;;
    haraka-v4:*) ;;
    haraka-v4-nofsync:relay-* | haraka-v4-nofsync:outbound-drain | haraka-v4-nofsync:mailbox-*) ;;
    postfix:relay-* | postfix:outbound-drain | kumomta:relay-* | kumomta:outbound-drain) ;;
    stalwart:*) ;;
    dovecot:imap-*) ;;
    *) return 1 ;;
  esac
}

# --- JSON with node (no jq on the instances) ---

# json <expr over `o`> < file: prints the value
json() { node -e 'const o = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(JSON.stringify(eval(process.argv[1])))' "$1"; }

# --- the sink on the load generator ---

sink_start() {
  on_loadgen "docker rm -f $SINK_NAME >/dev/null 2>&1; docker run -d --name $SINK_NAME --network host \
    --user \$(id -u):\$(id -g) -v '$REPO:$REPO' -w '$REPO' $NODE_IMAGE node bench/ec2/sink.ts --host $SINK_BIND \
    --port $SINK_PORT --control-port $SINK_CONTROL >/dev/null"
  until curl -fsS "$SINK_URL/" >/dev/null 2>&1; do sleep 0.5; done
}
sink_stop() { on_loadgen "docker rm -f $SINK_NAME >/dev/null 2>&1 || true"; }
sink_reset() { curl -fsS -X POST "$SINK_URL/reset" >/dev/null; }
sink_stats() { curl -fsS "$SINK_URL/"; }

# wait_count <counter fn> <n>: until the counter reaches n, or it stops moving for STALL_S seconds; prints the count
wait_count() {
  local fn=$1 want=$2 n last=-1 since=$SECONDS
  while :; do
    n=$($fn)
    ((n >= want)) && break
    if ((n != last)); then last=$n since=$SECONDS; elif ((SECONDS - since > STALL_S)); then break; fi
    sleep 0.2
  done
  echo "$n"
}
sink_count() { sink_stats | json o.count; }

# --- server CPU and memory: the container's cgroup (all its processes, also those that exited) ---

CG=""
cg_bind() {
  local pid
  pid=$(docker inspect -f '{{.State.Pid}}' "$CONTAINER")
  CG=""
  if [[ -r "/proc/$pid/cgroup" ]]; then CG="/sys/fs/cgroup$(sed -n 's/^0:://p' "/proc/$pid/cgroup")"; fi
}
cg_read() {
  if [[ -n "$CG" ]]; then cat "$CG/$1"; else
    docker exec "$CONTAINER" sh -c 'while IFS= read -r l; do echo "$l"; done </sys/fs/cgroup/'"$1"
  fi
}
cpu_usec() { cg_read cpu.stat | awk '$1 == "usage_usec" { print $2 }'; }
anon_bytes() { cg_read memory.stat | awk '$1 == "anon" { print $2 }'; }

SAMPLER=""
mem_start() {
  echo 0 >"$RUN_DIR/anon-peak"
  (
    local peak=0 a
    while :; do
      a=$(anon_bytes 2>/dev/null || echo 0)
      ((a > peak)) && peak=$a && echo "$peak" >"$RUN_DIR/anon-peak"
      sleep 0.5
    done
  ) &
  SAMPLER=$!
}
mem_stop() {
  if [[ -n "$SAMPLER" ]]; then kill "$SAMPLER" 2>/dev/null || true; fi
  SAMPLER=""
  echo $(($(cat "$RUN_DIR/anon-peak") / 1048576))
}

# --- servers ---

server_start() {
  local server=$1 row=$2 env=()
  case "$server:$row" in
    stalwart:mailbox-* | stalwart:imap-*) env+=(MODE=mailbox) ;;
    haraka-v4:mailbox-* | haraka-v4-nofsync:mailbox-*) env+=(MODE=mailbox) ;;
    haraka-v4:imap-*) env+=(MODE=imap) ;;
    haraka-v4:outbound-drain | haraka-v4-nofsync:outbound-drain) env+=(PREFILL="$DRAIN_MESSAGES" PREFILL_SIZE=4096) ;;
  esac
  wipe "$server"
  env ${env[@]+"${env[@]}"} "$EC2_DIR/$server/run.sh" start "$WORK/$server" >"$RUN_DIR/start.json"
  CONTAINER="$NAME_PREFIX-$server"
  cg_bind
}
server_stop() { "$EC2_DIR/$1/run.sh" stop || true; }

# Containers write as other users; remove a server's data from inside one.
wipe() {
  mkdir -p "$WORK"
  docker run --rm -v "$WORK:/w" "$NODE_IMAGE" rm -rf "/w/$1" >/dev/null
}

# --- load (on the load generator) ---

# smtpgen <name> key=value...: the generator's JSON into $RUN_DIR/<name>.json
smtpgen() {
  local name=$1
  shift
  on_loadgen "node bench/smtpgen/cli.ts host=$SERVER_IP port=$SMTP_PORT $*" >"$RUN_DIR/$name.json"
}

# --- delivered counts in the mailbox rows ---

v4_stored() {
  node --input-type=module -e "const { storedMessages } = await import('$REPO/bench/mailbox/run.ts');
    console.log(storedMessages('$WORK/$V4_SERVER/haraka'))"
}

# Stalwart: one IMAP session per account for the whole run (logins hash the password); the INBOX total every 0.2 s.
COUNTER=""
stalwart_counter_start() {
  python3 -u -c '
import imaplib, re, sys, time
host, port, password, out = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]
sessions = []
for i in range(8):
    m = imaplib.IMAP4(host, port)
    m.login(f"user{i}@example.com", password)
    sessions.append(m)
while True:
    total = sum(int(re.search(rb"MESSAGES (\d+)", m.status("INBOX", "(MESSAGES)")[1][0]).group(1)) for m in sessions)
    with open(out + ".tmp", "w") as f:
        f.write(str(total))
    __import__("os").replace(out + ".tmp", out)
    time.sleep(0.2)
' "$(probe_host)" "$IMAP_PORT" "$PASSWORD" "$RUN_DIR/stalwart-count" &
  COUNTER=$!
  until [[ -s "$RUN_DIR/stalwart-count" ]]; do
    kill -0 "$COUNTER" 2>/dev/null || { echo "stalwart counter: IMAP login failed" >&2; return 1; }
    sleep 0.2
  done
}
stalwart_count() { cat "$RUN_DIR/stalwart-count"; }
stalwart_counter_stop() { kill "$COUNTER" 2>/dev/null || true; }

# --- rows: each prints its metrics as one JSON object ---

relay_row() { # <msgs per session> <starttls 0|1>
  local load="conns=$CONNS msgs=$1 size=2048 procs=$PROCS starttls=$2"
  sink_reset
  smtpgen warm "$load duration=$WARMUP"
  wait_count sink_count "$(json o.msgs <"$RUN_DIR/warm.json")" >/dev/null
  sink_reset
  local cpu0 accepted delivered cpu1 mem
  cpu0=$(cpu_usec)
  mem_start
  smtpgen load "$load duration=$DURATION"
  accepted=$(json o.msgs <"$RUN_DIR/load.json")
  delivered=$(wait_count sink_count "$accepted")
  cpu1=$(cpu_usec)
  mem=$(mem_stop)
  sink_stats >"$RUN_DIR/sink.json"
  node -e '
    const [load, sink] = process.argv.slice(1, 3).map((f) => JSON.parse(require("node:fs").readFileSync(f, "utf8")))
    const [cpuUs, mem] = process.argv.slice(3).map(Number)
    const secs = sink.last === null ? 0 : (sink.last - sink.reset) / 1000
    console.log(JSON.stringify({
      accepted_msgs_per_s: load.msgs_per_s, tx_p50_ms: load.tx_ms.p50, tx_p99_ms: load.tx_ms.p99, errors: load.errors,
      accepted: load.msgs, delivered: sink.count, undelivered: load.msgs - sink.count,
      delivered_msgs_per_s: secs > 0 ? sink.count / secs : 0,
      cpu_ms_per_msg: load.msgs ? cpuUs / 1000 / load.msgs : 0, peak_anon_mb: mem,
    }))' "$RUN_DIR/load.json" "$RUN_DIR/sink.json" "$((cpu1 - cpu0))" "$mem"
}

drain_row() { # <server>
  local cpu0 accepted delivered cpu1 mem
  if [[ "$1" == haraka-v4* ]]; then
    # the queue was filled before the start (server_start); the sink was reset before it
    accepted=$DRAIN_MESSAGES
    echo '{"msgs_per_s":null}' >"$RUN_DIR/inject.json"
    cpu0=$(cpu_usec)
    mem_start
  else
    "$EC2_DIR/$1/run.sh" hold
    smtpgen inject "conns=$CONNS msgs=100 size=4096 procs=$PROCS total=$DRAIN_MESSAGES duration=600"
    accepted=$(json o.msgs <"$RUN_DIR/inject.json")
    sink_reset
    cpu0=$(cpu_usec)
    mem_start
    "$EC2_DIR/$1/run.sh" release
  fi
  delivered=$(wait_count sink_count "$accepted")
  cpu1=$(cpu_usec)
  mem=$(mem_stop)
  sink_stats >"$RUN_DIR/sink.json"
  node -e '
    const [inject, sink] = process.argv.slice(1, 3).map((f) => JSON.parse(require("node:fs").readFileSync(f, "utf8")))
    const [accepted, cpuUs, mem] = process.argv.slice(3).map(Number)
    const secs = sink.last === null ? 0 : (sink.last - sink.first) / 1000
    console.log(JSON.stringify({
      queued: accepted, delivered: sink.count, undelivered: accepted - sink.count, drain_s: secs,
      drain_msgs_per_s: secs > 0 ? sink.count / secs : 0,
      ...(inject.msgs_per_s === null ? {} : { inject_msgs_per_s: inject.msgs_per_s }),
      cpu_ms_per_msg: sink.count ? cpuUs / 1000 / sink.count : 0, peak_anon_mb: mem,
    }))' "$RUN_DIR/inject.json" "$RUN_DIR/sink.json" "$accepted" "$((cpu1 - cpu0))" "$mem"
}

mailbox_row() { # <server> <accounts>
  local counter load="conns=$CONNS msgs=100 size=4096 procs=$PROCS rcpts=$2"
  if [[ "$1" == stalwart ]]; then
    stalwart_counter_start
    counter=stalwart_count
  else
    V4_SERVER=$1
    counter=v4_stored
  fi
  smtpgen warm "$load duration=$WARMUP"
  local base cpu0 t0 accepted stored t1 cpu1 mem
  base=$(wait_count "$counter" "$(json o.msgs <"$RUN_DIR/warm.json")")
  cpu0=$(cpu_usec)
  mem_start
  t0=$(now_ms)
  smtpgen load "$load duration=$DURATION"
  accepted=$(json o.msgs <"$RUN_DIR/load.json")
  stored=$(($(wait_count "$counter" $((base + accepted))) - base))
  t1=$(now_ms)
  cpu1=$(cpu_usec)
  mem=$(mem_stop)
  [[ "$1" == stalwart ]] && stalwart_counter_stop
  node -e '
    const load = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    const [stored, ms, cpuUs, mem] = process.argv.slice(2).map(Number)
    console.log(JSON.stringify({
      accepted_msgs_per_s: load.msgs_per_s, tx_p50_ms: load.tx_ms.p50, tx_p99_ms: load.tx_ms.p99, errors: load.errors,
      accepted: load.msgs, delivered: stored, undelivered: load.msgs - stored,
      delivered_msgs_per_s: stored / (ms / 1000), cpu_ms_per_msg: stored ? cpuUs / 1000 / stored : 0, peak_anon_mb: mem,
    }))' "$RUN_DIR/load.json" "$stored" "$((t1 - t0))" "$((cpu1 - cpu0))" "$mem"
}

imap_row() {
  local cpu0 cpu1 mem
  cpu0=$(cpu_usec)
  mem_start
  on_loadgen "docker run --rm --network host -v '$IMAPTEST_TESTS:/tests:ro' $IMAPTEST_IMAGE host=$SERVER_IP \
    port=$IMAP_PORT user=$USER0 pass=$PASSWORD mbox=/tests/default.mbox clients=10 secs=$IMAPTEST_SECS" \
    >"$RUN_DIR/imaptest.txt" 2>&1 || true
  cpu1=$(cpu_usec)
  mem=$(mem_stop)
  node --input-type=module -e "
    const { parseStress } = await import('$REPO/bench/suite.ts')
    const fs = await import('node:fs')
    const m = parseStress(fs.readFileSync('$RUN_DIR/imaptest.txt', 'utf8'), $IMAPTEST_SECS)
    if (!m.commands) throw new Error('imaptest: no Totals row')
    console.log(JSON.stringify({ ...m, cpu_ms_per_command: $((cpu1 - cpu0)) / 1000 / m.commands, peak_anon_mb: $mem }))"
}

run_row() { # <server> <row>
  case "$2" in
    relay-2k-c50) relay_row 100 0 ;;
    relay-2k-1msg-starttls-c50) relay_row 1 1 ;;
    outbound-drain) drain_row "$1" ;;
    mailbox-1) mailbox_row "$1" 1 ;;
    mailbox-8) mailbox_row "$1" 8 ;;
    imap-stress) imap_row ;;
  esac
}

# One run on a fresh server, in a child process so that `set -e` ends it at the first failure; prints the metrics.
run_child() { # <server> <row>
  trap 'mem_stop >/dev/null 2>&1; stalwart_counter_stop' EXIT
  [[ "$2" == outbound-drain ]] && sink_reset
  server_start "$1" "$2"
  run_row "$1" "$2"
}

# appends one sample, also when the run fails
measure() { # <rep> <server> <row>
  local rep=$1 server=$2 row=$3 metrics err=""
  export RUN_DIR="$OUT/raw/$rep-$server${LABEL:-}-$row"
  mkdir -p "$RUN_DIR"
  log "rep $rep: $server $row"
  if ! metrics=$("$0" "$LOADGEN" "$SERVER_IP" "$(dirname "$OUT")" __run "$server" "$row" 2>"$RUN_DIR/stderr.txt"); then
    err=$(tail -3 "$RUN_DIR/stderr.txt" | tr '\n' ' ')
    metrics='{}'
  fi
  docker logs --tail 200 "$NAME_PREFIX-$server" >"$RUN_DIR/server.log" 2>&1 || true
  server_stop "$server"
  node -e 'const [server, row, rep, metrics, error] = process.argv.slice(1)
    console.log(JSON.stringify({ server, row, rep: Number(rep), metrics: JSON.parse(metrics), ...(error ? { error } : {}) }))' \
    "$server${LABEL:-}" "$row" "$rep" "$metrics" "$err" >>"$OUT/samples.jsonl"
}

summary() {
  node --input-type=module -e "
    const fs = await import('node:fs')
    const { summarise, formatSummary, machineInfo } = await import('$REPO/bench/suite.ts')
    const samples = fs.readFileSync('$OUT/samples.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      .map((s) => ({ area: 'compare', scenario: s.row, target: s.server, rep: s.rep, metrics: s.metrics, error: s.error }))
    const text = formatSummary(summarise(samples), samples, [machineInfo()])
    const notes = [
      '',
      '- haraka-v4-nofsync: queue.ini and store.ini fsync = false (docs/guide Durability), like for like with v3 and Stalwart, which do not sync.',
      '- haraka-v3: its queue cannot fsync; every other server syncs accepted mail before 250 except Stalwart (see COMPETITORS.md).',
      '- haraka-v4 mailbox and IMAP rows: HARAKA_NODES workers (default cpus) and STORE_PROCESSES store processes; see the run log.',
      '',
    ]
    fs.writeFileSync('$OUT/summary.md', text.replace('# Bench suite', '# Competitor comparison') + notes.join('\\n'))"
}

ALL_SERVERS=(haraka-v3 haraka-v4 haraka-v4-nofsync postfix kumomta stalwart dovecot)

# Every server container goes, so none holds a port the next one needs.
stop_all() {
  local server
  for server in "${ALL_SERVERS[@]}"; do server_stop "$server" >/dev/null 2>&1; done
}

cleanup() {
  stop_all
  sink_stop
}

# The STARTTLS certificate every server presents: self-signed, X.509 v3 (KumoMTA's rustls refuses v1), made once.
make_cert() {
  [[ -f "$TLS_CERT" && -f "$TLS_KEY" ]] && return
  mkdir -p "$(dirname "$TLS_CERT")" "$(dirname "$TLS_KEY")"
  openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=bench.test \
    -addext 'subjectAltName=DNS:bench.test' -keyout "$TLS_KEY" -out "$TLS_CERT" 2>/dev/null
}

main() {
  mkdir -p "$OUT"
  make_cert
  stop_all
  trap cleanup EXIT
  on_loadgen "node --input-type=module -e \"await (await import('./conformance/imaptest/run.ts')).fetchTests('conformance/work/imaptest-src')\" && docker pull -q $IMAPTEST_IMAGE >/dev/null"
  sink_start
  local rep i n=${#SERVERS[@]} server row
  for ((rep = 0; rep < REPS; rep++)); do
    for ((i = 0; i < n; i++)); do
      server=${SERVERS[(i + rep) % n]}
      for row in "${ROWS[@]}"; do
        supports "$server" "$row" && measure "$rep" "$server" "$row"
      done
    done
    summary
  done
  log "results in $OUT"
}

if [[ "${4:-}" == __run ]]; then run_child "$5" "$6"; else main; fi
