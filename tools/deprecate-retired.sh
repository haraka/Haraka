#!/bin/sh
# Deprecates on npm each @haraka/* package that haraka, haraka-suite or @haraka/postgres absorbed. A maintainer who
# can publish the names runs it once (npm login first; OTP=<code> skips the prompt); CI does not. test/package-split.test.ts reads the list.
set -u

# a name that never reached npm fails its deprecate; the others still run
status=0
while read -r name into; do
  if [ -n "$(npm view "$name" deprecated 2>/dev/null)" ]; then echo "$name: already deprecated"; continue; fi
  # stdin is the list below; npm's 2FA prompt needs the terminal
  npm deprecate "$name" "merged into $into: install $into instead" ${OTP:+--otp="$OTP"} </dev/tty || status=1
done <<'EOF'
@haraka/queue-postgres @haraka/postgres
@haraka/store-postgres @haraka/postgres
@haraka/search-postgres @haraka/postgres
@haraka/core haraka
@haraka/wire haraka
@haraka/legacy haraka
@haraka/queue haraka
@haraka/queue-sqlite haraka
@haraka/blob-fs haraka
@haraka/blob-s3 haraka
@haraka/redis haraka
@haraka/outbound haraka
@haraka/sasl haraka
@haraka/suppression haraka
@haraka/shaping-cluster haraka
@haraka/plugin-bundled haraka
@haraka/rspamd haraka
@haraka/clamav haraka
@haraka/ban haraka
@haraka/external haraka
@haraka/bulk-inject haraka
@haraka/bulk-events haraka
@haraka/store haraka-suite
@haraka/store-sqlite haraka-suite
@haraka/blob-pack haraka-suite
@haraka/search-fts5 haraka-suite
@haraka/notify haraka-suite
@haraka/groupware haraka-suite
@haraka/imap haraka-suite
@haraka/pop3 haraka-suite
@haraka/jmap haraka-suite
@haraka/dav haraka-suite
@haraka/managesieve haraka-suite
@haraka/mcp haraka-suite
@haraka/deliver haraka-suite
@haraka/auth haraka-suite
@haraka/onboard haraka-suite
@haraka/autoconfig haraka-suite
@haraka/lists haraka-suite
@haraka/retention haraka-suite
@haraka/webmail haraka-suite
@haraka/admin-ui haraka-suite
@haraka/bundle haraka-suite
@haraka/mailauth haraka
EOF
