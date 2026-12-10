#!/usr/bin/env bash
# Bulk outbound comparison (docs/BENCHMARKS-BULK.md): Haraka v4 against KumoMTA. Campaigns go in over each server's
# HTTP injection API and out by MX to the simulated ISP (bench/bulk/isp.ts) on the load generator. Scenarios, limits
# and both servers' shaping: bench/bulk/profile.ts.
#
# usage: bench/ec2/bulk.sh <loadgen-ip|local> <server-ip> <out-dir>
# env: REPS (3), SERVERS (haraka-v4 kumomta; haraka-v4-pg: the Postgres queue), ROWS (campaign-shaped campaign-open reaction-throttle reaction-suspend
#   deferred), RECIPIENTS (overrides each campaign's size: dry runs), DEFERRED_RECIPIENTS (1000000), RESTARTS (3),
#   SITE_IPS (the ISP's site addresses on the load generator, one per site; local: 127.0.0.2-4), BATCH (1000),
#   INJECT_CONCURRENCY (8), ISP_CONTROL (2601), RECOVER_S (300: how long a reaction run waits for the rate to come
#   back after the ISP stops throttling), WARMUP (2000 recipients sent and delivered before each measured run),
#   plus common.sh's. The deferred row runs in the first repetition only,
#   with RESTARTS graceful restarts and RESTARTS kill -9s of the server on its full queue.
# Writes <out-dir>/bulk/samples.jsonl (one JSON object per run) and summary.md.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

LOADGEN=${1:?usage: bulk.sh <loadgen-ip|local> <server-ip> <out-dir>}
SERVER_IP=${2:?server ip}
OUT="${3:?out dir}/bulk"
REPS=${REPS:-3}
SERVERS=(${SERVERS:-haraka-v4 kumomta})
ROWS=(${ROWS:-campaign-shaped campaign-open reaction-throttle reaction-suspend deferred})
DEFERRED_RECIPIENTS=${DEFERRED_RECIPIENTS:-1000000}
RESTARTS=${RESTARTS:-3}
BATCH=${BATCH:-1000}
INJECT_CONCURRENCY=${INJECT_CONCURRENCY:-8}
ISP_CONTROL=${ISP_CONTROL:-2601}
ISP_EVENTS=${ISP_EVENTS:-2602}
STALL_S=${STALL_S:-120}
WARMUP=${WARMUP:-2000}
EVENTS=${EVENTS:-}
RECOVER_S=${RECOVER_S:-300}
WORK="${WORK:-$(dirname "$OUT")/bulk-work}"
TOKEN=bench-token
ISP_NAME="$NAME_PREFIX-isp"

if [[ "$LOADGEN" == local ]]; then
  on_loadgen() { bash -c "cd '$REPO' && $1"; }
  DNS_HOST=127.0.0.1 ISP_HOST=127.0.0.1
  SITE_IPS=${SITE_IPS:-127.0.0.2 127.0.0.3 127.0.0.4}
  # the injector's connections reach the containers through Docker's port forwarding
  TRUSTED_HOSTS=0.0.0.0/0
else
  on_loadgen() { ssh -o BatchMode=yes "ubuntu@$LOADGEN" "cd '$REPO' && $1"; }
  DNS_HOST=$LOADGEN ISP_HOST=$LOADGEN
  : "${SITE_IPS:?SITE_IPS: one address per ISP site on the load generator}"
  TRUSTED_HOSTS="127.0.0.1,$LOADGEN/32"
fi
export TRUSTED_HOSTS RESOLV_CONF="$WORK/resolv.conf"
ISP_URL="http://$ISP_HOST:$ISP_CONTROL"
# the webhook's certificate names bench.test, which the ISP's DNS server answers with its own address
export EVENTS_URL="https://bench.test:$ISP_EVENTS/events" EVENTS_ALLOW="$ISP_HOST/32"

now_ms() { node -e 'console.log(Date.now())'; }
log() { printf '%s bulk: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
json() { node -e 'const o = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(JSON.stringify(eval(process.argv[1])))' "$1"; }
profile() { (cd "$REPO" && node bench/bulk/profile.ts json "$1" ${RECIPIENTS:+--recipients "$RECIPIENTS"}); }

# --- the ISP on the load generator ---

# The bench certificate (as compare.sh makes it), on both machines: the ISP's webhook presents it, v4 trusts it.
make_cert() {
  if [[ ! -f "$TLS_CERT" || ! -f "$TLS_KEY" ]]; then
    mkdir -p "$(dirname "$TLS_CERT")" "$(dirname "$TLS_KEY")"
    openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=bench.test \
      -addext 'subjectAltName=DNS:bench.test' -keyout "$TLS_KEY" -out "$TLS_CERT" 2>/dev/null
  fi
  if [[ "$LOADGEN" != local ]]; then
    on_loadgen "mkdir -p '$(dirname "$TLS_CERT")'"
    scp -q -o BatchMode=yes "$TLS_CERT" "$TLS_KEY" "ubuntu@$LOADGEN:$(dirname "$TLS_CERT")/"
  fi
}

isp_start() {
  local names pairs="" i=0 ip
  names=($(cd "$REPO" && node --input-type=module -e "console.log((await import('./bench/bulk/profile.ts')).SITES.map((s) => s.name).join(' '))"))
  for ip in $SITE_IPS; do pairs+="${pairs:+,}${names[i]}=$ip" i=$((i + 1)); done
  # root: the MX listeners take port 25 and the DNS server port 53, as on the Internet
  on_loadgen "docker rm -f $ISP_NAME >/dev/null 2>&1; docker run -d --name $ISP_NAME --network host \
    -v '$REPO:$REPO' -w '$REPO' $NODE_IMAGE node bench/bulk/isp.ts --sites $pairs --dns-host $DNS_HOST \
    --control-port $ISP_CONTROL --events-port $ISP_EVENTS --tls-cert '$TLS_CERT' --tls-key '$TLS_KEY' \
    --host-record bench.test=$ISP_HOST >/dev/null"
  until curl -fsS "$ISP_URL/" >/dev/null 2>&1; do sleep 0.5; done
  mkdir -p "$WORK"
  printf 'nameserver %s\noptions timeout:1 attempts:3\n' "$DNS_HOST" >"$RESOLV_CONF"
}
isp_stop() { on_loadgen "docker rm -f $ISP_NAME >/dev/null 2>&1 || true"; }
isp_post() { curl -fsS -X POST --data-binary "${2:-}" "$ISP_URL/$1" >/dev/null; }
isp_stats() { curl -fsS "$ISP_URL/"; }
isp_count() { isp_stats | json o.count; }
isp_deferred() { isp_stats | json 'Object.values(o.sites).reduce((n, s) => n + s.deferred, 0)'; }
# Events v4 exported (EVENTS): the webhook's lines, or the NDJSON file's.
events_count() {
  if [[ "$EVENTS" == webhook ]]; then isp_stats | json o.events.lines; else
    # no file before the sink's first batch: under pipefail a failed cat would end the run
    { cat "$WORK/$SERVER/haraka/data/events.ndjson"* 2>/dev/null || true; } | wc -l | tr -d ' '
  fi
}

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

# --- the server's CPU and memory: every container of it (KumoMTA: kumod and the tsa-daemon) ---

containers() {
  case "$1" in
    kumomta) echo "$NAME_PREFIX-kumomta $NAME_PREFIX-kumomta-tsa" ;;
    haraka-v4-pg) echo "$NAME_PREFIX-haraka-v4-pg $NAME_PREFIX-haraka-v4-pg-db" ;;
    *) echo "$NAME_PREFIX-$1" ;;
  esac
}
CGS=() CONTAINERS=()
cg_bind() {
  local c pid
  CGS=() CONTAINERS=($(containers "$1"))
  for c in "${CONTAINERS[@]}"; do
    pid=$(docker inspect -f '{{.State.Pid}}' "$c")
    if [[ -r "/proc/$pid/cgroup" ]]; then CGS+=("/sys/fs/cgroup$(sed -n 's/^0:://p' "/proc/$pid/cgroup")"); fi
  done
}
cg_sum() { # <file> <key>
  local c total=0 v
  if ((${#CGS[@]})); then
    for c in "${CGS[@]}"; do v=$(awk -v k="$2" '$1 == k { print $2 }' "$c/$1"); total=$((total + v)); done
  else
    for c in "${CONTAINERS[@]}"; do
      v=$(docker exec "$c" cat "/sys/fs/cgroup/$1" | awk -v k="$2" '$1 == k { print $2 }')
      total=$((total + v))
    done
  fi
  echo "$total"
}
cpu_usec() { cg_sum cpu.stat usage_usec; }
anon_bytes() { cg_sum memory.stat anon; }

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

# Every server's data goes before the next start: a full disk makes KumoMTA refuse mail (min_free_space).
wipe() {
  mkdir -p "$WORK"
  docker run --rm -v "$WORK:/w" "$NODE_IMAGE" sh -c 'rm -rf /w/*/' >/dev/null
}
server_start() { # <server> <scenario>
  wipe
  MODE=bulk SCENARIO=$2 "$EC2_DIR/$1/run.sh" start "$WORK/$1" >"$RUN_DIR/start.json"
  cg_bind "$1"
}
server_stop() { "$EC2_DIR/$1/run.sh" stop || true; }

# inject <server> <name> <inject.ts args...>: the injector's JSON into $RUN_DIR/<name>.json
inject() {
  local server=$1 name=$2 api="v4 --token $TOKEN" path=/api/v1/inject
  shift 2
  # KumoMTA trusts the injector's address (TRUSTED_HOSTS); a bearer token it would check and refuse
  if [[ "$server" == kumomta ]]; then api=kumomta path=/api/inject/v1; fi
  on_loadgen "node bench/bulk/inject.ts --server $api --url http://$SERVER_IP:$HTTP_PORT$path \
    --batch $BATCH --concurrency $INJECT_CONCURRENCY $*" >"$RUN_DIR/$name.json"
}

# Items the server holds: v4 counts the SQLite queue's rows, KumoMTA reports its scheduled messages.
queued() {
  if [[ "$1" == kumomta ]]; then
    curl -fsS "http://$(probe_host):$HTTP_PORT/metrics" | awk '$1 == "scheduled_count_total" { print $2; f = 1 } END { if (!f) print 0 }'
  elif [[ "$1" == haraka-v4-pg ]]; then
    docker exec "$NAME_PREFIX-haraka-v4-pg-db" psql -U postgres -p $((HTTP_PORT + 2)) -tAc \
      'SELECT count(*) FROM haraka_queue.items' 2>/dev/null || echo 0
  else
    sqlite3 "file:$WORK/$1/haraka/data/queue/queue.sqlite?mode=ro" 'SELECT count(*) FROM items' 2>/dev/null || echo 0
  fi
}

# --- rows: each prints its metrics as one JSON object ---

isp_for() { # <scenario>: the ISP's limits for the scenario, counters zeroed
  isp_post limits "$(profile "$1" | json o.isp)"
  isp_post reset
}

# WARMUP recipients through the whole path first, so the measured run finds the server's code loaded and warm.
warm_up() { # <server>
  ((WARMUP > 0)) || return 0
  isp_for campaign-open
  inject "$1" warmup --scenario campaign-open --from 500000000 --count "$WARMUP"
  wait_count isp_count "$WARMUP" >/dev/null
}

campaign_row() { # <server> <scenario>
  local server=$1 row=$2 cpu0 cpu1 mem total events0=0
  if [[ -n "$EVENTS" ]]; then wait_count events_count $((2 * WARMUP)) >/dev/null; fi
  isp_for "$row"
  # the ISP's reset zeroed the webhook's count; the file keeps the warm-up's events
  if [[ -n "$EVENTS" ]]; then events0=$(events_count); fi
  cpu0=$(cpu_usec)
  mem_start
  inject "$server" inject --scenario "$row" ${RECIPIENTS:+--recipients "$RECIPIENTS"}
  total=$(json o.queued <"$RUN_DIR/inject.json")
  wait_count isp_count "$total" >/dev/null
  # export CPU counts in full: until the queued and the delivered event of every recipient are out
  if [[ -n "$EVENTS" ]]; then wait_count events_count $((events0 + 2 * total)) >/dev/null; fi
  cpu1=$(cpu_usec)
  mem=$(mem_stop)
  isp_stats >"$RUN_DIR/isp.json"
  (cd "$REPO" && node bench/bulk/analyse.ts campaign "$RUN_DIR/isp.json" "$row" "$RUN_DIR/inject.json") \
    >"$RUN_DIR/campaign.json"
  node -e '
    const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    const [cpuUs, mem] = process.argv.slice(2).map(Number)
    console.log(JSON.stringify({ ...m, cpu_ms_per_msg: m.delivered ? cpuUs / 1000 / m.delivered : 0, peak_anon_mb: mem }))' \
    "$RUN_DIR/campaign.json" "$((cpu1 - cpu0))" "$mem"
}

reaction_row() { # <server> <scenario>
  local server=$1 row=$2 p event site rate at for injector
  p=$(profile "$row")
  site=$(json 'o.sites[0]' <<<"$p" | tr -d '"') rate=$(json o.isp.rate <<<"$p")
  at=$(json o.event.at <<<"$p") for=$(json o.event.for <<<"$p") event=$(json o.event.rate <<<"$p")
  isp_for "$row"
  inject "$server" inject --scenario "$row" ${RECIPIENTS:+--recipients "$RECIPIENTS"} &
  injector=$!
  until [[ "$(isp_stats | json o.first)" != null ]]; do sleep 0.2; done
  sleep "$at"
  isp_post limits "{\"site\":\"$site\",\"rate\":$event}"
  sleep "$for"
  isp_post limits "{\"site\":\"$site\",\"rate\":$rate}"
  # until the rate is back, or RECOVER_S
  local until=$((SECONDS + RECOVER_S))
  while ((SECONDS < until)); do
    sleep 5
    isp_stats >"$RUN_DIR/isp.json"
    (cd "$REPO" && node bench/bulk/analyse.ts reaction "$RUN_DIR/isp.json" "$row") >"$RUN_DIR/reaction.json"
    [[ "$(json o.recovery_s <"$RUN_DIR/reaction.json")" != null ]] && break
  done
  wait "$injector"
  cat "$RUN_DIR/reaction.json"
}

# One sample line, for the rows that make several (deferred).
sample() { # <row> <rep> <metrics json>
  node -e 'const [server, row, rep, metrics] = process.argv.slice(1)
    console.log(JSON.stringify({ server, row, rep: Number(rep), metrics: JSON.parse(metrics) }))' \
    "$SERVER${LABEL:-}" "$1" "$2" "$3" >>"$OUT/samples.jsonl"
}

ms_since() { echo $(($(now_ms) - $1)); }

deferred_row() { # <server>: fill, then restart and kill -9 on the full queue; writes its own samples
  local server=$1 n=$DEFERRED_RECIPIENTS t0 cpu0 cpu1 fill_ms fill_mem steady disk wal got i kind t1 stop_ms ready_ms c0 d0 \
    probe_ms queue_ms mem left probe=0
  # the ISP defers every attempt at the campaign's sites for the whole row; yahoo takes the probes after each restart
  isp_post limits '{"deferAll":true}'
  isp_post reset
  t0=$(now_ms)
  cpu0=$(cpu_usec)
  mem_start
  inject "$server" inject --scenario deferred --recipients "$n"
  wait_count isp_deferred "$n" >/dev/null
  fill_ms=$(ms_since "$t0")
  cpu1=$(cpu_usec)
  fill_mem=$(mem_stop)
  sleep 30
  mem_start
  sleep 30
  steady=$(mem_stop)
  got=$(queued "$server")
  # files the running server replaces while du walks the tree make it complain; its total still counts
  disk=$(docker run --rm -v "$WORK:/w" "$NODE_IMAGE" sh -c "du -sm /w/$server 2>/dev/null; true" | cut -f1)
  # the SQLite queue's write-ahead log (0 for the other servers)
  wal=0
  if [[ -f "$WORK/$server/haraka/data/queue/queue.sqlite-wal" ]]; then
    wal=$(($(wc -c <"$WORK/$server/haraka/data/queue/queue.sqlite-wal") / 1048576))
  fi
  sample deferred-fill 0 "$(node -e 'const [inj, n, ms, cpu, fill, steady, disk, wal, got] = process.argv.slice(1)
    const i = JSON.parse(inj)
    console.log(JSON.stringify({ injected: i.queued, inject_msgs_per_s: i.per_s, fill_s: ms / 1000,
      cpu_ms_per_msg: cpu / 1000 / n, fill_peak_anon_mb: +fill, steady_anon_mb: +steady, disk_mb: +disk, wal_mb: +wal,
      queued: +got }))' \
    "$(cat "$RUN_DIR/inject.json")" "$n" "$fill_ms" "$((cpu1 - cpu0))" "$fill_mem" "$steady" "$disk" "$wal" "$got")"
  isp_post limits '{"site":"yahoo","deferAll":false}'
  for ((i = 0; i < RESTARTS; i++)); do
    for kind in restart crash; do
      log "$server deferred: $kind $i"
      t0=$(now_ms)
      if [[ "$kind" == restart ]]; then "$EC2_DIR/$server/run.sh" halt; else docker kill -s KILL "$NAME_PREFIX-$server" >/dev/null; fi
      stop_ms=$(ms_since "$t0")
      sleep 2
      c0=$(isp_count) d0=$(isp_deferred)
      t1=$(now_ms)
      "$EC2_DIR/$server/run.sh" resume
      ready_ms=$(ms_since "$t1")
      cg_bind "$server"
      # recipient 900000002 + 3k of campaign-open is at yahoo
      probe=$((probe + 1))
      inject "$server" probe --scenario campaign-open --from $((900000002 + probe * 3)) --count 1
      wait_count isp_count $((c0 + 1)) >/dev/null
      probe_ms=$(ms_since "$t1")
      left=1800
      until (($(queued "$server" | cut -d. -f1) >= got)) || ((left-- <= 0)); do sleep 1; done
      queue_ms=$(ms_since "$t1")
      mem_start
      sleep 20
      mem=$(mem_stop)
      sample "deferred-$kind" "$i" "$(node -e 'const [kind, stop, ready, probe, queue, mem, queued, again] = process.argv.slice(1).map(Number)
        console.log(JSON.stringify({ ...(kind ? {} : { stop_s: stop / 1000 }), ready_s: ready / 1000,
          probe_s: probe / 1000, queue_s: queue / 1000, anon_mb: mem, queued, reattempted: again }))' \
        "$([[ $kind == restart ]] && echo 0 || echo 1)" "$stop_ms" "$ready_ms" "$probe_ms" "$queue_ms" "$mem" \
        "$(queued "$server")" "$(($(isp_deferred) - d0))")"
    done
  done
  echo '{}'
}

run_row() { # <server> <row>
  case "$2" in
    campaign-*) campaign_row "$1" "$2" ;;
    reaction-*) reaction_row "$1" "$2" ;;
    deferred) deferred_row "$1" ;;
  esac
}

# One run on a fresh server, in a child process so that `set -e` ends it at the first failure; prints the metrics.
run_child() { # <server> <row>
  trap 'mem_stop >/dev/null 2>&1' EXIT
  SERVER=$1
  server_start "$1" "$2"
  warm_up "$1"
  run_row "$1" "$2"
}

measure() { # <rep> <server> <row>
  local rep=$1 server=$2 row=$3 metrics err=""
  export RUN_DIR="$OUT/raw/$rep-$server${LABEL:-}-$row"
  mkdir -p "$RUN_DIR"
  log "rep $rep: $server $row"
  if ! metrics=$("$0" "$LOADGEN" "$SERVER_IP" "$(dirname "$OUT")" __run "$server" "$row" 2>"$RUN_DIR/stderr.txt"); then
    err=$(tail -3 "$RUN_DIR/stderr.txt" | tr '\n' ' ')
    metrics='{}'
  fi
  # a recipient lost or delivered twice fails the run, whatever its speed
  if [[ -z "$err" && "$row" != deferred ]]; then
    err=$(json '(o.problems ?? []).join("; ")' <<<"$metrics" | tr -d '"')
    [[ -n "$err" ]] && err="not exactly once: $err" && log "FAILED $server $row: $err"
  fi
  for c in $(containers "$server"); do docker logs --tail 200 "$c" >"$RUN_DIR/$c.log" 2>&1 || true; done
  server_stop "$server"
  # the deferred row writes its own samples; its line here records only an error
  [[ "$row" == deferred && -z "$err" ]] && return
  node -e 'const [server, row, rep, metrics, error] = process.argv.slice(1)
    console.log(JSON.stringify({ server, row, rep: Number(rep), metrics: JSON.parse(metrics), ...(error ? { error } : {}) }))' \
    "$server${LABEL:-}" "$row" "$rep" "$metrics" "$err" >>"$OUT/samples.jsonl"
}

summary() { (cd "$REPO" && node bench/bulk/analyse.ts summary "$OUT/samples.jsonl" "$OUT/summary.md"); }

cleanup() {
  local s
  for s in "${SERVERS[@]}"; do server_stop "$s" >/dev/null 2>&1; done
  isp_stop
}

main() {
  mkdir -p "$OUT" "$WORK"
  trap cleanup EXIT
  make_cert
  isp_start
  local rep i n=${#SERVERS[@]} server row
  for ((rep = 0; rep < REPS; rep++)); do
    for ((i = 0; i < n; i++)); do
      server=${SERVERS[(i + rep) % n]}
      for row in "${ROWS[@]}"; do
        [[ "$row" == deferred && $rep -gt 0 ]] && continue
        measure "$rep" "$server" "$row"
      done
    done
    summary
  done
  log "results in $OUT"
  local failed
  failed=$(grep -c '"error"' "$OUT/samples.jsonl" || true)
  if ((failed > 0)); then
    log "FAILED: $failed runs have an error (samples.jsonl)"
    return 1
  fi
}

if [[ "${4:-}" == __run ]]; then SERVER=$5 run_child "$5" "$6"; else main; fi
