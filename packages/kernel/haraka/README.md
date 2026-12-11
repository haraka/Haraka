# haraka

The Haraka v4 mail server (MTA): the `haraka` CLI daemon, the `createServer()` library entry, and the plugin-author
entry point (`import { definePlugin, reject } from 'haraka'`). It composes the services into one server process (or a
supervisor plus `nodes` workers) and runs the SMTP session itself. The mailbox suite (store, local delivery, IMAP,
POP3, JMAP, DAV, webmail, admin UI) is [haraka-suite](../suite/README.md), which extends this package.

## What it does

- `createServer(options)`: loads config (a directory with watching, or plain objects in library mode), `log.ini`, the
  service registry (injected services, metrics, DNS, clock, the queue store), plugins (native by value or by name,
  v3 plain and npm plugins through `haraka/v3`), native `setup()`, the kernel over `HarakaHooks`,
  `init_master`/`init_child`, then the services listed in `config/services`, in order. A plugin's config is its
  definition's file through its schema plus the ini's `[policy]` rules (`pluginConfig` in `src/plugin-config.ts`);
  `followConfig` keeps a kernel binding on the file's latest snapshot.
- Built-in services: `smtp` (the SMTP listeners), `outbound` (`@haraka/outbound`) and `suppression`
  (`@haraka/suppression`: per-tenant suppression lists, checked at RCPT of relayed mail); an extension adds its own
  (haraka-suite: `store`, `deliver`). Any other `config/services` line names a package whose `service` (or default)
  export is a `ServiceFactory`. A line naming `store` or `deliver` without haraka-suite, or a package that is not
  installed, fails the boot: `config/services names store, a haraka-suite service: install haraka-suite and run the
haraka command (npx haraka), not src/cli.ts`. So do a suite plugin in `config/plugins` (`junk_classify`, `imip`,
  `rspamd_learn`) that the install does not provide itself, and a suite command (`haraka auth`, `blob`, `store`, `mcp`, `quickstart`): `src/cli.ts` is the MTA
  alone (`src/suite-names.ts` lists the names).
- Extensions (`HarakaExtension`, `haraka/extension`): a package passes itself to `createServer({ extensions })` and the
  CLI's `main(argv, io, extensions)` to add service factories by `config/services` name, hook-table entries, built-in
  plugins (imported only when `config/plugins` names them), CLI subcommands and a step the supervisor runs before its
  workers. haraka imports no extension; its `haraka` bin (`src/bin.ts`) hands over to haraka-suite's CLI when Node
  resolves `haraka-suite` from it: in a project that has it, and globally when haraka-suite is installed beside it.
- SMTP session over `@haraka/smtp`, `haraka/wire` and the kernel: connect_init → lookup_rdns (a name that is not a host name is `Unknown`) → connect → banner,
  HELO/EHLO (on ports 587 and 465 a name that is not a host name or address becomes the client's address literal,
  as v3 #3724) and `capabilities`, MAIL, RCPT, rcpt_ok, DATA/BDAT, data_post, `queue`/`queue_outbound` (default: enqueue
  local recipients as class `local`, others as `remote`), queue_ok, RSET, NOOP, VRFY, QUIT, `unrecognized_command`,
  STARTTLS, AUTH through `saslServiceRef` and the `auth` hook (only after TLS unless auth.ini `[main]
  plaintext_without_tls`, which the server provides to every auth plugin as `authPolicyRef`), submission `auth=required`, XCLIENT from trusted peers,
  PROXY v1/v2, implicit TLS, SRS bounce reversal, the ban check at connect (421 4.7.0).
- Alias targets, as v3's haraka/Haraka#3710: a `rcpt` accept with `targets` (v3: `next(OK, [Address, ...])`) accepts
  the recipient as those addresses, each checked by the `rcpt` hooks; at most `connection.ini [max] rcpt_targets` (5)
  per recipient, nested aliases counted, else 451.
- Suppression: with the `suppression` service, a relaying session's recipient on the tenant's suppression list (its
  address, or its domain) gets `550 5.7.1 <addr> is on the suppression list (<reason>)`, or with suppression.ini
  `action = drop` is accepted and left out of the delivery. A list that cannot be read answers 451 4.3.0. Inbound mail is
  not checked.
- Reply mapping: v3 verdicts through `@haraka/smtp`'s v3 reply table, native decisions with their own codes.
- Compat `Connection`/`Transaction` as a view over the v4 session for v3 plugins (shared notes and results, the v3
  header API and `message_stream`), and `outbound.send_email` for v3 plugins into the v4 queue.
- The domain table (`domainTableRef`): the directory's domains (`directoryServiceRef`, provided by haraka-suite's
  `@haraka/auth`), else config/host_list (a `^…$` entry is a regex; host_list_regex is deprecated) and `smtp.ini [main]
  host_list`, reloaded on change. Relay rules follow it; authenticated sessions relay. Without the suite, local mail
  goes to a `queue` plugin (LMTP, `smtp_forward`) or gets 451, as in v3, and relayed mail to a local domain goes to
  outbound, where a `route` hook (queue/lmtp) delivers it.
- Backscatter rule: on sessions that do not relay, RCPT to a local address is refused when the
  delivery step's check (`haraka/queue` `recipientCheckRef`, provided by haraka-suite's `deliver`) says delivery would refuse it (disabled mailbox, alias loop, full
  mailbox), and the end of DATA of a one-recipient local message is refused for the message size against the quota and
  the recipient's Sieve `reject`/`ereject`. After data_post the sender verdict (`sender_auth` note: authenticated,
  relaying, SPF pass or aligned DKIM pass) goes into the transaction notes; for an unverified sender `NOTIFY=SUCCESS`
  is removed and `RET=FULL` becomes `HDRS`. A bounce to an SRS address made for an unverified sender is refused (550
  5.7.1) unless `outbound.ini [dsn] unverified = send`.
- Submission sender check (`haraka/core/submission` `checkSubmission`, the rule JMAP uses): on listeners with
  `sender_check`, an authenticated session's MAIL FROM, From and Sender must be its own addresses or those of accounts
  it holds a send right for (550 5.7.1, the send rights through `sendRightsRef`, which haraka-suite's store provides);
  sending on behalf adds `Sender:` naming the user when absent.
- Adds Received and Authentication-Results headers; every session line carries `[conn]`/`[conn.n]`.
- The shared HTTP(S) listener: WHATWG Request/Response, longest-prefix mounts, WebSocket upgrades, the operator token
  for `operator` mounts.
- Admin API core under `/api/v1`: `livez`, `readyz`, `metrics` (Prometheus; with `nodes` > 0 the supervisor aggregates snapshots across all ready workers over IPC so scrapes see server-wide totals even under SO_REUSEPORT; every metric is listed in docs/METRICS.md), `explain/:id`, `queue`, `queue/stats`,
  `queue/:id` (get, delete), `queue/retry`, `queue/suspend`, `queue/resume`, `queue/rebind`, `queue/bounce`,
  `queue/summary`, `outbound/shaping` (and its `overrides`),
  `outbound/sources/:name/quarantine` (`@haraka/outbound` README); more routes through `adminRoutesExtensionPoint`.
  Each change is audited: an `[admin]` log line `admin <who> <action> <what> -> <items>` (`who`: `token` or the
  operator's sign-in) and `admin_actions_total{action}`.
- Bulk queue routes: `GET queue/summary?by=site|domain|tenant|campaign|pool` (counts by state, oldest item, next
  attempt; a page of up to 500 groups from the store's own aggregate; `site` folds up to 10 000 domains into MX
  sites, looking up those outbound has not resolved yet through its site cache (16 at a time), and says `truncated`; `categories=1` adds
  each group's deferred recipients by failure category). Writes take the selectors `site`, `domain`, `tenant`,
  `campaign`, `pool` (`class`), and retry, rebind and bounce also `category` (items with a deferred recipient of that
  failure category): `queue/retry` (query string), `queue/suspend`
  and `queue/resume` (one of site, domain, campaign (one tenant's, or without `tenant` every tenant's) or pool; `until` ms or null; a site is a
  `suspend_site` shaping override of at most 30 days; a site action takes the domains the site view shows), `queue/rebind` (`to`: a pool, or null) and `queue/bounce`
  (`reason`, one line of 1 to 512 characters). Rebind and bounce refuse a request without a selector. Each answers
  the number of items it matched.
- Supervisor for `nodes` > 0: SO_REUSEPORT workers on Linux, cluster round-robin elsewhere, restart with backoff,
  SIGTERM drain, SIGHUP reload (held for a starting worker until it reports ready), SIGUSR2 rolling restart. Every TCP
  listener (the protocol listeners and the shared HTTP listener) binds through `haraka/wire` `listenTcp`, so each
  worker binds every port. An extension's `beforeWorkers` step runs in the supervisor (haraka-suite: the shared store
  processes). Each worker's FS queue is a partition: it leases and watches
  only the items whose id hashes to it (`haraka/queue` `partition`). A `QUEUE_HINT` a worker sends (`hintQueue`) goes
  to every worker's queue store. Workers run with `--max-semi-space-size=8` unless the operator's flags or
  `NODE_OPTIONS` set it.
- Sizing `nodes`: each worker holds its own V8 heap, loaded modules, SQLite page cache and connection pools (about
  85 MB at rest). For bulk sending on the SQLite queue, 2 to 4 workers deliver as fast as one per CPU with less CPU
  per message: every worker shares the file's one write lock, and with traffic shaping a site's connections go to
  workers 4 at a time, so workers beyond that only wait for the lock.
- Crash containment: a plugin crash is a 4xx; an unhandled rejection is logged at crit and counted
  (`haraka_unhandled_rejections_total`); an uncaught exception exits for the supervisor to restart.
- Drain order: protocol services drain beside their listeners (SMTP 421, IMAP/ManageSieve BYE), the rest in reverse
  start order.
- Built-in native plugins, loaded when `config/plugins` names them: `dkim_sign`, the `@haraka/mailauth` checks,
  `rspamd`, `clamav`, `milter`, `policy`, `mtahooks`, and `@haraka/plugin-bundled`; haraka-suite adds `junk_classify`,
  `imip` and `rspamd_learn`. `@haraka/mailauth` is imported only when one of its plugins is named.

## Public API

- `createServer(options)` → `Server` (`listen`, `listeners`, `http`, `services`, `inject`, `reload`, `health`,
  `explain`, `drain`, `close`). Options: `config`, `plugins`, `external`, `services`, `env`, `log`, `queue`,
  `extensions`, `signal` (haraka-suite's `createServer` adds `store`).
- Plugin authoring: `definePlugin`, `defineCheck`, `definePolicy` bound to `HarakaHooks`/`HarakaNeeds` (config as a
  bare shape or any Standard Schema), `schema`, and everything from `haraka/core` re-exported. A plugin file in the install's
  `plugins/` imports them from `haraka`; without a `haraka` of its own in `node_modules` (a global install) that import
  resolves to the running server's package.
- Service contract (`service.ts`): `ServiceFactory`, `ServiceContext`, `HarakaService`, `TcpMount`, `ListenSpec`,
  `HttpMount`, `HttpClient`, `ServiceHealth`. The shared HTTP listener bounds every request body: `HttpMount.maxBodyBytes`
  (default 1 MiB, `DEFAULT_MAX_BODY` in `http.ts`); above it the client gets 413. The longest matching prefix wins, the
  earlier mount of equally long ones; an `HttpMount.exact` mount matches only its own path (the webmail's `/`), a mount
  with `HttpMount.hosts` only requests for those Host names. An `HttpMount.plain` mount (ACME HTTP-01) is also served
  on the plain-HTTP redirect listener, which answers every other request with a 301 to https. A client that leaves mid-response cancels the body stream.
  `ServiceContext.ownHost` tells whether a request's host is one of the server's names (config/me, a mount's `hosts`,
  a name on the certificate it presents for that host); JMAP and MCP build their absolute URLs on such a request's
  own origin.
- `httpDispatchRef` (`haraka.http`, `HttpDispatch`): a request through the shared listener's routing and credential
  checks without a socket (the MCP operator tools call the admin API with it).
- Seams the suite provides: `operatorAuthRef` (a web sign-in with the `operator` role for the admin API) and
  `sendRightsRef` (send rights for the sender check).
- `haraka/config`: the shapes and schemas of the core config files (smtp.ini, tls.ini, http.ini, …).
- `adminRoutesExtensionPoint`, `AdminRoute`; `systemResolver`, and the types `CreateServerOptions`, `Server`,
  `HealthReport`, `Explanation`, `InjectedConnection`, `HarakaHooks`, `HarakaNeeds`.
- CLI (`src/cli.ts`; bin `haraka` is `src/bin.ts`, which runs haraka-suite's CLI when installed):

```
haraka -c <dir>                 run the server (config in <dir>/config, else <dir>; a missing <dir> is an error)
haraka -i <dir> [-f]            write an install directory with the default config; keeps the files there (-f: README, package.json too)
haraka --version                the version of haraka (and of haraka-suite when it runs)
haraka config check [-c <dir>]  resolve config/services and config/plugins as boot does, and validate their config files (a missing directory, or one without config files, fails)
haraka explain <id> [-c <dir>]  every decision and change for a transaction or queue id
haraka -l | -o | -p <name> | -t <plugin|all> | --qlist | --qstat | --qunstick [domain]   v3 compatibility
```

haraka-suite adds `haraka mcp`, `auth`, `blob`, `store verify` and `quickstart`.

A command's stdout carries only what it prints, so JSON output (`--qstat`, `explain`, `-t --json`, `auth`, `mcp`)
parses: the bins send `console` output of libraries (`@haraka/tld`, `@haraka/email-message` log at import) to stderr.
The server (`-c <dir>` alone) keeps `console.log` on stdout, as v3 did.

## Configuration

| File                         | Keys (defaults)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/services`            | service list in start order; default `smtp` and `outbound` (v3's pair; library mode: `smtp`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config/plugins`             | plugin list with scopes (see `haraka/core`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config/me`                  | server name; default the host name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `smtp.ini [main]`            | `nodes` (`0`; N or `cpus`), `drain_timeout` (30s), `max_message_bytes` (25MB), `max_message_memory` (512MB: in-memory bodies of all SMTP sessions of a process; past it a body moves to its spool file, or with spooling off gets 452 4.3.1), `max_received` (100), `max_recipients` (1000 per transaction, then 452 4.5.3; 0 no limit), `banner`, `host_list`, `plugin_timeout` (30s; the deadline of plugins without their own `timeout_ms=` or v3 `<name>.timeout`; v3's `config/plugin_timeout` when unset), `bare_lf` (`reject`; `normalise`), `max_errors` (10), `early_talker_delay` (0ms), `idle_timeout` (5m), `explain_keep` (10000); each read from its v3 key when unset (v3-to-v4.md, Config mapping); v3's `listen`, `port`, `listen_host`, `smtps_port` when no listener section exists (ports 587 and 465 get `auth = required`, as v3 required it there; no `sender_check`)                                                                                                                                                                                                                                                                                                                                 |
| `smtp.ini [listener:<name>]` | `host` (`0.0.0.0`; a comma-separated list binds each address on one port), `port`, `tls` (`starttls`; `none`, `implicit`), `auth` (`optional`; `none`, `required`: MAIL needs AUTH, or relaying granted by a plugin, RFC 6409 §4.3), `sender_check` (unset: on when `auth = required`), `proxy` (false), `proxy_trusted`, `max_connections` (2000; 0 no cap), `max_connections_per_ip` (100, IPv6 by /64; 0 no cap; over it: 421); default one `smtp` listener on 25                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `smtp.ini [headers]`         | `add_received` (true), `clean_auth_results` (true)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `smtp.ini [xclient]`         | `hosts` (CIDRs); also v3's `config/xclient.hosts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `connection.ini [main]`      | v3's `spool_after` (25 MiB; -1 never): past it a body moves to a spool file, encrypted (AES-256-GCM, a key per transaction held only in memory) and unlinked as soon as it is open; `spool_dir` (the OS temp directory; also where LMTP-in spools and deliver copies a body it cannot re-read). While the spool is more than 1 MiB behind the client, the session stops reading its socket; a spool write failure gets 452 4.3.1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `connection.ini` (v3)        | `[max] line_length` (512; 512 to 65536: longer command lines get 421 and a close), `data_line_length` (1000, the CRLF included and a stuffed dot not counted: longer DATA lines are wrapped), `rcpt_targets` (5: alias targets per recipient, 0 off), `[message] helo`, `close` (the EHLO and QUIT texts), `[uuid] banner_chars` (0: characters of the session id after the banner); `[max] bytes`, `[message] greeting[]` and `[headers]` `add_received`, `clean_auth_results`, `max_received`, `show_version` stand for the smtp.ini keys they map to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tls.ini [main]`             | `key` (`tls_key.pem`), `cert` (`tls_cert.pem`), `min_version` (`TLSv1.2`), `ocsp_stapling` (false: staple the OCSP response of a certificate that names a responder, on every TLS listener and HTTPS; v3 `requestOCSP`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `http.ini`                   | `[main] enabled` (true; false in a v3 install, a daemon without `config/services`), `host` (`127.0.0.1`; a list as for listeners), `port` (8080), `tls` (false; with true the CLI connects over https to the listener, checking its certificate for `config/me` against the system roots and tls.ini `cert`), `access_log` (false: one line per request under its connection id), `max_connections` (2000), `max_connections_per_ip` (500, IPv6 by /64; over it the connection is closed; trusted proxies are exempt), `trusted_proxies` (empty: proxy headers ignored; CIDRs of reverse proxies whose header names the client, read right to left, one hop per trusted proxy: auth throttling, bans, rate limits, logs and the TLS state use that client), `proxy_header` (`x-forwarded-for` with `X-Forwarded-Proto`, or `forwarded`, RFC 7239; the other is ignored); request bodies above a mount's `maxBodyBytes` (1 MiB default) get 413; `[admin] token` (empty: the daemon keeps one in `<root>/admin.token`, mode 0600, made at first start; the CLI reads it; library mode makes one per process, `Server.adminToken`); every response carries `nosniff` and `X-Frame-Options: DENY` unless the mount sets its own |
| `http.ini [static]`          | a static website (`static-site.ts`), every key reloads: `root` (empty: none; relative to the install root; resolved per request, so renaming a new symlink over it deploys atomically; v3 `[main] docroot` when unset), `prefix` (`/`: it takes the bare address from the webmail's redirect, longer prefixes keep their mounts), `hosts` (empty: every host; else only these Host names, the others keep the other mounts), `canonical_host` (one of `hosts`; the others get 301 to it), `immutable` (`/_nuxt/,!/_nuxt/builds/`: path prefixes cached a year, `!` excludes), `max_age` (`1m`, everything else), `csp` (Nuxt-ready default with `'unsafe-inline'` and `'wasm-unsafe-eval'`; empty: none), `hsts` (`365d` on TLS requests; 0: none), `compress` (true), `compress_min` (`1KB`). Serves `x`, `x/index.html`, `x.html`; the site's `404.html` with 404; `.br`/`.gz` beside a file by Accept-Encoding, else on-the-fly brotli/gzip for text; ETag, Last-Modified, 304; HEAD; one byte range; never a path outside the root (symlinks resolved) or a dotfile outside `/.well-known/`                                                                                                                              |
| `http.ini [redirect]`        | a plain-HTTP listener on `[main] host`, read at start: `enabled` (unset: on when `[static] root` is set and `[main] tls` is on), `port` (80). Every request gets a 301 to https on `[main] port` (same host, path and query; the site's `canonical_host` applied), except `HttpMount.plain` mounts (ACME HTTP-01), which it serves. It provides `plainHttpRef`, so onboard opens no `[acme] listen` responder; `Server.httpRedirect` is its address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `queue.ini [main]`           | `store` (`fs`; `sqlite`: `haraka/queue-sqlite`; `postgres`: `@haraka/postgres`, installed beside haraka; both warn at start when the file queue `dir` still holds mail), `dir` (`queue`: the file queue), `fsync` (true; false logs a warning at start, docs/guide Durability)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `queue.ini [sqlite]`         | `dir` (`queue-sqlite`: `queue.sqlite` and the bodies)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `queue.ini [postgres]`       | `url` (required for `store = postgres`), `schema` (`haraka_queue`), `pool` (10 connections per process), `shared` (false; true: several hosts lease from the queue, and `[bodies]` must be S3 or a shared mount, else it refuses to start)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `queue.ini [bodies]`         | The bodies of `store = postgres`: `store` (`fs`; `s3`: `haraka/blob-s3`), `dir` (`queue-postgres`), `shared` (false; true: `dir` is a filesystem every host mounts), `endpoint`, `bucket`, `region`, `prefix`, `access_key_id`, `secret_access_key`, `path_style`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `otel.ini`                   | Only read by the opt-in `@haraka/otel` service (`config/services`; docs/METRICS.md lists the native metrics): `[main] sample_ratio` (1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `log.ini [main]`             | `level` (`info`), `format` (`text`; `json`, `logfmt`; v3's `default` is `text`; v3 values in any case), `timestamps` (false; text lines start with the ISO time)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Keys loaded through a schema can be overridden by `HARAKA_<FILE>__<SECTION>__<KEY>` (daemon; library mode with
`env: true`). `[listener:*]` sections and `config/services`, `plugins`, `me` are read raw. Every service's
`[listener:<name>]` (imap, pop3, managesieve, lmtp, ...) takes `host`, `port`, `tls`, `proxy_trusted`, `protocol`,
`max_connections` (2000) and `max_connections_per_ip` (100, IPv6 by /64); over a cap the protocol's refusal is sent.

`src/config-files.ts` lists every config file and the shapes that define its keys (the config reference,
docs/reference/generated/config.md, is made from it). A section or key none of a file's shapes defines is a warning
at start, logged once, and an error in `config check`; a `<name>` section in the reference takes any name. A v3 key
v4 does not use (the reference lists them) is a note in `config check` and one info line per file at start. `config
check` validates the files the services in `config/services` and the plugins in `config/plugins` read, and lists the
files it cannot check: those without a schema (a v3 plugin's own ini), and those nothing configured reads.

## Standards

RFC 5321 and the SMTP extensions of `@haraka/smtp`; RFC 6409 (submission, `auth=required`), RFC 8314 (implicit
TLS), RFC 4954 (AUTH), RFC 8601 (Authentication-Results), Postfix XCLIENT, the PROXY protocol, RFC 6455 upgrades on the
HTTP listener.

## Depends on / used by

- Depends on: `@haraka/config`, `smtp`, `message-index` (the MIME parser), `sasl`,
  `outbound`, `ban`, `mailauth`, `rspamd`, `clamav`, `external`, `plugin-bundled`, `shaping-cluster` (loaded only for `outbound.ini [shaping]
  backend = redis`); `@haraka/postgres` when installed (an optional peer, loaded only for a Postgres store or backend);
  the 2.x line of v3's libraries: `@haraka/constants`, `@haraka/net-utils`,
  `@haraka/notes`, `@haraka/results`, `@haraka/utils`. No package of the suite (`test/package-split.test.ts`).
- Used by: haraka-suite; every service package imports its service types (`imap`, `pop3`, `managesieve`, `jmap`,
  `dav`, `webmail`, `outbound`, `autoconfig`, `onboard`, `admin-ui`, `bundle`).

## Tests

```sh
node --test 'packages/kernel/haraka/test/**/*.test.ts'
npm run conformance:server-crash   # plugin crashes against the real CLI process
npm run bench:v4                   # v4/v3 ratios against Haraka v3.4.2 (bench/v3)
npm run dev:suite                  # run examples/suite (haraka-suite)
```

## Limits and gaps

- `body_filter` and `rcpt_rewrite` are declared hooks the session does not run yet,
  and v3's parsed `transaction.body` and attachment hooks are not wired for v3 plugins.
- The cross-plugin legacy `deny` detour does not run (each v3 plugin is its own kernel entry).
- With `nodes` > 0 each worker runs its own KV and bans (metrics are aggregated across ready workers by the supervisor over IPC), and forks its own FTS5 process to answer searches;
  with store-sqlite, `search = fts5` and the `in-process` notifier the supervisor does the indexing (one FTS5
  process, kicked by the notifier hub).
- A plain v3 plugin's `server` global is one object per process.

Details: [v3-to-v4.md](v3-to-v4.md) (upgrading from v3), [internals-v3-to-v4.md](internals-v3-to-v4.md) (v3 code → v4 code).

## Core: kernel, definitions and contexts (`haraka/core`)

The hook kernel and the shared types of Haraka v4. It has no dependencies and runs inside every process that runs
plugins: the server process (SMTP, IMAP, the other protocols) and any embedder of `createServer()`.

### What it does

- Runs hook chains (`createKernel`) over a composed hook map in six kinds: `decide`, `provide`, `transform`, `check`
  (parallel inside a decide phase, findings mapped to decisions by policy), `lifecycle` and `observe`.
- Flattens chains per scope (server → listener → tenant → sender → domain → account): listener chains at boot, other
  scopes on first use, shared by scope key.
- Stays synchronous until a handler returns a promise; one deadline timer per phase (default 30 s), re-armed for a
  plugin with its own `timeout_ms`, which is that plugin's deadline even past the phase's.
- Applies `on_error` (binding > definition > default `tempfail`): a throw, rejection, timeout or invalid return becomes
  451 4.3.0 (421 4.3.0 and a disconnect where the hook closes), logged at crit, counted in `plugin_errors_total`, and
  published on the `haraka:plugin:error` diagnostics channel. `continue` logs and moves on.
- Records `decidedBy` (plugin, hook, kind, scope, reason, rule, findings) on every decision.
- Publishes `haraka:hook` timings, `haraka:decision`, `haraka:plugin:error` and, for checks, `haraka:check` (the findings,
  or why the check was skipped); `DiagnosticChannels` types the messages and `publishDiagnostic(name, message)` is the
  publisher every package shares (docs/METRICS.md).
- Resolves check `needs` from the session and transaction (`remote.ip`, `helo`, `tls`, `auth`, `envelope.mailFrom`,
  `envelope.rcpts`, `headers`, `body`); a missing need skips the check.
- Runs the deny chain once per refusal (SMTP `deny`); an `accept` from it resumes the chain.
- Aborts `ctx.signal` on handler timeout, phase end, disconnect (`kernel.abort(session)`) and drain.
- Parses `config/plugins` (v3 lines plus `[listener:]`, `[tenant:]`, `[sender:]`, `[domain:]`, `[account:]` sections,
  inline `on_error` and `timeout_ms`) and resolves each entry to a native definition or a v3 plugin.
- Provides the runtime pieces every process shares: the logger (text, JSON and logfmt sinks; every line carries its
  connection/transaction ID or a scope marker), typed notes, the haraka-results store and the service registry.

### Public API

- `createKernel(options)`, `Kernel`, `HookTable`, `coreNeeds`, `defaultCrashReply`, `HookContext`,
  `serverContext`/`sessionContext`/`transactionContext`, `resolveScope`, `compileRule`.
- Decisions: `accept`, `reject`, `tempfail`, `disconnect`, `discard`, `quarantine`, `cont`, `reply`, `isDecision`;
  types `Decision`, `DecidedBy`, `RecordedDecision`.
- Definitions: `definePluginFor<H>()`, `defineCheckFor<H, Needs>()`, `definePolicyFor<H>()`. Plugin authors use the
  bound `definePlugin`/`defineCheck`/`definePolicy` from `haraka`.
- Hook map types: `CoreHooks` (`init_*`, `log`), `DecideSpec`, `ProvideSpec`, `TransformSpec`, `LifecycleSpec`,
  `ObserveSpec`, `ContextKind`.
- Session model types: `Session`, `Transaction`, `Envelope`, `MessageBody`, `ChangeLogEntry`, and the branded IDs
  (`SessionId`, `TransactionId`, `AccountId`, `MailboxId`, `BlobId`, ...).
- Services: `createServiceRef`, `createExtensionPoint`, `provideExtensionPoint`, `ServiceRegistry`, and the refs
  `dnsServiceRef`, `kvServiceRef`, `pubsubServiceRef`, `metricsServiceRef`, `rateLimiterServiceRef`,
  `clockServiceRef`, `certStoresExtensionPoint`.
- Delivery event export: `DeliveryEvent` (the versioned event schema), `EventBatch` and `EventSink`, the contract a
  sink of `@haraka/bulk-events` implements (a third-party Kafka or ClickHouse sink needs only this package);
  `BOUNCE_CATEGORIES`. Also exported alone as `haraka/core/events` for browser bundles (the admin UI).
- Plugin loading: `parsePluginsFile`, `resolvePlugin`, `loadPlugins`.
- Runtime: `createLogger`, `createScopedLogger`, `logScope`, `textSink`, `jsonSink`, `logfmtSink`, `createNotes`,
  `defineNote`, `bindResults` (a store with the calling plugin bound; the store is haraka-results, `createResultStore` in
  `@haraka/testing` for tests).
- Errors: `HarakaError`, `AbortError`, `PluginError`, `DEFAULT_ON_ERROR`. `instanceof HarakaError` is also true for
  any Error with a string `code` and a boolean `temporary` (`@haraka/config/schema`'s
  `ConfigError`).
- `retryBusy(fn)`: SQLite setup (the WAL switch, the schema) retried on SQLITE_BUSY, which SQLite returns at once
  when several processes open one new file together.
- Line safety (`line-safe.ts`): `hasControl`, `assertLineSafe` (untrusted text in a line protocol) and
  `assertHeaderField` (a header field stays one field: folding only); both throw `UNSAFE_VALUE`.
- `publicBase(request, publicUrl?, ownHost?)`: the base of a response's absolute URLs, the request's own origin on one
  of the server's names (`OwnHost`, `ServiceContext.ownHost`), else `publicUrl`.
- Outbound requests to URLs others chose (`haraka/core/public-net`): `publicFetch` (http(s) to public addresses only,
  checked on the address the socket connects to, so DNS rebinding cannot pass; redirects returned, never followed),
  `publicAgent` (keep-alive connections for repeated requests to one origin, each checked as it opens), `publicLookup`, `publicOnly`, `isPublicAddress` (IANA special-purpose blocks, embedded IPv4 included) and
  `addressList` (CIDRs an operator opens); refusals throw `NON_PUBLIC_ADDRESS`. The one CIDR list and IPv4-mapped
  helpers of v4: `addressList` → node:net `BlockList`, `inAddressList(list, ip)`, `unmapIpv4`.
- The encrypted body spool (`haraka/core/spool`): `Spool` (a body on an unlinked file sealed with
  AES-256-GCM per 64 KiB frame; `write`, `read`/`stream`, `end`, `close`, `backlog`, `drained`, `error`),
  `SpoolPause` (stops a connection's reader while more than `SPOOL_WINDOW` bytes wait for the disk),
  `openSpoolBytes` (the `haraka_spool_bytes` gauge) and the `spoolFiles.open` seam. The SMTP session and LMTP-in
  spill to it; deliver copies a body it cannot re-read to it.
- The blob store contract (`haraka/core/blob`): `BlobStore`, `BlobWriter`, `BlobWriteResult`, `bytesStream`, and
  `StoreError`/`StoreErrorCode`, which blob drivers throw. `@haraka/store` re-exports them; here so that
  `haraka/blob-fs`, `haraka/blob-s3` and the queue stores need no suite package.
- External plugin types: MTA Hooks request, response, registration and discovery objects, `MilterSpec`,
  `PolicyDelegationSpec`, `HARAKA_EXT` (`com.harakamail`).
- Sharing rights (`rights.ts`, docs/reference/sharing.md §1): `Right`, `Rights`, `ShareKind`, `Grantee`,
  `SUPPORTED_RIGHTS`, `KNOWN_RIGHTS`, `PRESETS`, `parseRights`, `changeRights`, `normalizeRights`, `imapRights`,
  `effectiveRights`, `checkGrant`, `JMAP_RIGHTS`, `toJmapRights`, `fromJmapRights`. Also exported alone as
  `haraka/core/rights` for browser bundles (the admin UI, the webmail): it imports no Node built-ins.

### Configuration

None of its own. The kernel's input is `config/plugins`, read by `parsePluginsFile`. Config files are
`@haraka/config/schema`'s.

### Standards

- Enhanced status codes (RFC 3463) on every reject and tempfail decision.
- draft-degennaro-mta-hooks-02 object model (types only; the client is in `@haraka/external`).
- Standard Schema v1: `StandardSchemaV1` and its members under flat names (`StandardSchemaIssue`,
  `StandardSchemaResult`, `StandardSchemaProps`, `InferInput`, `InferOutput`), from `@standard-schema/spec`.

### Depends on / used by

- Depends on: no workspace package; `@standard-schema/spec` (types only).
- Used by: every other package.

### Tests

```sh
node --test 'packages/kernel/haraka/test/core/**/*.test.ts'
node bench/kernel/kernel.bench.ts   # per-hook overhead against the 05 §8.3 budgets
```

The kernel, hooks, decisions and error policy are on the 100% coverage list.

### Limits and gaps

- Observe hooks run in a microtask; the protocol calls `observe` after it writes the reply.
- Core defines the service refs only. `haraka` provides DNS, metrics and the clock; KV, pub/sub and the rate limiter
  have no built-in implementation and must be injected (`createServer({ services })`).

## Wire: protocol engines on sockets (`haraka/wire`)

The socket driver for Haraka v4's sans-IO protocol engines. Every TCP protocol (SMTP, LMTP, IMAP, POP3, ManageSieve)
and the outbound SMTP client run their engine through it in the server process.

### What it does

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

### Public API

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

### Configuration

None of its own. Callers fill `DriverOptions` from their listener config (`smtp.ini`, `imap.ini`, ... and `tls.ini`).

### Standards

- RFC 8314 implicit TLS; STARTTLS as the protocols define it.
- RFC 4978 COMPRESS=DEFLATE (the stream half).
- RFC 9266 `tls-exporter` channel binding.
- RFC 6125 / RFC 6066 §3: certificate name checks and SNI on outbound connections.
- PROXY protocol v1 and v2 (HAProxy specification).

### Depends on / used by

- Depends on: `haraka/core`.
- Used by: `haraka`, `smtp`, `imap`, `pop3`, `managesieve`, `outbound`, `deliver`.

### Tests

```sh
node --test 'packages/kernel/haraka/test/wire/**/*.test.ts'
```

### Limits and gaps

- A `write-stream` to a peer that stops reading has no write-stall timer; only the idle timeout bounds it.
- `connect()` uses fixed settings: idle 300 s, write stall 60 s, 1 MiB read and write high-water marks, no client
  certificate.
- `readHighWaterMark` must exceed the longest line an engine may hold (12288 octets for SMTP AUTH), or a partial line
  stalls.
- The driver logs outgoing protocol lines (`S:`) only; sessions log incoming commands from engine events.

## v3 plugins: legacy runner and compat API (`haraka/v3`)

Runs Haraka v3 plugins unchanged on v4: the v3 hook runner, the compat `Connection`/`Transaction`/`Plugin` objects,
the v3 logger and the bridge that makes a v3 plugin a kernel plugin. The server process loads v3 plugins through it
whenever `config/plugins` names one; it also carries Haraka v3.4.2's bundled plugins as files.

### What it does

- `HookRunner`: a port of v3's `plugins.js` hook loop: v3 return codes and `next()` arguments (including extra args),
  HOOK_NEXT, the `deny` detour, per-plugin `on_error` (default tempfail; `log` crashes stay CONT) and `<name>.timeout`.
- Bridge: `legacyDefinition` turns a v3 plugin into a kernel definition, interleaved with native plugins in
  `config/plugins` order; `legacyDecision` maps `{retval, msg}` to a decision with v3's default codes (DENY 550, 554 at
  connect and data; DENYSOFT 450, 451 from DATA on).
- Compat surfaces: `Connection` and `Transaction` with v3's fields, `notes`, `results`, `message_stream` (including
  `unpipe`), v3 address shapes (`LegacyAddress`), and an `outbound` shim whose `send_email` reaches the v4 queue
  (`send_trans_email` keeps the transaction notes). `haraka-email-message` loads with the first transaction, so a
  process that handles no message (the CLI's help, version and queue flags) prints nothing of its own.
- `HMailItem`: v3's hmail for outbound hooks over one delivery attempt (`todo.domain`, `mail_from`, `rcpt_to`,
  haraka-notes `notes`, `queue_time`, `uuid`; `num_failures`, `filename`; `path` is null), with the v3 params of
  `deferred`, `bounce` and `delivered`, and `mxHosts` for `get_mx` answers (through haraka-net-utils `HarakaMx`).
- Plugin loader: plain v3 files and npm packages (`require`), subdirectory and scoped names, `this.config` and a plain
  plugin's `require('haraka-config')` from this package's `@haraka/config` 2, also when the install has its own
  `haraka-config` 1.x. A plain plugin that requires another v3 core library by its v3 name (`haraka-net-utils`,
  `haraka-utils`, …) and finds none of its own gets the 2.x `@haraka/*` module with v3's signatures (`v3Module`,
  `src/v3-modules.ts`): config `getDir(name, opts, cb)`, net-utils `get_mx`/`get_ips_by_host`/`get_public_ip` callbacks
  and an assignable `config`, message-stream `add_line_end(cb)`/`get_data(cb)`, utils `FsyncWriteStream.close(cb)`.
- Search order for a `config/plugins` name (v3's): `plugins/<name>.js`, the package `haraka-plugin-<name>`, a package
  directory `plugins/<name>/` (loaded by its `main`), the package `<name>`, then this package's `plugins/` (v3.4.2's
  bundled plugins, unmodified, without `auth/auth_vpopmaild`: plugins/README.md). Packages, and the bases `inherits()`
  names, resolve as Node does from the install root (its `node_modules`, those above it, `NODE_PATH`). A native plugin
  of the same name in `@haraka/plugin-bundled` or the server's built-ins takes precedence; an install's own file or
  package directory wins over both.
- Renamed v3 names (`renameV3Plugins`): old `config/plugins` entries load under their current plugin (`dnsbl` →
  `dns-list`, `rcpt_to.access` → `access`, ...); `dkim_sign` keeps its name as a native v4 plugin.
- v3 logger with `[conn_id]`/`[txn_id]` from the current scope (`[boot]` outside a session), in text, JSON and logfmt.

### Public API

- `HookRunner`, `LegacyResult` and the runner types.
- `legacyDefinition`, `bindCompat`, `legacyDecision`, `connectionContext`, `runPhase`.
- `Connection`, `createConnection`, `projectConfig`, `Transaction`, `createTransaction`.
- `Plugin`, `loadAndCompile`, `registry`, `newGlobals`, `bundledPluginsDir`.
- `logger`, `pluginConsole`, `LegacyAddress`, `detectShape`, `toShape`, `outbound`.
- `HMailItem`, `hmailFor`, `mxHosts`, `deferredParams`, `bounceParams`, `deliveredParams`.
- `renameV3Plugins`, `v3Renamed`.

### Configuration

None of its own. v3 plugins read their own files (`config/<plugin>.ini`, ...) through `this.config`, as in v3.

### Standards

Haraka v3.4.2 plugin API and hook semantics ([Plugins.md](https://github.com/haraka/Haraka/blob/v3.4.2/docs/Plugins.md)).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/smtp`, `haraka/queue`, `@haraka/email-address`, and the 2.x line of the v3
  libraries: `@haraka/config`, `@haraka/constants`, `@haraka/dsn`, `@haraka/email-message`, `@haraka/message-stream`,
  `@haraka/net-utils`, `@haraka/notes`, `@haraka/results`, `@haraka/tld`, `@haraka/utils`.
- Used by: `haraka` (v3 plugin loading, the v3 CLI), `testing` (the `haraka-test-fixtures` drop-in).

### Tests

```sh
node --test 'packages/kernel/haraka/test/v3/**/*.test.ts'
```

`runner.diff.test.ts` runs differential scenarios against v3's own `plugins.js` (`test/v3/`); `parity.test.ts` loads
the bundled v3 plugins through `createServer`. The v3.4.2-vs-v4 run of npm plugins is `test/parity/npm-plugins.ts`. The runner is
on the 100% coverage list.

### Limits and gaps

- Not ported by design: `queue/smtp_bridge` (needs the client's password), vpopmaild's `sysadmin` CRAM-MD5,
  INTERNALCMD.
- Not built: LMTP to a unix socket (`lmtp.ini path=`), `haraka -t` and `-p`, `server.http.app` (express) for v3
  plugins, `hmail.path`, hooks registered after `register()` returns.
- v4 behaviour changes for v3 operators: [packages/kernel/haraka/v3-to-v4.md](v3-to-v4.md).

Details: [docs/reference/v3-plugin-parity.md](../../../docs/reference/v3-plugin-parity.md).

## Queue: the QueueStore contract and the file queue (`haraka/queue`)

The `QueueStore` contract, the outbound hook types and the filesystem queue store. The server process (and each
worker when `nodes` > 0) opens the store; SMTP acceptance enqueues into it, and `@haraka/outbound` and the local
deliver step lease from it.

### What it does

- Defines `QueueStore`: durable `enqueue` before the 250, `enqueueMany` (many messages, all or none; the SQL stores
  write them in one blob and one transaction), per-destination `lease`/`ready`, `complete`/`defer`/
  `release`/`quarantine`, the admin calls (`get`, `list`, `retryNow`, `remove`, `suspend`, `suspension`, `rebind`, `bounceMatching`, `stats`, `summary`) and `onReady`
  wake-ups. The contract (durability, leases, terminal events, no loss and no duplicates across crashes) is TSDoc on
  the interface.
- Optional `hint(target)` for stores several processes share: a wake-up from outside (a change feed). `hintQueue(store,
target)` reaches every worker: a supervised worker sends a `QUEUE_HINT` message, which the supervisor passes to
  every worker.
- Terminal-event rule (`AttemptEnd`): every attempt reports each recipient once as `delivered`, `bounced` or
  `deferred`, or the item once as `delayed` after a `send_email` DELAY.
- `createFsQueueStore`: one file per item and destination, state in the file name, a rename of the exact name read as
  the claim, so several worker processes share one directory without lock files.
- Content changes write a new revision through a temp file, fsync it, rename it and fsync the directory; concurrent
  enqueues share the directory fsync.
- Reads a Haraka v3 queue directory in place (both v3 name forms); a v3 item is rewritten in the native format on its
  first content change.
- Watches the directory for other processes' changes (the watch is live before `opened` resolves), rescans every
  `rescanMs`, removes stale temp files, renames
  unreadable files to `error.<name>`, and shares suspensions through `.suspended.json`.
- `exclusive: true` (single process, `nodes=0`) keeps leases in memory: a delivery costs one unlink and a grouped
  directory fsync.
- `partition: { index, count }` (the workers of `nodes` > 0): the store leases, announces and expires only the items
  whose id hashes to its index (`partitionOf`, FNV-1a), and its watch and rescans skip the others by name, so a change
  costs only its owner a read. Leases stay in memory as with `exclusive` (after a worker crash its leased items are
  ready again, with no `deferred` for the lost attempt). An item another worker enqueues reaches its owner through the
  watch. Admin calls read the whole directory. A dead worker's items wait for its restart (the supervisor restarts the
  same index).
- `holdUntil` on an item keeps it from being leased before that time.
- Campaigns and egress pools: the store copies the request's `tenant`, `campaign` and `pool` into each item's
  `Destination` (`queuedDestination`), so each tenant, campaign and pool of a domain is a ready queue of its own: the
  scheduler shares a busy domain out between them. `QueueFilter` takes `campaign` and `pool`; `suspend` takes a domain,
  a tenant's campaign or a pool (`SuspendTarget`), and `suspension(target)` says whether and until when one holds;
  `rebind(filter, pool)` moves queued items to another pool (null
  unbinds them); `bounceMatching(filter, reason)` marks them bounced with `reason`, due now, so outbound bounces each
  pending recipient with a DSN as for a permanent failure. Leased and quarantined items are left as they are, and a
  suspension holds a bounce until it ends. The reason is one line of printable text, 1 to 512 characters.
- `summary(by, filter, page)`: the queue grouped by `domain`, `tenant`, `campaign` or `pool` (null key first), each
  group's items by state, its oldest item and next attempt, a page of groups at a time; the admin queue view. The FS
  store counts its in-memory index; `summarize` does it for any store that holds its items in memory. With
  `categories`, each group also counts its deferred recipients by the category of their last failure
  (`QueueRecipient.category`); `QueueFilter.category` selects items with a deferred recipient of one category.
- `haraka:queue:queued` (`QueueChannels`): every store publishes the items of an `enqueue` once durable, with the
  message's `Message-ID` (`queuedEvents`, `messageIdOf`); without a subscriber the body is not watched.
  `readMessageId(stream)` reads it from the start of a message.

### On-disk format

Each file is a 4-byte big-endian header length, a JSON header, then the raw message, as in v3 (`build_todo`).

- Native files: header `{ "v": 1, ...QueueItem }` without `nextAttemptAt`/`attempts`. The state lives in the name,
  `q4_<fmt>_<id>_<rev>_<state>_<nextAttemptAt>_<attempts>_<expires>_<token>`: `fmt` 4 (3 for a v3 file leased but
  not rewritten yet), `rev` the content revision, `state` `R` ready/deferred, `L` leased, `C` committing or `Q`
  quarantined, `attempts` the attempts finished, `expires`/`token` the lease or commit deadline. v3 ignores these
  files (`qfile.parts` accepts only 4 or 7 `_`-fields).
- Temp files are `__tmp__.q4t_<pid>_<host>_<nonce>_<n>`; `.suspended.json` holds suspensions; unreadable files are
  renamed `error.<name>`.
- v3 files (`<queueTime>_<nextAttempt>_<attempts>_<pid>_<uniq>_<counter>_<host>` and the pre-2017 4-field form) are
  `remote` items with id `v3.<queueTime>.<pid>.<uniq>.<counter>`. Every recipient is `pending` (`deferred` when
  attempts > 0): v3 kept no per-recipient state.

### Public API

- `queueStoreRef` (`queue.store`): the `ServiceRef` the server provides.
- `hintQueue(store, target)`, `QUEUE_HINT`, `isQueueHint`, `QueueHintMessage`, `QueueHintTarget`.
- `queueStoresExtensionPoint` (`queue.stores`): register another queue store driver by name.
- `outboundTransportsExtensionPoint` (`queue.outboundTransports`): register an `OutboundTransport`.
- `createFsQueueStore(options)`, `FsQueueStore`, `FsQueueStoreOptions` (`dir`, `host`, `clock`, `log`, `fsync`,
  `onAttemptEnd`, `commitMs` 5 min, `watch`, `exclusive`, `partition`, `rescanMs` 30 s, `tmpMaxAgeMs` 1 h);
  `partitionOf(id, count)`; `makeAddress` (the core `Address` over plain fields, for stores that keep items as data).
- Campaign and pool helpers: `queuedDestination`, `withPool`, `bounceDestination`, `checkBounceReason`,
  `suspendKey`, `suspendKeysOf`; for `summary`: `summarize`, `groupKey`, `groupMatches`, `groupCursor`, `afterGroup`,
  `compareKeys`, `GROUP_BY`; `campaignOf(item)` and `poolOf(item)` also read the `bulk_inject` notes of items
  queued before campaign and pool were fields.
- Types: `QueueStore`, `QueueItem`, `EnqueueRequest`, `Destination`, `TrafficClass` (`remote`, `local`, `dsn`,
  `report`), `QueueRecipient`, `Lease`, `QueueFilter`, `SuspendTarget`, `QueueStats`, `QueueGroup`, `QueueGroupBy`,
  `QueueGroupFilter`, `QueueErrorCode`, `TlsPolicy`,
  `TlsFailureType`, `MxHost`, `DeliveryReport`, `AttemptEnd`, `OutboundTransport`, `OutboundOptions`,
  `V3QueueFileName`.
- Local delivery seam: `recipientCheckRef`, `directDeliverRef` (`DirectDeliverHandle`),
  `PendingMessage`, `MessageSource`, `RefusalRequest`, `LocalOutcome`, `LocalDeliveryChannels`,
  `LocalRecipientsEnded`; `@haraka/deliver`
  provides them, the SMTP session uses them when present.
- Sender verdict the session notes and outbound and deliver read: `SENDER_AUTH_NOTE` (`sender_auth`), `SenderAuth`,
  `senderAuth`, `senderVerified`, `mayReply`, `dkimAligned`, `unverifiedReason`, `UnverifiedPolicy`; `junkNote`;
  `deliveryLogContext(item)`.
- SRS (Shevek/Mail::SRS): `srsForward`, `srsReverse`, `srsLookup`, `SrsOptions`.
- `OutboundHooks`: the v3 hooks `pre_send_trans_email`, `send_email`, `get_mx`, `deferred`, `bounce`, `delivered`,
  and the new `route`, `tls_policy`, `select_egress`, `delayed`. `bounce` is a decide hook (`discard`: no DSN); `deferred`
  allows `discard` and `tempfail` with `retryAfter`.

### Configuration

The store takes options; `haraka` fills them from `queue.ini`:

| Key            | Default                                | Meaning                                                |
| -------------- | -------------------------------------- | ------------------------------------------------------ |
| `[main] store` | `fs`                                   | `fs` is this store; `sqlite` is `haraka/queue-sqlite` |
| `[main] dir`   | `queue` (daemon); none in library mode | queue directory, relative to the install root          |
| `[main] fsync` | `true`                                 | off only for benchmarks and tests                      |

### Standards

- Haraka v3 queue file format (`outbound/qfile.js`): read in place.
- RFC 3461 DSN fields, RFC 8460 TLS failure types and RFC 8689 REQUIRETLS in the item and policy types.

### Depends on / used by

- Depends on: `haraka/core`.
- Used by: `haraka`, `outbound`, `deliver`, `legacy`, `jmap` (EmailSubmission), `sieve`, `plugin-bundled`, `mailauth`.

### Tests

```sh
node --test 'packages/kernel/haraka/test/queue/**/*.test.ts'
QUEUE_CRASH_ITERATIONS=150 node --test packages/kernel/haraka/test/queue/crash.test.ts   # kill -9 under load
node packages/kernel/haraka/test/queue/bench-enqueue.ts 2000 1 8 32
```

`conformance.test.ts` runs `queueStoreConformance` (`conformance/server/queue/kit.ts`) against the FS store, including
cross-process cases.

### Limits and gaps

- Writing the v3 format (`v3Interop`, for a downgrade) is not built.
- No `QUEUE_FULL` limit.
- Full rescans read the whole directory (a partitioned store loads only its own items).
- A partitioned store whose watch misses an event (or fails) learns of a peer's enqueue only at the next rescan.
- On macOS, a watch started anywhere in the process restarts libuv's FSEvents stream, and changes made meanwhile reach
  the other watches only at the next rescan.

## SQLite queue store (`queue.ini store = sqlite`)

A `QueueStore` for `haraka/queue` on `node:sqlite`: the queue entries in one WAL file, the message bodies in a blob
store. Nothing per item stays in worker memory, so a queue of a million deferred messages costs disk, not RAM. The
server uses it when `queue.ini [main] store = sqlite`; the file queue stays the default.

### What it does

- `<dir>/queue.sqlite` holds the entries: envelope, per-recipient state and last reply, destination, next attempt
  time, lease. The bodies go to `haraka/blob-fs` in `<dir>/bodies` (or any `BlobStore` passed as `blobs`).
- Every process of the server (`smtp.ini nodes > 0`) opens the same file. A lease is one `UPDATE … RETURNING` in a
  write transaction, which SQLite serialises across processes: every worker leases from every destination, with no
  partitioning and no file watch.
- A process waits for the file's write lock on a timer (1 to 16 ms, up to 30 s), never in SQLite's busy handler,
  which blocks the event loop (on macOS a second per try). The writes the process queues meanwhile (enqueues, leases,
  outcomes) run as one transaction once it has the lock, each in a savepoint, so one that fails undoes only itself.
- Leases carry a token, an expiry and their holder (`pid@process start`). An expired lease ends as one `deferred` for
  the lost attempt; at open, the leases of a process that is gone (a crashed worker, an earlier run of a container's
  pid 1) are taken back at once instead of after their expiry. `lease` looks for expired leases when one of the
  process's own is due and otherwise at most once a second, so another process's expired lease may wait up to a
  second for it (the timers and `ready()` take it back when due).
- `onReady` fires for enqueues, releases, retries, resumes, and items that become due. No polling: each process arms
  one timer on the next due time in the file (next attempt, lease expiry, suspension end). Changes another process
  makes are seen at its next wake or at the next `ready()`, which the schedulers call on their poll. A destination
  that gets ready items after none (new mail, a retry come due) is also passed to `notify`, which the server sends to
  every worker (`hintQueue`); `hint(destId)` fires `onReady` for it.
- Durability: `synchronous = NORMAL`, and the WAL is fsynced off the event loop before `enqueue`, `complete`, `defer`
  and the other outcome calls resolve; concurrent callers share one fsync (group commit). A body is durable in the
  blob store before its row commits.
- `suspend` (a domain, a campaign or a pool), `rebind`, `bounceMatching`, `retryNow`, `list`, `get`, `remove`,
  `quarantine`, `stats` and `summary` for the admin API. `ready()`, `stats()` and `summary()` read per-destination
  counters that triggers keep, so they cost the number of destinations, not of items; a summary's failure categories
  and a `category` filter read the recipients of the matching waiting items.

### Schema

- `items`: `id`, `dest_id`, `state` (0 ready, 1 waiting, 2 leased, 3 quarantined), `next_at`, `priority`,
  `queued_at`, `attempts`, the lease columns, `tenant`, `size`, `body` (blob id) and `data`, the rest of the
  `QueueItem` as JSON. Partial indexes serve the lease order (priority, then age, ready items only), the due times
  of waiting items, and lease expiry; `list` pages by age overall, per destination (a domain filter matches its
  `dests` rows) and per tenant.
- `dests`: one row per destination with items: its `key`, `class`, `domain`, the whole `Destination` as JSON in
  `data`, and per-state counters with the earliest waiting `next_at`. A new destination field (a tenant, an egress pool) is part of the key without a code change (`destKey`), and becomes a column when something selects on
  it; the items are not rewritten.
- A waiting item becomes ready (state 1 → 0) when its time comes; the lease index then holds only ready items, so a
  lease reads `limit` rows whatever the backlog.
- `bodies`: how many items share a body blob (the items one enqueue splits per destination, or all the items of an
  `enqueueMany`). The blob is deleted after the last of them is gone and that deletion is durable. Each blob starts
  with 16 random bytes, so no two enqueues share one (blob ids are content hashes); `body()` skips them.
- `items.body_at` (schema 3): where the item's body starts in its blob. `enqueueMany` writes the bodies of a batch one
  after another into one blob and commits all its items in one transaction with one WAL fsync; a deferred item keeps
  the whole blob on disk until the last item of its batch is gone.
- `dests.campaign` and `dests.pool` (schema 2): the campaign and pool filters match `dests` rows, as the domain
  filter does. `rebind` and `bounceMatching` move items to another `dests` row.
- `suspended`: per class and domain; `suspended_groups`: per campaign or pool (`suspendKey`). Both are read by every
  process.
- Schema versions are `PRAGMA user_version`; a newer file is refused (`QUEUE_CORRUPT`).

### Public API

- `createSqliteQueueStore(options)` → `SqliteQueueStore` (a `QueueStore`, with `opened`); options `dir`, `blobs`,
  `clock`, `log`, `fsync` (default true), `onAttemptEnd`, `notify`. `hint(destId)` wakes this process's scheduler
  for a destination another process's `notify` named.
- `destKey(destination)`, `openQueueDb(file, fsync)`, `MIGRATIONS`, `SCHEMA_VERSION`.

### Configuration

`haraka` fills the options from `queue.ini`:

| Key            | Default | Meaning                                                                             |
| -------------- | ------- | ----------------------------------------------------------------------------------- |
| `[main] store` | `fs`    | `sqlite` selects this store                                                         |
| `[main] dir`   | `queue` | the directory of `queue.sqlite` and `bodies/`, relative to the install root         |
| `[main] fsync` | `true`  | `false`: `synchronous = OFF` and no body fsync; a power loss can lose accepted mail |

A v3 queue directory is not read. To switch, put the new install on the listening address and leave the old one
running outbound-only until its queue is empty.

### Standards

None of its own; the delivery semantics are `haraka/queue`'s.

### Depends on / used by

- Depends on: `haraka/core` (the `BlobStore` type), `haraka/queue`, `haraka/blob-fs`.
- Used by: `haraka` (`queue.ini [main] store = sqlite`).

### Tests

```sh
node --test 'packages/kernel/haraka/test/queue-sqlite/**/*.test.ts'
QUEUE_CRASH_ITERATIONS=300 node --test packages/kernel/haraka/test/queue-sqlite/crash.test.ts
node bench/queue/million.ts            # 1M deferred items: RSS and call latencies
```

The queue conformance kit (`conformance/server/queue/`) runs against it in process, with a peer store, and across
three host processes; the crash test kill -9s a host under load and then checks the ledger, `integrity_check`, the
trigger-kept counters and the body references.

### Limits and gaps

- The SQLite calls are synchronous: each blocks the event loop for its duration (microseconds for a lease or an
  outcome; `retryNow` or `list` with a filter over a million items take longer). A PASSIVE WAL checkpoint runs after
  a WAL fsync once 200 commits piled up, on the loop of that process (SQLite's automatic checkpoint is off: it ran
  inside whichever commit crossed its threshold, often a lease).
- The WAL file stays near 16 MB with any number of processes: past that size, the checkpoint after a sync is followed
  by a TRUNCATE checkpoint, which empties the file once it gets the write lock with no reader on an older snapshot. A
  PASSIVE checkpoint alone never starts the WAL over while other processes keep committing, and a WAL of tens of GB
  makes every read and every open after a crash slow.
- Memory: the SQLite page cache (8 MB) is the only part that grows with the queue. `node bench/queue/million.ts`
  (1M deferred items, 1000 destinations, M-series Mac under load): 32 MB RSS beyond the loaded modules, `lease` p99
  1.2 ms, `ready` p99 1.3 ms, `complete` p99 10 ms (WAL fsync), list of a domain 1 ms, 871 MB on disk.
- A promotion or expiry pass changes at most 5000 rows per transaction and continues on the next tick.
- Orphaned bodies (a crash between the blob commit and the row commit) are swept at open, at most every 6 hours over
  all processes, once they are an hour old. A start whose first write fails (a full disk, a write lock held past the
  wait) skips the sweep and logs why.
- Postgres/YugabyteDB, for a queue shared between hosts, is a separate store (`@haraka/postgres`, not built).

## Blob store on files (`haraka/blob-fs`)

A `BlobStore` driver (`haraka/core/blob`): content-addressed files at `<dir>/<ab>/<sha256>`, stored byte for byte.
The server's `store` service uses it when `store.ini [main] blob = fs` (the default); it runs in the server process.

```ts
const blobs = await createFsBlobStore({ dir: '/var/lib/haraka/blobs' })
```

### What it does

- Write path: stream to `<dir>/tmp` while hashing, fsync, hard-link into place (atomic, never replaces an existing
  blob), fsync the shard directory, unlink the tmp name. `commit()` resolves only after that. Concurrent commits to one
  shard share directory fsyncs: a commit waits for an fsync that started after its link.
- One shard level (256 directories), so concurrent commits often share a directory fsync.
- Each new blob still costs one file fsync; for more fs threads set `UV_THREADPOOL_SIZE` (default 4) in store
  processes.
- Identical bytes are stored once; a second commit returns `created: false` and refreshes the blob's mtime.
- Ranged reads; ids that are not lower-case sha256 hex are treated as missing (no path traversal).
- A `kill -9` leaves at most tmp files and unreferenced blobs. `sweep` removes both.

#### Sweep safety rule

`sweep(referenced, { graceMs })` deletes a blob only when `referenced(id)` is false **and** its mtime is more than
`graceMs` old. Every commit sets or refreshes the mtime, so a blob whose mail store row has not committed yet stays
inside the grace period. The caller must commit the row that references a blob within `graceMs` of `commit()`
resolving. A sweep moves each candidate aside first and restores it when a writer refreshed it meanwhile; a crashed
sweep's leftovers are restored or deleted by the next one. Run one sweep at a time per directory.

### Public API

- `createFsBlobStore({ dir, pageSize? })` → `FsBlobStore` (a `BlobStore`: `writer`, `get`, `has`, `size`, `delete`,
  `list`, `sweep`, `close`).

- `fsync: false` (store.ini `[main] fsync = false`): no fsync of a new blob or its directory; a power loss can lose recent blobs, a process crash cannot.

### Configuration

`store.ini`, read by the server's `store` service:

| Key | Default |
| --- | --- |
| `[main] blob` | `fs` |
| `[fs] dir` | `store/blobs` (relative to the install root) |

### Standards

None; blob ids are SHA-256 hex.

### Depends on / used by

- Depends on: `haraka/core`.
- Used by: haraka-suite (the `store` service), `haraka/queue-sqlite` (the queue bodies).

### Tests

```sh
node --test 'packages/kernel/haraka/test/blob-fs/**/*.test.ts'     # includes the kill -9 test
node packages/kernel/haraka/test/blob-fs/fixtures/throughput.ts /tmp 3
```

`conformance.test.ts` runs `blobStoreConformance` (`conformance/store/blob-kit.ts`).

### Limits and gaps

- One file fsync per new blob caps throughput at a few hundred new blobs per second; `@haraka/blob-pack` is the
  batched alternative.
- Power loss is not tested (kill -9 only). On macOS, libuv's fsync is `F_FULLFSYNC`.

## Blob store on S3 (`haraka/blob-s3`)

A `BlobStore` driver (the contract is in `haraka/core/blob`) on S3-compatible object storage. No AWS SDK: a SigV4 signer (`signV4`, checked
against the AWS test suite and the S3 documentation examples) and a fetch-based client. The server's `store` service
selects it with `store.ini [main] blob = s3`.

```ts
const blobs = createS3BlobStore({
  endpoint: 'https://s3.eu-west-1.amazonaws.com',
  region: 'eu-west-1',
  bucket: 'mail-blobs',
  prefix: 'blobs/',
  accessKeyId,
  secretAccessKey,
})
```

### What it does

- Key = `prefix` + sha256. A writer keeps up to `spoolBytes` (1 MiB) in memory, then spools to a file in `tmpDir`;
  `commit()` HEADs the key (for `created`) and PUTs the bytes with `x-amz-content-sha256` = the id.
- Every commit PUTs, also for bytes already stored: that resets `LastModified`, which `sweep` uses as the age.
- Client calls: PUT, GET with Range, HEAD, DELETE, ListObjectsV2 with continuation, CreateBucket; virtual-host or
  path-style URLs (`forcePathStyle`).
- Errors: 404 → `BLOB_NOT_FOUND`; 416 (start past the end) → an empty stream; 5xx, 429 and network errors →
  temporary `BLOB_IO`; other statuses → permanent `BLOB_IO` with the S3 error code.

#### Sweep safety rule

As blob-fs: an object is deleted only when `referenced(id)` is false and its `LastModified` is more than `graceMs`
old. The sweep re-reads `Last-Modified` just before each DELETE. One race remains: a deduplicating commit between
that HEAD and the DELETE. Keep `graceMs` well above the time from blob commit to row commit and above the clock skew to
the S3 server. Spool files older than `graceMs` are removed too.

### Public API

- `createS3BlobStore(options)` → `S3BlobStore` (a `BlobStore` plus `client`). Options: `endpoint`, `bucket`,
  `region` (default `us-east-1`), `accessKeyId`, `secretAccessKey`, `sessionToken`, `forcePathStyle`, `prefix`,
  `spoolBytes`, `tmpDir`, `pageSize` (≤ 1000).
- `createS3Client(options)` → `S3Client` (`url`, `request`, `createBucket`, `listPage`); `parseListPage`, `xmlText`.
- `signV4(request, credentials)`, `sha256Hex`, `uriEncode`, `amzDate`.

### Configuration

None read by the package. The server's `store` service passes `store.ini [s3]`: `endpoint`, `bucket`, `region`
(`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix`, `force_path_style` (false) and
`spool_dir` (`tmpDir`).

### Standards

- AWS Signature Version 4 (header signing, single-chunk payload).
- S3 REST API: PutObject, GetObject (Range), HeadObject, DeleteObject, ListObjectsV2, CreateBucket.
- RFC 3986 unreserved characters for URI encoding.

### Depends on / used by

- Depends on: `haraka/core`.
- Used by: `haraka` (the `store` service; the bodies of `queue.ini store = postgres` with `[bodies] store = s3`).

### Tests

```sh
node --test 'packages/kernel/haraka/test/blob-s3/**/*.test.ts'   # starts and removes an adobe/s3mock container (Docker)
```

`sigv4.test.ts` checks the signer against the vendored AWS vectors (`test/fixtures/sigv4-vectors.json`);
`s3.test.ts` runs `blobStoreConformance` on s3mock.

### Limits and gaps

- No multipart upload (one PUT, ≤ 5 GiB) and no retries on temporary errors (the caller retries).
- s3mock checks no signatures: SigV4 is proven by the AWS vectors only, not against a real AWS endpoint.
- One sweeper per bucket at a time.

## Redis and Valkey client (`haraka/redis`)

A small Redis and Valkey client over `node:net`: RESP2 encoding and parsing, and commands with replies. Used by
`@haraka/notify` (pub/sub), `@haraka/shaping-cluster` (shaping state) and `@haraka/ban` (its key-value store).

### What it does

- `createRedisClient`: one connection, made on the first command and again on the first command after it drops (no
  reconnect loop or queue: a command while Redis is down fails at once). With `reconnect`, it connects at once and
  again after each drop, backing off from `minDelayMs` (100) doubling to `maxDelayMs` (5000); a command while it is
  down between attempts fails at once. Replies are matched to commands in order, so commands pipeline. AUTH and
  SELECT run first on each connection and commands wait for them; a refused one fails them with its error. A command
  in flight when the connection drops fails: whether Redis applied it is unknown. An unrequested reply or a protocol
  violation drops the connection.
- A reply, or the bytes buffered for one, is at most 16 MiB; a larger one is a protocol violation.
- `redisEndpoint`: host, port, user, password and database from a `redis://` URL or options. Any other scheme
  (`rediss://`, TLS) is refused: the client would send the password unencrypted.

### Public API

- `createRedisClient({ url | host, port, username?, password?, db?, reconnect?, logger?, logPrefix? })` → `RedisClient`:
  `command(args)` resolves with the reply (rejects with `RespError` for the command's error reply, else with an
  `Error`), `close()` (fails the commands in flight), `quit()` (QUIT after them). `logger` gets connects, drops and
  their causes, each line starting with `logPrefix` (default `redis`).
- `redisEndpoint(opts)`, `RedisEndpointOptions`, `RedisClientOptions`, `RedisLog`.
- `encodeCommand(args)`, `createRespParser()`, `RespError`, `RespValue`.

### Configuration

None read by the package.

### Standards

- Redis RESP2; works with Valkey.

### Depends on / used by

- Depends on: nothing.
- Used by: `@haraka/notify`, `@haraka/shaping-cluster`, `@haraka/ban`.

### Tests

```sh
node --test 'packages/kernel/haraka/test/redis/*.test.ts'   # starts and removes a valkey/valkey container (Docker)
```

### Limits and gaps

- One endpoint: no TLS, Redis Cluster or Sentinel. RESP3 is not negotiated.
