# queue/lmtp

This plugin delivers inbound mail to local mailboxes via LMTP.

## Configuration

LMTP is enabled by adding `queue/lmtp` to config/plugins. It queues inbound messages to outbound, and its [route](../../Outbound.md#route) hook sends each delivery for a domain in `config/host_list` by LMTP to the host in the `[main]` section of `config/lmtp.ini`. A domain with its own section in `lmtp.ini` goes to that section's host or path. Other domains go to their MX.

Relayed mail and bounces to a local domain also go by LMTP.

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
