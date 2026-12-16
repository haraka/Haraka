#!/usr/bin/env bash
# Runs on the pair's server (pair.sh probe copies it there). Results in /data/probe/<kind>-<tree>-<server>-<row>/.
#   cpu|heap  --cpu-prof / --heap-prof in every server process, 3 s warm-up, 20 s load, graceful stop
#   mem       cgroup anon 5 s after the start (idle), then the peak under a 12 s load, and per-process RSS at both
#   snap      an idle worker's and the supervisor's heap snapshot, 8 s after the start
set -euo pipefail
kind=$1 c=$2 server=$3 row=$4 lg=$5 sv=$6 lgtree=$7
out=/data/probe/$kind-$c-$server-$row work=/data/probe-work/$kind-$c-$server-$row
image=node:24.22.1-bookworm-slim
docker run --rm -v /data:/w $image rm -rf "/w/${out#/data/}" "/w/${work#/data/}" >/dev/null
mkdir -p "$out" "$work/prof"
cd /data/$c
export USE_DIST=1 HARAKA_NODES=cpus TLS_CERT=/data/tls/cert.pem TLS_KEY=/data/tls/key.pem SINK_HOST=$lg SINK_PORT=2600
case $kind in
  cpu | heap) export HARAKA_NODE_OPTIONS="--$kind-prof --$kind-prof-dir=$work/prof" ;;
  snap) export HARAKA_NODE_OPTIONS=--heapsnapshot-signal=SIGUSR2 ;;
esac
name=haraka-bench-$server
bench/ec2/$server/run.sh start "$work" >/dev/null
if [ "$row" = starttls ]; then load="conns=50 msgs=1 size=2048 procs=4 starttls=1"; else load="conns=50 msgs=100 size=2048 procs=4"; fi
sink() {
  ssh -o BatchMode=yes "ubuntu@$lg" "docker rm -f haraka-bench-sink >/dev/null 2>&1; docker run -d --name haraka-bench-sink \
    --network host --user \$(id -u):\$(id -g) -v /data/$lgtree:/data/$lgtree -w /data/$lgtree $image node bench/ec2/sink.ts \
    --host 0.0.0.0 --port 2600 --control-port 2601 >/dev/null; until curl -fsS localhost:2601/ >/dev/null 2>&1; do sleep 0.5; done"
}
smtpgen() { ssh -o BatchMode=yes "ubuntu@$lg" "cd /data/$lgtree && node bench/smtpgen/cli.ts host=$sv port=2525 $load duration=$1"; }
pid=$(docker inspect -f '{{.State.Pid}}' $name)
cg=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/$pid/cgroup)
anon() { awk '$1 == "anon" { print int($2/1048576) }' "$cg/memory.stat"; }
rss() { ps -o rss= -p "$(docker top $name -o pid | tail -n +2 | paste -sd,)" | sort -n | awk '{ printf "%d ", $1/1024 }'; }
case $kind in
  cpu | heap)
    sink
    smtpgen 3 >/dev/null
    smtpgen 20 >"$out/load.json"
    sleep 3
    docker stop -t 60 $name >/dev/null
    cp "$work"/prof/* "$out/"
    ;;
  mem)
    sleep 5
    { echo "idle_anon_mb $(anon)"; echo "idle_rss_mb $(rss)"; } >"$out/mem.txt"
    sink
    smtpgen 12 >"$out/load.json" &
    lp=$! peak=0 prss=""
    while kill -0 $lp 2>/dev/null; do a=$(anon); if ((a > peak)); then peak=$a prss=$(rss); fi; sleep 0.5; done
    { echo "peak_anon_mb $peak"; echo "peak_rss_mb $prss"; } >>"$out/mem.txt"
    ;;
  snap)
    sleep 8
    docker top $name -eo pid,rss,args | tail -n +2 >"$out/ps.txt"
    sudo kill -USR2 "$(awk 'NR == 1 { print $1 }' "$out/ps.txt")" "$(awk 'NR == 3 { print $1 }' "$out/ps.txt")"
    sleep 15
    find "$work/haraka" -name '*.heapsnapshot' -exec cp {} "$out/" \;
    ;;
esac
docker logs --tail 50 $name >"$out/server.log" 2>&1 || true
docker rm -f $name >/dev/null
ssh -o BatchMode=yes "ubuntu@$lg" "docker rm -f haraka-bench-sink >/dev/null 2>&1 || true"
ls "$out"
