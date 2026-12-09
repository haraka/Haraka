# queue/lmtp

This plugin delivers inbound mail to local mailboxes via LMTP.

## Configuration

LMTP is enabled by adding `queue/lmtp` to config/plugins. It queues inbound messages to outbound, and its [route](../../Outbound.md#route) hook sends each delivery by LMTP to the host in the `[main]` section of `config/lmtp.ini` when the domain is local: listed in `config/host_list` or `config/host_list_regex`. A domain with its own section in `lmtp.ini` goes to that section's host or path, whether or not it is listed. Other domains, such as an alias's remote targets, go to their MX.

Relayed mail and the bounces Haraka writes to a local domain are delivered by LMTP too.

### lmtp.ini

```ini
; defaults
host=localhost
port=24

[example1.com]
; Goes elsewhere
host=10.1.1.1
port=2400

[example2.com]
; Using unix domain sockets
path = /tmp/blah_com_socket
```
