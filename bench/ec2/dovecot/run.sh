#!/usr/bin/env bash
# Dovecot (MIT/LGPL-2.1, black box: official image + doc.dovecot.org only). See ../COMPETITORS.md.
# IMAP on $IMAP_PORT for user0..user7 (password bench-password-1234), maildir under <datadir>/vmail, LMTP on $LMTP_PORT
# for loading. <datadir>/import is mounted at /import for `doveadm import` (see COMPETITORS.md).
source "$(dirname "${BASH_SOURCE[0]}")/../common.sh"

IMAGE=dovecot/dovecot:2.4.5@sha256:6b9904b24238f93539a54e409a0b93afe19fe03775844102a17b45a79e2d4ff5
NAME="$NAME_PREFIX-dovecot"
HERE="$EC2_DIR/dovecot"

start() {
  local data
  data="$(mkdir -p "$1" && cd "$1" && pwd)"
  stop_container
  mkdir -p "$data/vmail" "$data/import"
  chmod 0777 "$data/vmail" "$data/import"
  stage_tls "$data"
  sed -e "s/@BIND@/$BIND/" -e "s/@IMAP_PORT@/$IMAP_PORT/" -e "s/@LMTP_PORT@/$LMTP_PORT/" "$HERE/bench.conf" >"$data/bench.conf"
  docker run -d --name "$NAME" --network host --ulimit nofile=65536:65536 \
    -v "$data/bench.conf:/etc/dovecot/conf.d/bench.conf:ro" -v "$HERE/auth.conf:/etc/dovecot/conf.d/auth.conf:ro" \
    -v "$HERE/users:/etc/dovecot/bench-users:ro" \
    -v "$data/tls/cert.pem:/etc/dovecot/ssl/tls.crt:ro" -v "$data/tls/key.pem:/etc/dovecot/ssl/tls.key:ro" \
    -v "$data/vmail:/srv/vmail" -v "$data/import:/import" "$IMAGE" >/dev/null
  wait_port "$IMAP_PORT" 60
  wait_port "$LMTP_PORT" 30
  printf '{"server":"dovecot","imap":%d,"lmtp":%d}\n' "$IMAP_PORT" "$LMTP_PORT"
}

case "${1:-}" in
  start) start "${2:?usage: run.sh start <datadir>}" ;;
  stop) stop_container ;;
  pid) container_pid_of dovecot ;;
  pids) container_pids ;;
  *) echo "usage: run.sh start <datadir> | stop | pid | pids" >&2; exit 2 ;;
esac
