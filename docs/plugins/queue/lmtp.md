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

The LMTP plugin handles mail to local (inbound) domains, which are listed in `config/host_list`. For that email, LMTP queues messages to outbound. At delivery time, LMTP provides outbound with a forward LMTP [route](../../Outbound.md#route).

Domain-specific configurations are preferred over the default.
