#!/bin/sh
# First start: write an install for $HARAKA_DOMAIN into /data (haraka quickstart), then run the server from it.
set -eu
if [ ! -f /data/config/services ]; then
  : "${HARAKA_DOMAIN:?/data holds no install: set HARAKA_DOMAIN (the mail domain) and haraka quickstart writes one}"
  # The admin password is generated and written to /data/admin.password (mode 0600): a password on a command
  # line is readable by every process of the host while quickstart runs.
  set -- --dir /data --password-file /data/admin.password --no-start-hint
  [ -n "${HARAKA_HOST:-}" ] && set -- "$@" --host "$HARAKA_HOST"
  [ -n "${HARAKA_ADMIN:-}" ] && set -- "$@" --admin "$HARAKA_ADMIN"
  for ip in ${HARAKA_PUBLIC_IPS:-}; do set -- "$@" --ip "$ip"; done
  node /app/packages/kernel/suite/dist/bundle/cli.js quickstart "$HARAKA_DOMAIN" "$@"
fi
exec node /app/packages/kernel/suite/dist/cli.js -c /data
