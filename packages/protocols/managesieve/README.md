# @haraka/managesieve

The ManageSieve server (RFC 5804): a sans-IO engine, the session and the `managesieve` service, for uploading and
activating Sieve scripts. The service (`config/services` line `@haraka/managesieve`) runs in the server process on one
listener, default `127.0.0.1:4190` with STARTTLS.

## What it does

- Engine: CRLF lines (bare LF accepted), atoms, 32-bit numbers, quoted strings and literals (`{n+}`, `{n}`); pairs each
  final response with the oldest unanswered command, so STARTTLS, AUTHENTICATE, UNAUTHENTICATE and LOGOUT change mode at
  the right point; STARTTLS discards pipelined bytes.
- Commands: CAPABILITY, LOGOUT, NOOP, STARTTLS, AUTHENTICATE (initial response, `*` abort, final `(SASL "…")`),
  HAVESPACE, PUTSCRIPT, LISTSCRIPTS, SETACTIVE (`""` deactivates), GETSCRIPT, DELETESCRIPT, RENAMESCRIPT, CHECKSCRIPT,
  UNAUTHENTICATE.
- Capabilities: IMPLEMENTATION, SASL (the SASL service's mechanisms for the current TLS state), SIEVE, STARTTLS,
  MAXREDIRECTS, NOTIFY `mailto`, OWNER, VERSION `1.0`, UNAUTHENTICATE.
- Script errors carry the RFC 5804 codes (NONEXISTENT, ALREADYEXISTS, ACTIVE, QUOTA/MAXSCRIPTS, QUOTA/MAXSIZE,
  BADNAME); compile errors are `NO "line N: …"`; any other failure is `NO (TRYLATER)`.
- Provides `sieveScriptStoreRef` over the mail store's METADATA when no other service has.
- `drain()` sends `BYE (TRYLATER)`; every line is logged with the connection ID.
- Publishes each session and each command with its status and time on `haraka:session:*` and `haraka:command`
  (docs/METRICS.md).

## Public API

- Service: `service` / `managesieveService` (the `ServiceFactory`). Needs `saslServiceRef`; uses
  `sieveScriptStoreRef`, else `storeServiceRef` (then provides `sieveScriptStoreRef`). Health: `managesieve` with the
  session count. `DEFAULT_LISTEN`.
- `createManageSieveHandler`, `ManageSieveSession`, `ManageSieveEngine`, `DEFAULT_ENGINE_OPTIONS`, `AUTH_IDLE_TIMER`,
  `encodeString`, `encodeLine`, `encodeResponse`.
- `managesieveConfigShape`, `ManagesieveConfig`.

## Configuration

`managesieve.ini` (applied at start):

| Key | Default |
| --- | --- |
| `[listener:managesieve]` | `host`, `port`, `tls`, `proxy_trusted`, `max_connections` (2000), `max_connections_per_ip` (100; over it `BYE (TRYLATER)`) (read by the server); default `127.0.0.1:4190`, `starttls` |
| `[main] implementation` | `Haraka` |
| `[main] max_line` | `8KB` |
| `[main] max_auth_failures` | `3` |
| `[main] auth_idle` | `30m` |
| `[main] max_pipelined` | `64` |
| `[main] max_redirects` | `4` (keep equal to the delivery runner's limit) |
| `[main] extensions` | empty = every extension `@haraka/sieve` implements |
| `[scripts] max_size` / `max_scripts` / `max_name` | `256KB` / `64` / `512` (only when this service creates the script store) |

## Standards

RFC 5804 (ManageSieve), RFC 4422 (SASL), RFC 5228 for script checks through `@haraka/sieve`.

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `@haraka/sieve`, `haraka-suite/store`, `@haraka/auth`,
  `haraka` (service types).
- Used by: loaded by `haraka` through `config/services`.

## Tests

```sh
node --test 'packages/protocols/managesieve/test/**/*.test.ts'
```

`suite.test.ts` boots `examples/suite`'s config, uploads a script over ManageSieve and checks delivery, vacation and
SRS redirects end to end.

## Limits and gaps

- An unauthenticated session ends 60 s after the greeting (`pre-auth`, not extended by commands).
- All literals of one command share one budget: a script's worth once authenticated, 8 KiB before
  (`PRE_AUTH_LITERAL_MAX`).
- No SASL security layers; SCRAM-SHA-1 (the RFC 5804 MUST) is offered only if `@haraka/auth` registers it.
- STARTTLS is advertised from the listener setting without checking that a certificate loads.
- No WARNINGS, REFERRAL or LANGUAGE; `max_redirects` must match the delivery runner by hand.
