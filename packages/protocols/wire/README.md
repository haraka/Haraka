# @haraka/wire

The socket driver for Haraka v4's sans-IO protocol engines. Every TCP protocol (SMTP, LMTP, IMAP, POP3, ManageSieve)
and the outbound SMTP client run their engine through it in the server process.

## What it does

- Defines the engine contract: `push(bytes)`, `submit(input)` and `transport(event)` each return `EngineAction`s;
  an engine never touches a socket, timer or clock.
- Listens (`listen`) and dials (`connect`), then binds one engine to each socket.
- TLS modes `none`, `starttls` and `implicit`; STARTTLS upgrades after the queued writes flush. Certificates come from
  a `CertStore` by SNI; min version, ciphers, client certificates, ALPN and a handshake timeout are options.
- PROXY protocol v1 and v2, accepted only from trusted CIDRs, with a header timeout.
- Connection caps (`DriverOptions.connections`): per listener, counting connections still in PROXY or TLS setup, and
  per client address after PROXY (IPv6 by /64, `addressKey`), checked before the TLS handshake. Over a cap the
  handler's `refuse()` bytes (SMTP 421, IMAP/ManageSieve BYE, POP3 -ERR) are written in plaintext and the socket
  closed; implicit TLS listeners close without a reply.
- COMPRESS=DEFLATE stream swap with a sync flush at the end of each turn, bounded by a sliding-window decompression
  ratio guard (`BackpressureOptions.maxInflateRatio`, default 100:1 once `inflateMinBytes` = 1 MiB has inflated).
- Backpressure: pauses reading above the engine's unparsed-byte high-water mark or the write queue's; streams
  `write-stream` sources (IMAP `BODY[]` from the blob store) behind earlier writes.
- Corks the writes of one turn into one write; sets TCP_NODELAY only then.
- Timers the engine arms by name (`idle`, `pre-auth`, `data`, `literal`, ...), and a write-stall timeout that closes a
  peer that stops reading.
- Gives each connection a session ID (v3's upper-case UUID), a logger bound to `conn_id`, and an `AbortSignal` that
  fires on disconnect, drain or shutdown.
- Optional protocol byte logging at level `protocol`.
- Exposes TLS details to sessions, including the RFC 9266 `tls-exporter` channel binding for SCRAM-PLUS.
- Diagnostics for the metrics (docs/METRICS.md): `haraka:tls:handshake` (version and key-exchange group) and
  `haraka:tls:handshake:failed`, `haraka:listener:refused` (a listener cap), `haraka:connection:pause` (backpressure).

## Public API

- `createWireDriver(options?)` → `WireDriver` (`listen(spec, log)`, `connect(target, handler, log, signal?)`).
- Types: `Engine`, `EngineAction`, `TransportEvent`, `TimerName`, `ConnectionInfo`, `DriverOptions` (`TlsOptions`,
  `ProxyOptions`, `TimeoutOptions`, `BackpressureOptions`), `DriverConnection`, `ProtocolHandler`, `ListenerSpec`,
  `RunningListener` (`drain(deadlineMs)`), `ConnectTarget`.
- `parseProxy(bytes, versions)`, `readProxyHeader`, `PROXY_V1_MAX`.
- Helpers: `upgrade` (TLS on an open socket), `tlsInfo`, `peerChain`, `offersPqKeyExchange` (OpenSSL has ML-KEM), `ocspListener` (a tls.Server `OCSPRequest` listener over `TlsOptions.ocsp`), `cidrMatcher`, `normaliseIp`, `addressKey`, `listenOptions`,
  `ContextCache`, `SocketConnection`.
- `listenTcp(server, { host, port }, { reusePort?, backlog? })`: binds any `net.Server` (also `http`/`https`) and
  resolves with its port. Every TCP listener of the server binds here: `reusePort` defaults to `workerReusePort()`
  (`HARAKA_REUSEPORT=1`, which the supervisor sets in Linux workers), so each worker binds every port with
  SO_REUSEPORT; macOS has none, and there node:cluster shares the sockets.

## Configuration

None of its own. Callers fill `DriverOptions` from their listener config (`smtp.ini`, `imap.ini`, ... and `tls.ini`).

## Standards

- RFC 8314 implicit TLS; STARTTLS as the protocols define it.
- RFC 4978 COMPRESS=DEFLATE (the stream half).
- RFC 9266 `tls-exporter` channel binding.
- RFC 6125 / RFC 6066 §3: certificate name checks and SNI on outbound connections.
- PROXY protocol v1 and v2 (HAProxy specification).

## Depends on / used by

- Depends on: `@haraka/core`.
- Used by: `haraka`, `smtp`, `imap`, `pop3`, `managesieve`, `outbound`, `deliver`.

## Tests

```sh
node --test 'packages/protocols/wire/test/**/*.test.ts'
```

## Limits and gaps

- A `write-stream` to a peer that stops reading has no write-stall timer; only the idle timeout bounds it.
- `connect()` uses fixed settings: idle 300 s, write stall 60 s, 1 MiB read and write high-water marks, no client
  certificate.
- `readHighWaterMark` must exceed the longest line an engine may hold (12288 octets for SMTP AUTH), or a partial line
  stalls.
- The driver logs outgoing protocol lines (`S:`) only; sessions log incoming commands from engine events.
