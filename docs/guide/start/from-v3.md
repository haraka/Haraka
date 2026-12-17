# Coming from Haraka v3

Haraka v4 runs a v3 install directory as it is: the same `config/`, `plugins/` and `node_modules/`, and the v3 queue.
v4 needs Node 24.22 or later, which v3 runs on too. v3 3.5.5 already requires Node 24 (its npm `engines`), so its
installs have it unless `node -v` is older than 24.22. On v3 3.4 or older, upgrade Node first
([install it](mail-server.md#what-you-need)).

## Run it beside v3 before you move traffic

A global `npm i -g haraka@4` (`haraka@next` until 4.0.0) replaces v3's `haraka` command. `npx` runs v4 without
installing it, so v3 keeps running:

```sh
npx -y haraka@next config check -c /etc/haraka
```

`config check` finds every plugin in `config/plugins` and validates the config files of the configured services and
plugins without starting anything. A v3 setting v4 does not use is a `note:` line naming the reason or its v4
replacement; any other key v4 does not define is an `error:` line (boot only warns). A v3 plugin's own ini has no
schema and is listed as not checked.

## Switch

```sh
sudo npm i -g haraka@next
sudo chown -R haraka: /etc/haraka
sudo -u haraka haraka config check -c /etc/haraka
```

From 4.0.0 the package is `haraka@4`. Make the user v3 switched to (here `haraka`) own the install dir, the queue
dir and the key files, as v3 read them as root before it switched user. `config check` run as that user opens the
key files and checks it can write the install and queue dirs. `haraka -o -c /etc/haraka` lists where each
`config/plugins` line is found: the install's `plugins/`, `node_modules`, or a built-in.

Then run it from a systemd unit as that user, with `ExecStart=/usr/bin/env haraka -c /etc/haraka`
([Run it as a service](mail-server.md#run-it-as-a-service)).

## What stays the same

- v3 plugins, your own and npm `haraka-plugin-*` packages, run unchanged. So do their test suites, on v4's drop-in
  `@haraka/test-fixtures` (or `haraka-test-fixtures`) ([testing README](../../../packages/kernel/testing/README.md)).
- The config files and their keys. v4 reads each v3 key it replaces (`smtp.ini listen`, `connection.ini`,
  `outbound.ini`, `tls.ini`, …).
- The queue directory, delivered in place, and the CLI flags `-l`, `-o`, `-t`, `--qlist`, `--qstat`, `--qunstick`.
  The queue flags go through the admin API: set `http.ini [main] enabled=true`, which a v3 install leaves off, and
  restart Haraka. Run them as the service user, which can read the admin token:
  `sudo -u haraka haraka --qstat -c /etc/haraka`.

## What changes

- A plugin that throws, rejects or times out answers `451` (`421` at connect), so the client retries. v3 carried on
  or crashed. `on_error=continue` on its `config/plugins` line restores v3's behaviour.
- Stricter SMTP: a command line ending in a bare LF gets `500`, unknown MAIL/RCPT parameters get `555`, replies
  carry enhanced status codes.
- Every config file is checked against a schema at start, and any key can come from the environment
  (`HARAKA_SMTP__MAIN__NODES`).
- With `http.ini [main] enabled=true`: Prometheus metrics at `/api/v1/metrics` and the admin API. OpenTelemetry
  traces with `otel` in `config/services` (install `@haraka/otel`).
- v4 does not drop privileges: `smtp.ini [main] user` or `group` refuses the start. Remove them and start Haraka as
  that user, as the systemd unit does (`User=`, and `AmbientCapabilities=CAP_NET_BIND_SERVICE` for port 25). A start
  as root logs a warning.
- `spf`, `dkim`, `arc`, `dmarc`, `dkim_sign` and `rspamd` are built in. An installed `haraka-plugin-<name>` still
  wins over the built-in of that name.
- DKIM: v3 3.5.5 installed haraka-plugin-dkim with itself, and the switch removes that copy. `dkim` in
  `config/plugins` then loads the built-in, which verifies and, with `dkim.ini [sign] enabled=true`, signs relayed
  mail as haraka-plugin-dkim 1.x did: the same `[sign]` keys and key files (`config/dkim/<domain>/private` and
  `selector`, else `config/dkim.private.key`). `config check` opens those files. To keep the npm plugin instead,
  `npm i haraka-plugin-dkim` in the install dir.
- The switch also removes v3's haraka-plugin-syslog. With `syslog` in `config/plugins`, `npm i haraka-plugin-syslog`
  in the install dir.

Every difference, with the config mapping: [Upgrading from Haraka v3](../../../packages/kernel/haraka/v3-to-v4.md).
Each plugin checked against v3, with its result: [v3 plugin parity](../../reference/v3-plugin-parity.md).

## Going back to v3

v3 delivers only its own queue files. Each message v4 queues, and each v3 message it defers, is in v4's format, which
v3 skips: it logs `Unrecognized file in queue folder` and leaves the file there (`find <queue dir> -name 'q4_*'` lists
them). With `smtp.ini [main] nodes` 1 or more, v4 keeps its files in a `p<N>/` subdirectory per worker
(`queue/p0/`), which v3 names as one unrecognized file (`p0`). Drain v4's queue first:

1. Write `config/services` with the one line `outbound` and restart v4. It stops listening for SMTP and keeps
   delivering; senders retry while port 25 is closed.
2. Wait until `haraka --qstat` shows `"items":0`. `haraka --qunstick` retries deferred mail now.
3. Stop v4, delete `config/services`, reinstall v3 (`sudo npm i -g haraka@<your v3 version>`: the switch replaced the
   `haraka` command) and start it. Running both at once can deliver v3's new queue files twice.
   With haraka-suite installed, `sudo npm rm -g haraka-suite` too: it needs v4's `haraka`.

Restoring `smtp.ini [main] user` and `group` is optional: v3 also runs as that user under v4's unit.

## Mailboxes too

`haraka` is the MTA, as v3 was. `haraka-suite` adds mailboxes, IMAP, JMAP, webmail and the admin UI, in a new install
that its `quickstart` writes. It refuses a directory that holds a config, such as the v3 one, so make another. The
`haraka` user exists from v3, so create the directory with `install` in place of
[A mail server in 15 minutes](mail-server.md#install)'s `useradd`:

```sh
sudo npm i -g haraka-suite
sudo install -d -o haraka -g haraka /srv/haraka
sudo -u haraka haraka-suite quickstart example.com --dir /srv/haraka --ip 203.0.113.10
```

Then follow that page from there. The new install takes the same ports, so it replaces the v3 one: point the unit's
`ExecStart` at `haraka-suite -c /srv/haraka`, and carry over the v3 plugins you keep (their `config/plugins` lines,
config files, `plugins/` files and `npm i haraka-plugin-<name>` in `/srv/haraka`). To move mailboxes from Dovecot or
another IMAP server: [Migrating mailboxes](../migrating.md).

## New plugins

v4's native API is typed, has config schemas and an in-process test server: [Writing a plugin](../plugins/writing.md).
