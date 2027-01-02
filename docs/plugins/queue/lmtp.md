# queue/lmtp

This plugin delivers inbound mail to local mailboxes via LMTP.

## Configuration

LMTP is enabled by adding `queue/lmtp` to config/plugins. It is configured in `config/lmtp.ini`.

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

## What LMTP does

The plugin queues inbound mail to outbound. At delivery time, its [route](../../Outbound.md#route) hook sends by LMTP the mail it queued, and mail to a domain in `config/host_list`, including relayed mail and bounces. A domain with its own `lmtp.ini` section uses that section; other mail uses `[main]`.

Recipients listed in `transaction.notes.remote_rcpts`, an array of addresses, are delivered by MX unless their domain is in `config/host_list` or has its own section. [aliases](https://github.com/haraka/haraka-plugin-aliases) lists the remote targets it accepts.

Mail that another plugin claimed with `queue.wants` or `queue.next_hop` is left to that plugin.
