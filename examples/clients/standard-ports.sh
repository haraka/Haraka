#!/bin/sh
# iOS Mail (27.x) syncs IMAPS only on port 993: on another implicit-TLS port it verifies the account, then its sync
# connections never send a ClientHello. macOS lets only root bind ports below 1024 on a specific address, so this
# redirects the standard ports on the Tailscale addresses to the 58xxx listeners with pf (needs sudo).
#   examples/clients/standard-ports.sh on|off|status|test
# `on` also writes .work/clients/standard-ports: `npm run dev:clients -- --tailnet` then hands out the standard ports
# (Apple profile, Thunderbird autoconfig). Restart dev:clients after switching.
set -eu
ANCHOR=com.apple/250.HarakaClients
TAILSCALE=${TAILSCALE:-/Applications/Tailscale.app/Contents/MacOS/Tailscale}
cd "$(dirname "$0")/../.."
MARKER=.work/clients/standard-ports

case "${1:-status}" in
on)
  V4=$("$TAILSCALE" ip -4)
  V6=$("$TAILSCALE" ip -6)
  IF=$(ifconfig | awk -v ip="$V4" '/^[a-z0-9]+:/ { i = $1; sub(":", "", i) } $1 == "inet" && $2 == ip { print i }')
  [ -n "$IF" ] || { echo "no interface has $V4: is Tailscale connected?" >&2; exit 1; }
  RULES=""
  # lo0: this Mac's own clients reach its Tailscale address over loopback
  for PAIR in 993:58993 465:58465 587:58587 995:58995 4190:58190 443:58443; do
    FROM=${PAIR%%:*}
    TO=${PAIR##*:}
    for ON in "$IF" lo0; do
      RULES="$RULES
rdr pass on $ON inet proto tcp from any to $V4 port $FROM -> $V4 port $TO
rdr pass on $ON inet6 proto tcp from any to $V6 port $FROM -> $V6 port $TO"
    done
  done
  printf '%s\n' "$RULES" | sudo pfctl -a "$ANCHOR" -f -
  sudo pfctl -E 2>/dev/null || true
  mkdir -p .work/clients
  touch "$MARKER"
  sudo pfctl -a "$ANCHOR" -s nat
  echo "standard ports on ($IF). Restart npm run dev:clients -- --tailnet, then reinstall the Apple profile."
  echo "This Mac's own clients: use the standard ports too (with pf on, a direct connection to a redirected 58xxx port times out). Check with: $0 test"
  ;;
off)
  sudo pfctl -a "$ANCHOR" -F all
  rm -f "$MARKER"
  echo "standard ports off. Restart npm run dev:clients -- --tailnet, then reinstall the Apple profile."
  ;;
test)
  # every port, as this Mac's own clients reach it (the phone path is not testable from here)
  V4=$("$TAILSCALE" ip -4)
  for PORT in 993 58993 465 58465 587 58587 995 58995 4190 58190 443 58443; do
    if nc -z -G 3 "$V4" "$PORT" 2>/dev/null; then echo "ok   $V4:$PORT"; else echo "FAIL $V4:$PORT"; fi
  done
  ;;
status)
  sudo pfctl -a "$ANCHOR" -s nat
  [ -e "$MARKER" ] && echo "dev:clients hands out the standard ports" || echo "dev:clients hands out the 58xxx ports"
  ;;
*)
  echo "usage: $0 on|off|status|test" >&2
  exit 2
  ;;
esac
