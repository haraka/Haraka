#!/usr/bin/env bash
# A/B runs on one long-lived EC2 pair (server and load generator), for bisecting a regression commit by commit.
# Every resource is tagged Project=haraka-v4-bench and Run=<id>; the instances terminate themselves after
# BENCH_MAX_MINUTES (420). State (ids, addresses, ssh key) lives in <state-dir>; results are fetched into it.
#
#   pair.sh up <state-dir>                        launch and wait until both instances are ready
#   pair.sh prep <state-dir> <name=commit>...     a /tmp/pair-<name> worktree per commit, copied to the server,
#                                                 npm ci, dist staged once; the tree named $LOADGEN_TREE (A) also
#                                                 goes to the load generator, which runs the load for every tree
#   pair.sh step <state-dir> <label> <reps> '<rows>' '<servers>' <name>...
#                                                 compare.sh rows, interleaved: each rep runs every tree, rotated
#   pair.sh probe <state-dir> <cpu|heap|mem|snap> <name> [server] [starttls|relay]
#                                                 one server start with --cpu-prof / --heap-prof in every process,
#                                                 idle and peak memory, or an idle worker's heap snapshot
#   pair.sh down <state-dir>                      terminate and delete everything, remove the worktrees
set -euo pipefail
: "${AWS_PROFILE:?set AWS_PROFILE}" "${AWS_REGION:?set AWS_REGION}"
export AWS_PROFILE AWS_REGION AWS_PAGER=""
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
cmd=${1:?usage: pair.sh up|prep|step|probe|down <state-dir> ...} st=${2:?state dir}
shift 2
mkdir -p "$st"
st=$(cd "$st" && pwd)
PROJECT=haraka-v4-bench
TYPE=${BENCH_INSTANCE_TYPE:-c7i.4xlarge}
LOADGEN_TREE=${LOADGEN_TREE:-A}
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
SSHO=(-i "$st/key" -o UserKnownHostsFile="$st/known_hosts" -o StrictHostKeyChecking=accept-new
  -o ServerAliveInterval=30 -o BatchMode=yes)
on() { local h=$1; shift; ssh "${SSHO[@]}" "ubuntu@$h" "$@" </dev/null; }
sync_tree() { # <host> <worktree> <name>
  rsync -az -e "ssh ${SSHO[*]}" --delete --exclude node_modules --exclude .work --exclude bench/results \
    --exclude bench/v3/work --exclude .git --exclude dist --exclude coverage "$2/" "ubuntu@$1:/data/$3/"
}
live_ids() {
  aws ec2 describe-instances --filters "Name=tag:$1,Values=$2" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].InstanceId' --output text
}

up() {
  local RUN ami vpc az subnet myip SG
  RUN=hv4b-$(date -u +%Y%m%dT%H%M%SZ)
  echo "RUN=$RUN" >"$st/env"
  tags() { echo "ResourceType=$1,Tags=[{Key=Project,Value=$PROJECT},{Key=Run,Value=$RUN},{Key=Name,Value=$RUN-$2}]"; }
  ami=$(aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
    --query Parameter.Value --output text)
  vpc=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
  az=${BENCH_AZ:-$(aws ec2 describe-instance-type-offerings --location-type availability-zone \
    --filters "Name=instance-type,Values=$TYPE" --query 'sort(InstanceTypeOfferings[].Location)[0]' --output text)}
  subnet=$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" "Name=availability-zone,Values=$az" \
    "Name=default-for-az,Values=true" --query 'Subnets[0].SubnetId' --output text)
  myip=$(curl -fsS https://checkip.amazonaws.com)
  aws ec2 create-key-pair --key-name "$RUN" --key-type ed25519 --tag-specifications "$(tags key-pair key)" \
    --query KeyMaterial --output text >"$st/key"
  chmod 600 "$st/key"
  SG=$(aws ec2 create-security-group --group-name "$RUN" --description "haraka v4 bench $RUN" --vpc-id "$vpc" \
    --tag-specifications "$(tags security-group sg)" --query GroupId --output text)
  echo "SG=$SG" >>"$st/env"
  aws ec2 authorize-security-group-ingress --group-id "$SG" --protocol tcp --port 22 --cidr "$myip/32" >/dev/null
  aws ec2 authorize-security-group-ingress --group-id "$SG" --ip-permissions \
    "IpProtocol=-1,UserIdGroupPairs=[{GroupId=$SG}]" >/dev/null
  aws ec2 create-placement-group --group-name "$RUN" --strategy cluster --tag-specifications "$(tags placement-group pg)" >/dev/null
  sed -e "s/@MAX_MINUTES@/${BENCH_MAX_MINUTES:-420}/g" -e "s/@NODE_VERSION@/${BENCH_NODE_VERSION:-24.22.1}/g" "$here/user-data.sh" >"$st/user-data"
  launch() {
    aws ec2 run-instances --image-id "$ami" --instance-type "$TYPE" --count 1 --key-name "$RUN" \
      --subnet-id "$subnet" --security-group-ids "$SG" --placement "GroupName=$RUN" \
      --instance-initiated-shutdown-behavior terminate \
      --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":30,\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}},{\"DeviceName\":\"/dev/sdf\",\"Ebs\":{\"VolumeSize\":${BENCH_DATA_GB:-100},\"VolumeType\":\"gp3\",\"Iops\":6000,\"Throughput\":400,\"DeleteOnTermination\":true}}]" \
      --user-data "file://$st/user-data" --tag-specifications "$(tags instance "$1")" "$(tags volume "$1")" \
      --query 'Instances[0].InstanceId' --output text
  }
  local SERVER_ID LOADGEN_ID
  SERVER_ID=$(launch server) && echo "SERVER_ID=$SERVER_ID" >>"$st/env"
  LOADGEN_ID=$(launch loadgen) && echo "LOADGEN_ID=$LOADGEN_ID" >>"$st/env"
  log "$RUN: $SERVER_ID (server) $LOADGEN_ID (loadgen) in $az; waiting for status ok"
  aws ec2 wait instance-status-ok --instance-ids "$SERVER_ID" "$LOADGEN_ID"
  ip() { aws ec2 describe-instances --instance-ids "$1" --query "Reservations[0].Instances[0].$2" --output text; }
  {
    echo "SERVER_PUB=$(ip "$SERVER_ID" PublicIpAddress) SERVER_PRIV=$(ip "$SERVER_ID" PrivateIpAddress)"
    echo "LOADGEN_PUB=$(ip "$LOADGEN_ID" PublicIpAddress) LOADGEN_PRIV=$(ip "$LOADGEN_ID" PrivateIpAddress)"
  } >>"$st/env"
  source "$st/env"
  for h in "$SERVER_PUB" "$LOADGEN_PUB"; do
    until on "$h" true 2>/dev/null; do sleep 5; done
    on "$h" "cloud-init status --wait >/dev/null; test -f /var/lib/cloud/bench-ready"
  done
  # compare.sh on the server reaches the load generator by ssh
  scp -q "${SSHO[@]}" "$st/key" "ubuntu@$SERVER_PUB:.ssh/id_ed25519"
  on "$SERVER_PUB" "mkdir -p /data/tls /data/results && openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=bench.test \
    -addext 'subjectAltName=DNS:bench.test' -keyout /data/tls/key.pem -out /data/tls/cert.pem 2>/dev/null"
  log "ready: $RUN"
}

prep() {
  source "$st/env"
  local ns name sha wt
  for ns in "$@"; do
    name=${ns%%=*} sha=${ns#*=} wt=/tmp/pair-${ns%%=*}
    [ -d "$wt" ] || git -C "$repo" worktree add -q --detach "$wt" "$sha"
    grep -qx "$wt" "$st/trees" 2>/dev/null || echo "$wt" >>"$st/trees"
    # trees before 12-16 copy a plugins/ they may not have
    perl -0pi -e 's/^\s*cp -a "\$REPO\/package\.json".*"\$tmp\/"\s*$/    for p in package.json package-lock.json packages plugins node_modules; do if [[ -e "\$REPO\/\$p" ]]; then cp -a "\$REPO\/\$p" "\$tmp\/"; fi; done\n/m' \
      "$wt/bench/ec2/haraka-v4/run.sh"
    sync_tree "$SERVER_PUB" "$wt" "$name"
    on "$SERVER_PUB" "cd /data/$name && npm ci --no-audit --no-fund >/dev/null 2>/tmp/npmci-$name.err &&
      TLS_CERT=/data/tls/cert.pem TLS_KEY=/data/tls/key.pem SINK_HOST=127.0.0.1 SINK_PORT=2600 USE_DIST=1 \
        bench/ec2/haraka-v4/run.sh start /data/prebuild-$name >/dev/null 2>/tmp/stage-$name.err;
      bench/ec2/haraka-v4/run.sh stop; rm -rf /data/prebuild-$name; test -f .work/dist-tree/.staged"
    if [ "$name" = "$LOADGEN_TREE" ]; then
      sync_tree "$LOADGEN_PUB" "$wt" "$name"
      on "$LOADGEN_PUB" "cd /data/$name && npm ci --no-audit --no-fund >/dev/null 2>&1"
    else
      # smtpgen and the sink come from one tree for every commit: the load side stays fixed
      on "$LOADGEN_PUB" "ln -sfn /data/$LOADGEN_TREE /data/$name"
    fi
    log "prepared $name ($sha)"
  done
}

step() {
  source "$st/env"
  local label=$1 reps=$2 rows=$3 servers=$4 rep i n sv c env
  shift 4
  local trees=("$@")
  n=${#trees[@]}
  for ((rep = 0; rep < reps; rep++)); do
    if ((rep % 2)); then sv=$(echo $servers | tr ' ' '\n' | tac | tr '\n' ' '); else sv=$servers; fi
    for ((i = 0; i < n; i++)); do
      c=${trees[(i + rep) % n]}
      env="USE_DIST=1 REPS=1 WORK=/data/compare-work TLS_CERT=/data/tls/cert.pem TLS_KEY=/data/tls/key.pem HARAKA_NODES=cpus SERVERS='$sv' ROWS='$rows'"
      echo "$(date -u +%FT%TZ) step=$label rep=$rep tree=$c $env" >>"$st/plan.log"
      on "$SERVER_PUB" "cd /data/$c && $env bench/ec2/compare.sh $LOADGEN_PRIV $SERVER_PRIV /data/results/$label/$c/r$rep \
        2>>/data/results/compare-$label.log" >/dev/null || log "compare.sh failed: $label $c r$rep"
    done
  done
  rsync -az -e "ssh ${SSHO[*]}" --exclude compare-work "ubuntu@$SERVER_PUB:/data/results/" "$st/results/"
  log "step $label: $st/results/$label/<tree>/r<rep>/compare/samples.jsonl"
}

probe() {
  source "$st/env"
  scp -q "${SSHO[@]}" "$here/pair-probe.sh" "ubuntu@$SERVER_PUB:/data/pair-probe.sh"
  on "$SERVER_PUB" "bash /data/pair-probe.sh $1 $2 ${3:-haraka-v4} ${4:-starttls} $LOADGEN_PRIV $SERVER_PRIV $LOADGEN_TREE"
  rsync -az -e "ssh ${SSHO[*]}" "ubuntu@$SERVER_PUB:/data/probe/" "$st/probe/"
}

down() {
  source "$st/env"
  local ids wt
  ids=$(live_ids Run "$RUN")
  if [ -n "$ids" ]; then
    log "terminating $ids"
    aws ec2 terminate-instances --instance-ids $ids >/dev/null
    aws ec2 wait instance-terminated --instance-ids $ids
  fi
  aws ec2 delete-security-group --group-id "$SG" && log "deleted $SG" || true
  aws ec2 delete-placement-group --group-name "$RUN" && log "deleted placement group $RUN" || true
  aws ec2 delete-key-pair --key-name "$RUN" >/dev/null && log "deleted key pair $RUN" || true
  rm -f "$st/key"
  if [ -f "$st/trees" ]; then
    while read -r wt; do git -C "$repo" worktree remove --force "$wt" 2>/dev/null || true; done <"$st/trees"
    git -C "$repo" worktree prune
    rm -f "$st/trees"
  fi
  log "instances tagged Project=$PROJECT still alive: $(live_ids Project "$PROJECT")"
}

case $cmd in
  up | prep | step | probe | down) "$cmd" "$@" ;;
  *) echo "usage: pair.sh up|prep|step|probe|down <state-dir> ..." >&2; exit 2 ;;
esac
