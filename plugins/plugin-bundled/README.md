# @haraka/plugin-bundled

Native v4 ports of plugins bundled with Haraka v3, under their v3 names and config files, so an unchanged
`config/plugins` keeps working. The plugins ship with the server (`bundledPlugins()` in `builtinPlugins`) and run in
the SMTP session when `config/plugins` names them; an install's own plugin file of the same name wins.

## What it does

| Plugin (`config/plugins` name) | Config file | Does |
| --- | --- | --- |
| `toobusy` | `toobusy.maxlag` (70 ms) | refuses connections while event-loop lag is over the limit |
| `status` | none | the v3 STATUS verb (QUEUE LIST/INSPECT/STATS/DISCARD/PUSH, POOL LIST) over the v4 queue, only when every PROXY/XCLIENT hop is local, rejecting traversal queue ids |
| `queue/smtp_forward` | `smtp_forward.ini` | queues accepted mail for a downstream SMTP host, per-domain routes, also as `get_mx` routes |
| `queue/smtp_proxy` | `smtp_proxy.ini` | relays the transaction to a downstream host |
| `queue/lmtp` | `lmtp.ini` (default `127.0.0.1:24`) | queues mail for LMTP delivery over TCP (also with a v3 `queue.wants=lmtp`), including cross-domain aliases whose target domains have `lmtp.ini` sections; its `route` hook reads the target on each attempt, and also sends mail to a local domain and to a domain with its own section by LMTP (haraka/Haraka#3716) |
| `auth/flat_file` | `auth_flat_file.ini` | AUTH against a user/password list, with optional sender constraint |
| `auth/auth_proxy` | `auth_proxy.ini` | AUTH by trying the credentials on a downstream SMTP server; `[main] tls` = `none`, `opportunistic`, `required`, `verified` (default) |
| `auth/auth_bridge` | `smtp_bridge.ini` | AUTH through the downstream host of `smtp_bridge`; `[main] tls` as auth_proxy (v3 read it from auth_proxy.ini) |
| `auth/auth_vpopmaild` | `auth_vpopmaild.ini` (default `127.0.0.1:89`) | AUTH against vpopmaild; a login or password with a control character or a space fails without contacting vpopmaild |
| `prevent_credential_leaks` | none | rejects mail that contains the session's own AUTH credentials |
| `tls`, `xclient`, `reseed_rng`, `profile` | none | log where the feature lives now in v4 and do nothing else |

## Public API

- `bundledPlugins()`: every port, for the server's built-in list.
- Plugins and helpers: `toobusyPlugin`, `lagMeter`, `statusPlugin`, `statusCommand`, `smtpForwardPlugin`,
  `forwardSchema`, `routeFor`, `smtpProxyPlugin`, `lmtpPlugin`, `lmtpSchema`, `flatFilePlugin`, `flatFileSchema`,
  `flatFileDirectory`, `constrainSender`, `authProxyPlugin`, `authProxySchema`, `authBridgePlugin`,
  `authBridgeSchema`, `proxyAuth`, `proxyDirectory`, `parseHost`, `vpopmaildPlugin`, `vpopmaildSchema`,
  `vpopmaildDirectory`, `vpopmaildLogin`, `preventCredentialLeaksPlugin`, `builtInNotices`, `bodyTexts`,
  `valueFile`.

## Configuration

The v3 files in the table above, with v3's keys and defaults. The `auth/*` plugins offer and accept SMTP AUTH only after
STARTTLS, unless auth.ini `[main] plaintext_without_tls=true` (off by default).

The downstream clients (smtp_forward, smtp_proxy, auth_proxy, auth_bridge) send AUTH credentials only over TLS, unless
TLS is off for that host (`tls=none`, `enable_tls=false`, `no_tls_hosts`). A peer that refuses STARTTLS gets the mail in
cleartext without AUTH, unless TLS is required.

smtp_forward and smtp_proxy read v3's `tls=none|opportunistic|required|verified` (default `none`) in `[main]` and in
each smtp_forward route section. `tls` wins over the deprecated `enable_tls` (`true` is `opportunistic`, `false` is
`none`). A route section without either takes `[main]`'s mode. An unknown `tls` value refuses the config. `required`
and `verified` defer with 451 4.7.4 when the backend does not offer STARTTLS or refuses it; `verified`, or
`[tls] rejectUnauthorized=true`, defers with 451 4.7.5 on an unverified certificate. `[tls] force_tls_hosts` raises a
backend to `verified` and `no_tls_hosts` lowers it to `none`; both match the route's host by name, address or CIDR.
A route section's own `tls` also sets the outbound mode of the MX smtp_forward's `get_mx` gives for it.

## Standards

Haraka v3.4.2 behaviour of each plugin; RFC 5321 and RFC 2033 for the downstream clients.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/smtp`, `@haraka/queue`, `@haraka/outbound`, `@haraka/sasl`,
  `@haraka/message-index`; `@haraka/tld`.
- Used by: `haraka` (built-in plugins).

## Tests

```sh
node --test 'plugins/plugin-bundled/test/**/*.test.ts'
```

The tests run each port through `createServer` over TCP against real downstream peers.

## Limits and gaps

- Not ported by design: `queue/smtp_bridge` (it relays with the client's password, which v4 does not keep), and
  vpopmaild's `sysadmin` CRAM-MD5.
- `queue/lmtp` speaks LMTP over TCP only (no `path=` unix socket).
- STATUS `POOL LIST` answers `{}`; pool gauges are on `/api/v1/metrics`.
- The other v3 bundled plugins run unchanged through `@haraka/legacy`.

Details: [docs/reference/v3-plugin-parity.md](../../docs/reference/v3-plugin-parity.md).
