# @haraka/pop3

The POP3 server: a sans-IO engine, the session over `haraka-suite/store` and the `pop3` service. The service
(`config/services` line `@haraka/pop3`) runs in the server process with two listeners: `pop3` (110, STLS) and `pop3s`
(995, implicit TLS).

## What it does

- Commands: USER, PASS, AUTH (bare, `<mech>`, `<mech> <initial>`, `=`), CAPA, STLS, STAT, LIST, UIDL, RETR, TOP, DELE,
  NOOP, RSET, QUIT. APOP and LAST are refused.
- CAPA: `TOP`, `UIDL`, `RESP-CODES`, `AUTH-RESP-CODE`, `PIPELINING`, `IMPLEMENTATION`; in AUTHORIZATION also `USER`,
  `SASL <mechs>`, `STLS`. Response codes `[AUTH]`, `[SYS/TEMP]`, `[SYS/PERM]`, `[IN-USE]`.
- The engine answers one line at a time; pipelined lines wait in the buffer. STLS drops everything buffered after the
  STLS line.
- Before TLS (default): USER/PASS are refused and no SASL mechanism is offered.
- The maildrop is a snapshot of INBOX at login; message numbers never shift; UIDL is `<uidvalidity>.<uid>`. The first
  login creates a missing account with the default mailboxes, as IMAP and JMAP do.
- DELE marks in memory; QUIT in TRANSACTION sets `\Deleted` on exactly those UIDs and expunges them. A dropped
  connection changes nothing.
- RETR sets `\Seen` (configurable); TOP does not. Messages stream from the blob store with dot-stuffing.
- Optional exclusive lock per account (`-ERR [IN-USE]`); per-IP session limit; a banned IP gets `-ERR [SYS/TEMP]` at
  connect.
- Every log line carries `conn_id`; commands rebind `cmd_id`.
- Publishes each session and each command with its status and time on `haraka:session:*` and `haraka:command`, and a
  connection refused by the per-IP cap or a ban on `haraka:listener:refused` (docs/METRICS.md).

## Public API

- Service: `service` / `createPop3Service` (the `ServiceFactory`). Needs `storeServiceRef` and `saslServiceRef`; uses
  `banServiceRef` when present.
- `createPop3Handler`, `Pop3Session`, `createPop3Shared`, `Pop3Engine`, `parseCommand`, `replyLine`, `encodeReply`,
  `encodeMultiline`, `encodeChallenge`, `dotStuff`, `topLines`, `listenSpec`.
- `pop3ConfigShape`, `Pop3Config`, `MIN_AUTOLOGOUT_MS`; types `Pop3Command`, `Pop3Reply`, `Pop3ResponseCode`.

## Configuration

`pop3.ini`:

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `greeting` (`Haraka POP3 ready`), `implementation` (`Haraka`; empty hides it), `hostname` (OS host name), `login_requires_tls` (true), `stls` (true), `retr_sets_seen` (true), `exclusive` (false) |
| `[listener]` | `pop3` (`[::]:110`), `pop3s` (`[::]:995`); `[100.64.0.1,fd7a::1]:995` binds each address |
| `[limits]` | `max_line` (1KB), `max_auth_line` (16KB), `max_bad_commands` (10), `max_auth_failures` (3), `sessions_per_ip` (20; 0 = unlimited) |
| `[timeouts]` | `pre_auth` (60s), `autologout` (10m; lower values are raised to 10 minutes) |

## Standards

RFC 1939 (POP3), 2449 (CAPA, RESP-CODES, PIPELINING), 2595 (STLS), 3206 (`SYS`, `AUTH` codes), 5034 (SASL), 8314
(implicit TLS).

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `haraka-suite/store`, `@haraka/auth`, `haraka/ban`,
  `haraka` (service types).
- Used by: `bundle` (quickstart config); loaded by `haraka` through `config/services`.

## Tests

```sh
node --test 'packages/protocols/pop3/test/**/*.test.ts'   # needs openssl on PATH for the TLS tests
```

## Limits and gaps

- No POP3 hooks (`pop3_connect`, `pop3_auth`, ...).
- No `LOGIN-DELAY` or `EXPIRE`.
- `exclusive` is per process, not cluster-wide.
- A RETR to a client slower than the driver's idle timeout can be cut.
- If the expunge after QUIT fails, the messages keep `\Deleted` and QUIT answers `-ERR [SYS/TEMP]`.
