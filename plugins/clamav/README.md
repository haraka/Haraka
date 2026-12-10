# @haraka/clamav

ClamAV virus scanning as a check, over clamd's INSTREAM command. The plugin ships with the server (`builtinPlugins` in
`haraka`) and runs in the SMTP session at `data_post` when `config/plugins` names `clamav`.

## What it does

- `clamav` check (`data_post`): streams the received message (unedited) to clamd over TCP or a unix socket as INSTREAM chunks.
- Findings: `result` (`clean`, `virus`, `error`, `skipped`) and `virus` (the signature name).
- Defaults: `result=virus` → 554 5.7.1; `result=error` → 451 4.3.0, so mail is never accepted unscanned (set
  `result=error = ignore` under `[policy]` to let it through).
- Skips messages above `max_size` (`result=skipped`); logs clamd errors at warn.

## Public API

- `clamavCheck`, `instream(target, body, timeoutMs, signal)`.
- `clamavConfigShape`, `ClamavConfig`, `ScanResult`.

## Configuration

`clamav.ini`:

| Key | Default |
| --- | --- |
| `[main] host` | `127.0.0.1` |
| `[main] port` | `3310` |
| `[main] socket` | unset (a unix socket path; wins over host/port) |
| `[main] timeout` | `30s` |
| `[main] max_size` | `25MB` (clamd's `StreamMaxLength`) |
| `[policy]` | `finding=value` rules over the defaults |

## Standards

clamd(8) INSTREAM protocol.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/smtp`.
- Used by: `haraka` (built-in plugin).

## Tests

```sh
node --test 'plugins/clamav/test/**/*.test.ts'
node conformance/mailauth/blackbox.ts   # real ClamAV (EICAR), Rspamd and Redis containers (Docker)
```

## Limits and gaps

- One connection per message; no clamd connection reuse.
