# Haraka v3 → v4 feature parity

What a v3.4.2 operator gets in v4, feature by feature. Each row says one of:

- **runs unchanged**: the v3 code runs on the v4 legacy stage, proven through the real `createServer` path.
- **native**: v4 has its own implementation (named), under the v3 name where config/plugins lists one.
- **missing**: not in v4 yet.

v4 ships v3 master's bundled plugins (15e2522, haraka/Haraka#3755) unmodified (`packages/kernel/haraka/plugins`, less those its README lists as left out), so an unchanged config/plugins finds them.
Native ports under the same names take precedence over the shipped files; a file in the install's own `plugins/` takes
precedence over both. Upgrade notes: [the guide](../../packages/kernel/haraka/v3-to-v4.md).

Tests: `packages/kernel/haraka/test/v3/parity.test.ts` (bundled plugins, TCP sessions against `createServer` with an install root
in the OS temp dir), `packages/kernel/haraka/test/v3/plugin-suites.test.ts` (v3 master's own tests of the shipped files, through
@haraka/v3-test-fixtures), `packages/kernel/haraka/test/plugin-bundled/*.test.ts` (native ports, also through `createServer`), `test/parity/npm-plugins.ts`
(npm plugins, v3 against v4). Of v3's tests, plugin-suites.test.ts does not run `toobusy.js` (it imports toobusy-js, WTFPL)
and four `status` queue tests (they drive v3 outbound's in-memory queues; v4's native `status` reads v4's queue).

## Plugins bundled in Haraka v3 (`plugins/**`)

| v3 plugin | v4 | Proof / notes |
|---|---|---|
| `block_me` | runs unchanged | parity.test.ts: appends to `mail_from.blocklist`, refuses unlisted senders |
| `data.signatures` | runs unchanged | parity.test.ts: 550 on a signature |
| `delay_deny` | runs unchanged | parity.test.ts: an EHLO refusal is held until `rcpt_ok`. Needed the `deny` hook params fix |
| `prevent_credential_leaks` | native `prevent_credential_leaks` | flat-file.test.ts: after AUTH PLAIN or LOGIN, a text part (any transfer encoding, charset, inside an attached message) holding the login and password gets 550. The password stays inside the session (`Session.credentials`); the v3 file, when an install keeps its own copy, still reads `notes.auth_passwd`, which v4 leaves unset |
| `process_title` | runs unchanged | parity.test.ts: `Haraka cn=… msgs=…`, in a worker `Haraka (worker) cn=…` with that worker's counters. `out=` shows the legacy shim's counter, not the v4 queue |
| `profile` | native: notice | Obsolete (`v8-profiler`); use `node --cpu-prof` |
| `rcpt_to.host_list_base` | runs v3's haraka/Haraka#3719 copy | Base of `in_host_list`; `inherits()` finds it in the bundled dir |
| `rcpt_to.in_host_list` | runs v3's haraka/Haraka#3719 copy | parity.test.ts: `host_list` names and `^…$` regexes, `host_list_regex`, relaying local sender, `host_list.anti_spoof`. Core reads the same config/host_list as its domain table |
| `record_envelope_addresses` | runs unchanged | parity.test.ts. As in v3 it must come before the rcpt plugin that answers OK |
| `reseed_rng` | native: notice | Obsolete: `Math.seedrandom` is gone; `node:crypto` needs no reseed |
| `status` | native `status` | bundled.test.ts: `STATUS QUEUE LIST/STATS/INSPECT/DISCARD/PUSH`, `POOL LIST`, local clients only. Same operations: `/api/v1/queue*` |
| `tarpit` | runs unchanged | parity.test.ts: delays the hooks in `tarpit.ini` by `notes.tarpit` |
| `tls` | native: built in | `tls.ini` + `[listener:*] tls=`; the plugin line logs a notice (bundled.test.ts) |
| `toobusy` | native `toobusy` | bundled.test.ts: 421 while the event loop lags past `toobusy.maxlag`. v3's toobusy-js is WTFPL |
| `xclient` | native: built in | bundled.test.ts: XCLIENT from hosts in `config/xclient.hosts` or smtp.ini `[xclient] hosts` |
| `auth/auth_base` | runs as a base | legacy-auth.test.ts: an npm plugin that inherits it (shaped like auth-imap; one with only `get_plain_passwd`) logs in over PLAIN, LOGIN and CRAM-MD5 after TLS; a `get_plain_passwd` 4xx answer gives CRAM-MD5 a 454. v4 runs the exchange and asks the plugin's `check_plain_passwd` / `check_cram_md5_passwd` |
| `auth/flat_file` | native `auth/flat_file` | flat-file.test.ts: `[users]` log in with the `[core] methods` (PLAIN, LOGIN, CRAM-MD5; after TLS unless auth.ini `plaintext_without_tls`), `constrain_sender` (a login without a domain sends only from a local domain). Provides the SASL service, so it replaces `haraka-suite/auth` logins on that server |
| `auth/auth_proxy` | native `auth/auth_proxy` | auth-proxy.test.ts: `user@domain` checked by AUTH against the hosts `auth_proxy.ini [domains]` lists, next host on a connection failure, the local part after a refusal of the full name |
| `auth/auth_bridge` | native `auth/auth_bridge` | auth-proxy.test.ts: every login checked by AUTH against `smtp_bridge.ini` host:port |
| `auth/auth_vpopmaild` | native `auth/auth_vpopmaild` | vpopmaild.test.ts against a stand-in vpopmaild: `slogin`, `[main]` and per-domain sections, `constrain_sender`. CRAM-MD5 through the `sysadmin` account is not ported |
| `queue/deliver` | runs unchanged | parity.test.ts: through the outbound shim into the v4 queue. Redundant: v4 queues relayed mail itself |
| `queue/discard` | runs unchanged | parity.test.ts |
| `queue/lmtp` | native `queue/lmtp` | lmtp.test.ts: each recipient queued for LMTP to its `lmtp.ini` section (or `[main]`, default 127.0.0.1:24), delivered by the outbound service with its retries; as v3 after haraka/Haraka#3716, its `route` hook also sends relayed mail to a host_list domain by LMTP. Unix socket `path` is not supported |
| `queue/qmail-queue` | runs unchanged | parity.test.ts with a stand-in `qmail-queue`: message on fd 0, envelope on fd 1 |
| `queue/quarantine` | runs unchanged | parity.test.ts: `quarantine_path`, sub-directory, `quarantine_action` |
| `queue/smtp_bridge` | **not ported** | It relays with the client's own AUTH password, which v4 does not keep beyond the session. Use outbound.ini `[relay]` with fixed credentials |
| `queue/smtp_forward` | native `queue/smtp_forward` | smtp-forward.test.ts: forward at queue time, downstream reply passed back (5xx reject, 4xx tempfail, unreachable 451); per-domain and per-address routes, `domain_selector`, `check_sender`, `check_recipient` with split-route deferral, `auth_user`/`auth_pass`, `enable_tls`, `[tls]` rejectUnauthorized/no_tls_hosts/force_tls_hosts/minVersion, `one_message_per_rcpt`, `enable_outbound`, `queue.wants`. One connection per transaction (no pool). Relayed mail it leaves to outbound (`enable_outbound=false`) goes to its route through the outbound `get_mx` hook, as v3 |
| `queue/smtp_proxy` | native `queue/smtp_proxy` | smtp-proxy.test.ts: downstream opened at MAIL, verdicts on MAIL, RCPT (rcpt_ok), DATA and after the message; RSET, every other transaction reset (EHLO, HELO, a refusal; v3 #3693), QUIT and disconnect close it; `enable_outbound` |
| `queue/test` | runs unchanged | parity.test.ts |

## Plugins installed with v3 (`optionalDependencies` of Haraka 3.4.2)

Differential run: each plugin with its default config, followed by `rcpt_to.in_host_list` and a capture queue
plugin, one SMTP transaction (EHLO, MAIL, RCPT, DATA with a MIME attachment, QUIT), the same install root for v3.4.2
and for the v4 CLI. No backing services run (no Redis, spamd, clamd; DNS lookups are live), so the run shows that
each plugin loads, survives a transaction and decides as v3 does when its service is absent. Codes compared; texts
differ by design (enhanced status codes, no queue id in the 250). Re-run: `node test/parity/npm-plugins.ts
<npm-root>`; results in `.work/parity-npm-plugins.json`.

| Plugin | v4 runs | v3 codes | v4 codes | Result | Notes |
|---|---|---|---|---|---|
| `access` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `aliases` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `asn` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `attachment` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `bounce` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `clamd` | legacy | 220 250 250 250 354 450 221 | 220 250 250 250 354 450 221 | same | clamd not running: both answer 450 (v4 also has native `clamav`) |
| `dcc` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 451 221 | **differs** | dccifd not configured: the plugin throws. v3 logs and accepts; v4 answers 451 (crash → 4xx, 00 §9.1). `dcc on_error=continue` restores v3 |
| `dkim` | native dkim | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | v4 runs native `dkim` (verify only). v3 `dkim` also signed: list `dkim_sign` for signing |
| `dns-list` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `early_talker` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `fcrdns` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `geoip` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `greylist` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `headers` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `helo.checks` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `karma` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `known-senders` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | fixed here: `next(null, null, x)` was taken as a crash |
| `limit` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | outbound hooks (`send_email` DELAY, decrements) checked through outbound: `test/parity/outbound-hooks.ts` |
| `mail_from.is_resolvable` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `messagesniffer` | legacy | 220 250 250 250 354 <cl <cl | 220 250 250 250 354 <cl <cl | same | no SNF server: an uncaught exception ends the process in v3 and v4 alike |
| `qmail-deliverable` | legacy | 220 250 250 450 221 | 220 250 250 450 221 | same | no qmail-deliverabled: both answer 450; with a qmail-deliverabled stand-in, its LMTP `get_mx` route delivers through outbound: `test/parity/outbound-hooks.ts` |
| `relay` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | `force_routing` (`get_mx`) delivers through outbound: `test/parity/outbound-hooks.ts` |
| `rspamd` | native rspamd | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | v4 runs native `rspamd` |
| `spamassassin` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | fixed here: `message_stream.unpipe` was missing and killed the process |
| `spf` | native spf | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | v4 runs native `spf` (findings + policy) |
| `syslog` | legacy | — | — | same (fails in both) | native addon (`modern-syslog`) not built (`--ignore-scripts`); fails to load in both. `npm i haraka@4` installs it no longer (that install script compiles where no prebuild ships): `npm install haraka-plugin-syslog` in the install directory |
| `uribl` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |

Outbound-hook plugins (`relay`, `recipient-routes`, `qmail-deliverable`, `limit`, `outbound-rate-limit`, `vmta`,
`elasticsearch`) delivered end to end through v4 outbound (`test/parity/outbound-hooks.ts`). All
but `elasticsearch` behave as in v3; it registers its hooks after `register()` returns, which v4 does not see.

`on_error=continue` on the config/plugins line gives a v3 plugin v3's crash behaviour back: checked for `dcc` (250) and
for `accounting-files`, whose `init_master` crash then no longer stops the boot.

## Third-party npm plugins (top downloads, scratch/compat-surface)

Same harness. WildDuck plugins are EUPL and were not run (clean-room rule).

| Plugin | v4 runs | v3 codes | v4 codes | Result | Notes |
|---|---|---|---|---|---|
| `@tao.dong/haraka-plugin-duotail` | legacy | — | — | same (fails in both) | needs Kafka settings; refuses to start in both |
| `haraka-plugin-arc` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-mongodb` | legacy | — | — | same (fails in both) | native addon not built; fails to load in both |
| `@ohos-ports/haraka-plugin-syslog` | legacy | — | — | same (fails in both) | native addon not built; fails to load in both |
| `@ohos-ports/haraka-plugin-attachment` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-pinehub` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same | no upload URL configured: logs an error in both, mail accepted |
| `@mailprotector/haraka-plugin-s3-fetch` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `@mailprotector/haraka-plugin-prometheus` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-geoip-lite` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-zone-eu-rspamd` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `@mailprotector/haraka-plugin-secrets-manager` | legacy | 220 250 250 250 354 250 221 | — | **differs** | its `init_master` throws without config. v3 logs and runs; v4 stops at boot (an `init_*` crash stops startup) |
| `haraka-plugin-opentelemetry` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `@mailprotector/haraka-plugin-queue-rails` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 451 221 | **differs** | calls `mail_from.address()` (address-rfc2821 API) in `queue`: throws in both; v3 continues to the next queue plugin, v4 answers 451 |
| `haraka-plugin-opendkim` | legacy | — | — | same (fails in both) | native addon not built; fails to load in both |
| `haraka-plugin-accounting-files` | legacy | 220 250 250 250 354 250 221 | — | **differs** | `init_master` throws (`cfg.hasOwnProperty`): v3 logs and runs; v4 stops at boot |
| `haraka-plugin-resque` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-access-auth` | legacy | 220 250 250 250 354 250 221 | 220 250 550 221 | **differs** | calls `mail_from.address()`: throws in v3.4.2 (address is a property); v4 gives it the old address shape (02 §5.4), so it runs and enforces its rule (550) |
| `haraka-plugin-amqp_reporting` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-domain-aliases-etcd-config` | legacy | — | — | same (fails in both) | requires a sibling `haraka-necessary-helper-plugins` checkout; fails in both |
| `@mailprotector/haraka-plugin-rcpt-to-accept-all` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-ldap-authn` | legacy | 220 250 250 250 354 250 221 | 220 250 250 250 354 250 221 | same |  |
| `haraka-plugin-host-list-check-etcd` | legacy | — | — | same (fails in both) | requires a sibling `haraka-necessary-helper-plugins` checkout; fails in both |

Summary: of 22 third-party plugins, 12 behave as in v3, 6 fail in both for reasons outside Haraka (native addons not
built, missing sibling checkouts, required config), 1 runs better in v4 (`access-auth`), and 3 differ by the v4 crash
policy (a plugin crash answers 4xx; an `init_*` crash stops the boot). All 27 bundled org plugins behave as in v3 except
`dcc` (crash policy).

## Core features

| v3 feature | v4 | Notes |
|---|---|---|
| `haraka -c <dir>` | same | `<dir>/config` when present (v3 layout) |
| Renamed plugin names (`dnsbl`, `max_unrecognized_commands`, `data.headers`, … in v3 plugins.js `deprecated`) | same | renamed.test.ts, parity.test.ts: loaded under the new name with v3's notice, unless the install has its own plugin of the old name. `dkim_sign` stays the native v4 signer; `dkim_verify` loads the native `dkim` check |
| smtp.ini `listen`, `port`, `listen_host`, `smtps_port` | same | units.test.ts: read when smtp.ini has no `[listener:*]` section; listeners `smtp`, `smtp-2`, …, implicit TLS on `smtps_port` |
| `-v`, `-h` | same | |
| `-i`/`--install <dir>` | native: `haraka quickstart <domain> --dir` | Writes a whole-suite install (directory, DKIM, TLS) |
| `-f`/`--force` | `haraka quickstart --force` | |
| `-l`/`--list` | same | v3-cli.test.ts: built-in natives, the shipped v3 plugins, the install's `plugins/` and `node_modules/haraka-plugin-*` |
| `-p`/`--plugin <name>` | same (native default + `--legacy`) | cli-plugin.test.ts: scaffolds a v4 TypeScript `definePlugin` (or `defineCheck` with `--check`), `node:test` test and `<root>/docs/plugins/<name>.md`; `--legacy` writes a v3 JS plugin; refuses overwrite unless `--force` |
| `-o`/`--order` | same, per plugin | v3-cli.test.ts: config/plugins in order, where each was found (built-in, file, package, shipped v3) and its hooks. v3 printed per hook |
| `-t <plugin>` (`--ip`, `--helo`, `--envfrom`, `--message`, `--dump-mime`, …) | same | cli-test.test.ts: runs one plugin, a list, or `all` in-process through `createServer`/`inject` (native and legacy); `--ip`, `--helo`, `--ehlo`, `--envfrom`, `--envrcpt`, `--message` (file or `-`), `--set-relay`, `--skip-deny`, `--skip-plugins`, `--dump-mime`, `--dump-stream`, `--configs`/`-c`, `--showformat`/`--json` |
| `--qlist`, `--qstat`, `--qunstick [domain]` | same, through the admin API | v3-cli.test.ts against a running server (`http.ini` host, port, `[admin] token`). `--qstat` prints the v4 stats object |
| STATUS SMTP verb | native `status` plugin | See above |
| INTERNALCMD | **missing** (not planned) | v3 ran any master `Server` method named over SMTP. Use signals and the admin API |
| SIGINT, SIGTERM | graceful drain | v3 drained on SIGINT, and on SIGTERM only as pid 1 |
| SIGHUP | **changed**: reloads config | v3 flushed the temp-fail queue; v4: `POST /api/v1/queue/retry` |
| SIGUSR2 | same with `nodes` > 0 | cli.test.ts: each worker drains and is replaced in turn. With `nodes=0` it is logged and ignored (v3 too) |
| `http.ini` + express (`init_http`, `init_wss`, `server.http.app`) | native: the shared HTTP listener, `HttpMount`, admin routes extension point | Legacy plugins that use `server.http.app` (express) do not get one. Gap |
| `plugin_timeout`, `<name>.timeout` | same for legacy plugins | Native plugins: `timeout_ms=` on the config/plugins line; the phase deadline is smtp.ini `plugin_timeout` |
| Outbound queue directory | same | The FS queue store reads a v3 queue in place |
