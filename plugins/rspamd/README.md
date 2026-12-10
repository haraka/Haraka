# @haraka/rspamd

Rspamd as a check over its HTTP API, and spam training from the user's Junk moves. `rspamd` ships with the server
(`builtinPlugins` in `haraka`) and runs in the SMTP session at `data_post`; `rspamd_learn` ships with haraka-suite and
runs on the store's `message_moved` observe hook, through `learn` here.

## What it does

- `rspamd` check: POSTs the message to `/checkv2` with the SMTP facts as request headers (IP, HELO, sender,
  recipients, queue ID, authenticated user). Findings `action` (`no_action`, `greylist`, `add_header`,
  `rewrite_subject`, `soft_reject`, `reject`, `skipped`, `error`), `score`, `required`, `symbols` (by score).
- Defaults: `action=reject` → 550 5.7.1, `action=soft_reject` and `action=greylist` → 451 4.7.1. When Rspamd is
  unreachable the finding is `action=error` with no verdict (`action=error = tempfail` under `[policy]` makes it
  strict).
- Applies the headers Rspamd asks to add or remove (`milter.add_headers`/`remove_headers`).
- Skips messages above `max_size`.
- `add_header` and `rewrite_subject` file the message in Junk through `@haraka/mailauth`'s `junk` policy.
- `rspamd_learn` (haraka-suite): a move into `\Junk` learns spam; a move out of `\Junk` (not to `\Trash`) learns ham;
  reads the moved messages from the store and POSTs them to `/learnspam` or `/learnham` on the controller.

## Public API

- `rspamdCheck`, `scan(cfg, envelope, body, signal)`, `learn(cfg, kind, body, signal)`.
- `rspamdConfigShape`, `RspamdConfig`, `RspamdAction`, `ScanEnvelope`.

## Configuration

`rspamd.ini`:

| Key | Default |
| --- | --- |
| `[main] url` | `http://127.0.0.1:11333` (normal worker) |
| `[main] controller_url` | `http://127.0.0.1:11334` |
| `[main] password` | unset (controller `Password` header) |
| `[main] timeout` | `30s` |
| `[main] max_size` | `20MB` |
| `[main] headers` | `true` |
| `[main] learn` | `true` |
| `[policy]` | `finding=value` rules over the defaults |

Enable with `config/plugins` lines `rspamd` and (with haraka-suite) `rspamd_learn`.

## Standards

The Rspamd HTTP protocol (`/checkv2`, `/learnspam`, `/learnham`).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/smtp`.
- Used by: `haraka` (built-in plugins), haraka-suite (`rspamd_learn`).

## Tests

```sh
node --test 'plugins/rspamd/test/**/*.test.ts'
node conformance/mailauth/blackbox.ts   # real Rspamd, Redis and ClamAV containers (Docker)
```

## Limits and gaps

- Learning runs per moved message with no batching or retry; a failure is logged at warn.
