#!/usr/bin/env bash
# Runs the bench suite on two EC2 instances (server and load generator) and fetches the results.
# Every resource is tagged Project=haraka-v4-bench and Run=<run id>, and is deleted on exit, also on error or Ctrl-C.
#
# usage: AWS_PROFILE=… AWS_REGION=… bench/ec2/run.sh [-- extra bench/suite.ts args]
#   BENCH_INSTANCE_TYPE  c7i.4xlarge (non-burstable, 16 vCPU)   BENCH_DATA_GB      100 (gp3, 6000 IOPS, 400 MB/s)
#   BENCH_MAX_MINUTES    420 (instances terminate themselves)     BENCH_PRICE_HOUR   0.714 (USD, on-demand, for the estimate)
#   BENCH_STEPS          "suite compare" (bench/suite.ts, then bench/ec2/compare.sh if present)
#   BENCH_COMPARE_ENV    variables for compare.sh, e.g. "SERVERS=haraka-v4 REPS=3 HARAKA_NODES=0"; one compare.sh
#                        run per line, all into the same samples (set LABEL per line to tell them apart)
#   BENCH_BULK_ENV       variables for bulk.sh (step `bulk`), one bulk.sh run per line
#   BENCH_LOADGEN_IPS    extra private addresses on the load generator (bulk: one per simulated ISP site, 3)
#   BENCH_KEEP=1         do not terminate (debugging only; prints the cleanup command)
set -euo pipefail

: "${AWS_PROFILE:?set AWS_PROFILE}"
: "${AWS_REGION:?set AWS_REGION}"
export AWS_PROFILE AWS_REGION AWS_PAGER=""

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
TYPE=${BENCH_INSTANCE_TYPE:-c7i.4xlarge}
DATA_GB=${BENCH_DATA_GB:-100}
MAX_MINUTES=${BENCH_MAX_MINUTES:-420}
PRICE=${BENCH_PRICE_HOUR:-0.714}
STEPS=${BENCH_STEPS:-suite compare}
NODE_VERSION=${BENCH_NODE_VERSION:-24.22.1}
PROJECT=haraka-v4-bench
RUN=hv4b-$(date -u +%Y%m%dT%H%M%SZ)
TREE=/data/haraka-v4
OUT="$repo/bench/results/ec2-$RUN"
[ "${1:-}" = "--" ] && shift
SUITE_ARGS=("$@")

work=$(mktemp -d)
sg="" pg="" key="" started=""
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }

live_ids() {
  aws ec2 describe-instances --filters "Name=tag:$1,Values=$2" \
    "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].InstanceId' --output text
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  set +e
  if [ "${BENCH_KEEP:-}" = 1 ]; then
    log "BENCH_KEEP=1: left running. Clean up with: AWS_PROFILE=$AWS_PROFILE AWS_REGION=$AWS_REGION $0 cleanup $RUN"
    exit $status
  fi
  local ids
  ids=$(live_ids Run "$RUN")
  if [ -n "$ids" ]; then
    log "terminating $ids"
    aws ec2 terminate-instances --instance-ids $ids >/dev/null
    aws ec2 wait instance-terminated --instance-ids $ids
  fi
  [ -n "$sg" ] && aws ec2 delete-security-group --group-id "$sg" >/dev/null && log "deleted $sg"
  [ -n "$pg" ] && aws ec2 delete-placement-group --group-name "$pg" && log "deleted $pg"
  [ -n "$key" ] && aws ec2 delete-key-pair --key-name "$key" >/dev/null && log "deleted key $key"
  [ -n "${SSH_AGENT_PID:-}" ] && ssh-agent -k >/dev/null
  rm -rf "$work"
  if [ -n "$started" ]; then
    local mins=$(( ($(date +%s) - started) / 60 + 1 ))
    log "instance time: 2 x ${mins} min; estimate USD $(echo "scale=2; 2 * $mins * $PRICE / 60" | bc) (+ EBS, cents)"
  fi
  local left
  left=$(live_ids Project "$PROJECT")
  log "instances tagged Project=$PROJECT still alive: ${left:-none}"
  exit $status
}

# `run.sh cleanup <run id>`: terminate what an earlier BENCH_KEEP run left
if [ "${1:-}" = cleanup ]; then
  RUN=$2
  sg=$(aws ec2 describe-security-groups --filters "Name=tag:Run,Values=$RUN" --query 'SecurityGroups[0].GroupId' --output text | grep -v None || true)
  pg=$RUN key=$RUN
  trap cleanup EXIT
  exit 0
fi
trap cleanup EXIT INT TERM

tags() { echo "ResourceType=$1,Tags=[{Key=Project,Value=$PROJECT},{Key=Run,Value=$RUN},{Key=Name,Value=$RUN-$2}]"; }

log "run $RUN: $TYPE x2 in $AWS_REGION"
ami=$(aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id \
  --query Parameter.Value --output text)
vpc=$(aws ec2 describe-vpcs --filters Name=isDefault,Values=true --query 'Vpcs[0].VpcId' --output text)
# one AZ for both (cluster placement group): the first that offers the type, and its default subnet
az=${BENCH_AZ:-$(aws ec2 describe-instance-type-offerings --location-type availability-zone \
  --filters "Name=instance-type,Values=$TYPE" --query 'sort(InstanceTypeOfferings[].Location)[0]' --output text)}
subnet=$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=$vpc" "Name=availability-zone,Values=$az" \
  "Name=default-for-az,Values=true" --query 'Subnets[0].SubnetId' --output text)
myip=$(curl -fsS https://checkip.amazonaws.com)

key=$RUN
aws ec2 create-key-pair --key-name "$key" --key-type ed25519 --tag-specifications "$(tags key-pair key)" \
  --query KeyMaterial --output text >"$work/key"
chmod 600 "$work/key"
eval "$(ssh-agent -s)" >/dev/null
ssh-add -q "$work/key"

sg=$(aws ec2 create-security-group --group-name "$RUN" --description "haraka v4 bench $RUN" --vpc-id "$vpc" \
  --tag-specifications "$(tags security-group sg)" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id "$sg" --protocol tcp --port 22 --cidr "$myip/32" >/dev/null
aws ec2 authorize-security-group-ingress --group-id "$sg" --ip-permissions \
  "IpProtocol=-1,UserIdGroupPairs=[{GroupId=$sg}]" >/dev/null

pg=$RUN
aws ec2 create-placement-group --group-name "$pg" --strategy cluster --tag-specifications "$(tags placement-group pg)" >/dev/null

sed -e "s/@MAX_MINUTES@/$MAX_MINUTES/g" -e "s/@NODE_VERSION@/$NODE_VERSION/g" "$here/user-data.sh" >"$work/user-data"
launch() {
  aws ec2 run-instances --image-id "$ami" --instance-type "$TYPE" --count 1 --key-name "$key" \
    --subnet-id "$subnet" --security-group-ids "$sg" --placement "GroupName=$pg" \
    --instance-initiated-shutdown-behavior terminate \
    --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":30,\"VolumeType\":\"gp3\",\"DeleteOnTermination\":true}},{\"DeviceName\":\"/dev/sdf\",\"Ebs\":{\"VolumeSize\":$DATA_GB,\"VolumeType\":\"gp3\",\"Iops\":6000,\"Throughput\":400,\"DeleteOnTermination\":true}}]" \
    --user-data "file://$work/user-data" \
    --tag-specifications "$(tags instance "$1")" "$(tags volume "$1")" \
    --query 'Instances[0].InstanceId' --output text
}
server_id=$(launch server)
started=$(date +%s)
loadgen_id=$(launch loadgen)
log "instances $server_id (server) $loadgen_id (loadgen) in $az; waiting for status ok"
aws ec2 wait instance-status-ok --instance-ids "$server_id" "$loadgen_id"

ip() { aws ec2 describe-instances --instance-ids "$1" --query "Reservations[0].Instances[0].$2" --output text; }
server_pub=$(ip "$server_id" PublicIpAddress) server_priv=$(ip "$server_id" PrivateIpAddress)
loadgen_pub=$(ip "$loadgen_id" PublicIpAddress) loadgen_priv=$(ip "$loadgen_id" PrivateIpAddress)
SSH=(ssh -A -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="$work/known_hosts" -o ServerAliveInterval=30)
on() { local host=$1; shift; "${SSH[@]}" "ubuntu@$host" "$@"; }

for h in "$server_pub" "$loadgen_pub"; do
  until on "$h" true 2>/dev/null; do sleep 5; done
  # cloud-init failed (user-data.sh): stop here, the trap terminates everything
  on "$h" "cloud-init status --wait >/dev/null; test -f /var/lib/cloud/bench-ready" ||
    { on "$h" "sudo tail -30 /var/log/cloud-init-output.log" >&2; log "setup failed on $h"; exit 1; }
  rsync -az -e "${SSH[*]}" --delete --exclude node_modules --exclude .work --exclude bench/results \
    --exclude bench/v3/work --exclude .git --exclude dist --exclude coverage "$repo/" "ubuntu@$h:$TREE/"
  on "$h" "cd $TREE && npm ci --no-audit --no-fund >/dev/null && npm ci --prefix bench/v3 --no-audit --no-fund >/dev/null"
done
# The simulated ISP's sites listen on port 25 of addresses of their own, as MX hosts do.
site_ips=""
if ((${BENCH_LOADGEN_IPS:-0} > 0)); then
  eni=$(ip "$loadgen_id" 'NetworkInterfaces[0].NetworkInterfaceId')
  aws ec2 assign-private-ip-addresses --network-interface-id "$eni" \
    --secondary-private-ip-address-count "$BENCH_LOADGEN_IPS" >/dev/null
  site_ips=$(aws ec2 describe-network-interfaces --network-interface-ids "$eni" \
    --query 'NetworkInterfaces[0].PrivateIpAddresses[?Primary==`false`].PrivateIpAddress' --output text)
  for a in $site_ips; do
    on "$loadgen_pub" "sudo ip addr add $a/32 dev \$(ip -o route get 1.1.1.1 | awk '{ print \$5 }')"
  done
  log "load generator site addresses: $site_ips"
fi
on "$server_pub" "cd $TREE && export BENCH_LISTEN_HOST=0.0.0.0 && node bench/lib/v3.ts && node bench/v4-setup.ts"
on "$server_pub" "node -e 'require(\"os\").cpus().length' && uname -a && cat /proc/cpuinfo | grep -m1 'model name'" >&2

mkdir -p "$OUT"
for step in $STEPS; do
  case $step in
    suite)
      log "suite on $server_priv, load from $loadgen_priv"
      on "$server_pub" "cd $TREE && BENCH_LISTEN_HOST=0.0.0.0 node bench/suite.ts --loadgen ubuntu@$loadgen_priv \
        --server-host $server_priv --remote-tree $TREE --out /data/results ${SUITE_ARGS[*]:-}" | tee "$OUT/suite.log" >&2
      ;;
    compare)
      if [ -x "$here/compare.sh" ]; then
        while IFS= read -r env; do
          log "competitor comparison ${env}"
          # </dev/null: ssh would read the remaining lines
          on "$server_pub" "cd $TREE && ${env} bench/ec2/compare.sh $loadgen_priv $server_priv /data/results" </dev/null |
            tee -a "$OUT/compare.log" >&2
        done <<<"${BENCH_COMPARE_ENV:-}"
      fi
      ;;
    bulk)
      while IFS= read -r env; do
        log "bulk comparison ${env}"
        # a failed set (bulk.sh exits 1 when a run lost or repeated a recipient) must not stop the others
        on "$server_pub" "cd $TREE && SITE_IPS='$site_ips' ${env} bench/ec2/bulk.sh $loadgen_priv $server_priv /data/results" \
          </dev/null | tee -a "$OUT/bulk.log" >&2 || log "bulk.sh failed: ${env}"
      done <<<"${BENCH_BULK_ENV:-}"
      ;;
  esac
  rsync -az -e "${SSH[*]}" --exclude compare-work --exclude bulk-work "ubuntu@$server_pub:/data/results/" "$OUT/"
done
log "results in $OUT"
