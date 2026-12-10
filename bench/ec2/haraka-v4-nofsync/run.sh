#!/usr/bin/env bash
# Haraka v4 with queue.ini and store.ini fsync = false (docs/guide Durability): NOT durable against power loss. Like for
# like with Haraka v3 and Stalwart, which do not sync. Relay rows, outbound-drain and the mailbox rows.
SERVER=haraka-v4-nofsync QUEUE_FSYNC=false STORE_FSYNC=false MODE="${MODE:-relay}" \
  exec "$(dirname "${BASH_SOURCE[0]}")/../haraka-v4/run.sh" "$@"
