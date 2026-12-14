# Coming from Haraka v3

Haraka v4 runs a v3 install directory as it is: the same `config/`, `plugins/` and `node_modules/`, and the v3 queue.

```sh
sudo npm i -g haraka@4
haraka config check -c /etc/haraka
haraka -c /etc/haraka
```

`config check` finds every plugin in `config/plugins` and validates the config files of the configured services and
plugins without starting anything. A v3 setting v4 does not use is a note naming the reason or its v4 replacement;
any other key v4 does not define is an error (boot only warns). A v3 plugin's own ini has no schema and is listed as
not checked. Run it beside v3 before you move traffic.

## What stays the same

- v3 plugins, your own and npm `haraka-plugin-*` packages, run unchanged. So do their test suites, on v4's drop-in
  `@haraka/test-fixtures` (or `haraka-test-fixtures`) ([testing README](../../../packages/kernel/testing/README.md)).
- The config files and their keys. v4 reads each v3 key it replaces (`smtp.ini listen`, `connection.ini`,
  `outbound.ini`, `tls.ini`, …).
- The queue directory, delivered in place, and the CLI flags `-l`, `-o`, `-t`, `--qlist`, `--qstat`, `--qunstick`.
  The queue flags go through the admin API: set `http.ini [main] enabled=true`, which a v3 install leaves off.

## What changes

- A plugin that throws, rejects or times out answers `451` (`421` at connect), so the client retries. v3 carried on
  or crashed. `on_error=continue` on its `config/plugins` line restores v3's behaviour.
- Stricter SMTP: a command line ending in a bare LF gets `500`, unknown MAIL/RCPT parameters get `555`, replies
  carry enhanced status codes.
- Every config file is checked against a schema at start, and any key can come from the environment
  (`HARAKA_SMTP__MAIN__NODES`).
- With `http.ini [main] enabled=true`: Prometheus metrics at `/api/v1/metrics` and the admin API. OpenTelemetry
  traces with `otel` in `config/services` (install `@haraka/otel`).
- `spf`, `dkim`, `arc`, `dmarc`, `dkim_sign` and `rspamd` are built in. An installed `haraka-plugin-<name>` still
  wins over the built-in of that name.

Every difference, with the config mapping: [Upgrading from Haraka v3](../../../packages/kernel/haraka/v3-to-v4.md).
Each plugin checked against v3, with its result: [v3 plugin parity](../../reference/v3-plugin-parity.md).

## Mailboxes too

`haraka` is the MTA, as v3 was. `haraka-suite` adds mailboxes, IMAP, JMAP, webmail and the admin UI to the same
install ([A mail server in 15 minutes](mail-server.md)). To move mailboxes from Dovecot or another IMAP server:
[Migrating mailboxes](../migrating.md).

## New plugins

v4's native API is typed, has config schemas and an in-process test server: [Writing a plugin](../plugins/writing.md).
