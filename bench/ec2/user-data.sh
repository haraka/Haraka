#!/bin/bash
# Cloud-init for both bench instances: a hard deadline, Node, Docker, the data volume on /data, network limits.
set -euxo pipefail
# the instance terminates itself (InstanceInitiatedShutdownBehavior=terminate) even if the controlling run dies
shutdown -h +@MAX_MINUTES@
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq docker.io rsync git sqlite3 bc
usermod -aG docker ubuntu
curl -fsSL "https://nodejs.org/dist/v@NODE_VERSION@/node-v@NODE_VERSION@-linux-x64.tar.xz" | tar -xJ -C /usr/local --strip-components=1
root=$(lsblk -no PKNAME "$(findmnt -no SOURCE /)")
data=$(lsblk -dno NAME,TYPE | awk -v r="$root" '$2 == "disk" && $1 != r { print "/dev/" $1; exit }')
mkfs.ext4 -q -E nodiscard "$data"
mkdir -p /data
mount -o noatime "$data" /data
chown ubuntu:ubuntu /data
cat >/etc/sysctl.d/90-bench.conf <<EOF
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.ipv4.ip_local_port_range = 10000 65535
# the bench's fixed ports (servers 1143-2601, 8080, 24500-24999) never become ephemeral source ports
net.ipv4.ip_local_reserved_ports = 24500-24999
net.ipv4.tcp_tw_reuse = 1
fs.file-max = 2097152
EOF
sysctl --system
cat >/etc/security/limits.d/90-bench.conf <<EOF
ubuntu soft nofile 1048576
ubuntu hard nofile 1048576
EOF
printf 'Host *\n  StrictHostKeyChecking accept-new\n' >/home/ubuntu/.ssh/config
chown ubuntu:ubuntu /home/ubuntu/.ssh/config
touch /var/lib/cloud/bench-ready
