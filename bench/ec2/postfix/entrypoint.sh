#!/bin/bash
set -euo pipefail
: "${BIND:?}" "${SMTP_PORT:?}" "${SINK_HOST:?}" "${SINK_PORT:?}" "${OUTBOUND_CONCURRENCY:?}" "${SMTPD_PROCESSES:?}"

postconf -e "relayhost = [$SINK_HOST]:$SINK_PORT" \
  "default_destination_concurrency_limit = $OUTBOUND_CONCURRENCY" \
  "default_process_limit = $((OUTBOUND_CONCURRENCY > 100 ? OUTBOUND_CONCURRENCY : 100))"
# The package's master.cf: no port 25, one listener on $BIND:$SMTP_PORT, no chroot (its files are not set up in a
# container), and enough smtpd processes for every bench connection (one process per session).
postconf -M# smtp/inet
postconf -M "$BIND:$SMTP_PORT/inet=$BIND:$SMTP_PORT inet n - n - $SMTPD_PROCESSES smtpd"
postconf -F '*/*/chroot = n'

# The queue directory is a fresh bind mount on first start.
postfix set-permissions
postfix check
exec postfix start-fg
