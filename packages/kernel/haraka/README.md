# haraka

The Haraka v4 mail server (MTA): the `haraka` CLI daemon, the `createServer()` library entry, and the plugin-author
entry point (`import { definePlugin, reject } from 'haraka'`). It composes the services into one server process (or a
supervisor plus `nodes` workers) and runs the SMTP session itself. The mailbox suite (store, local delivery, IMAP,
POP3, JMAP, DAV, webmail, admin UI) is [haraka-suite](../suite/README.md), which extends this package.

## What it does

- `createServer(options)`: loads config (a directory with watching, or plain objects in library mode), `log.ini`, the
  service registry (injected services, metrics, DNS, clock, the queue store), plugins (native by value or by name,
  v3 plain and npm plugins through `@haraka/legacy`), native `setup()`, the kernel over `HarakaHooks`,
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
- SMTP session over `@haraka/smtp`, `@haraka/wire` and the kernel: connect_init → lookup_rdns (a name that is not a host name is `Unknown`) → connect → banner,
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
  delivery step's check (`@haraka/queue` `recipientCheckRef`, provided by haraka-suite's `deliver`) says delivery would refuse it (disabled mailbox, alias loop, full
  mailbox), and the end of DATA of a one-recipient local message is refused for the message size against the quota and
  the recipient's Sieve `reject`/`ereject`. After data_post the sender verdict (`sender_auth` note: authenticated,
  relaying, SPF pass or aligned DKIM pass) goes into the transaction notes; for an unverified sender `NOTIFY=SUCCESS`
  is removed and `RET=FULL` becomes `HDRS`. A bounce to an SRS address made for an unverified sender is refused (550
  5.7.1) unless `outbound.ini [dsn] unverified = send`.
- Submission sender check (`@haraka/core/submission` `checkSubmission`, the rule JMAP uses): on listeners with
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
  listener (the protocol listeners and the shared HTTP listener) binds through `@haraka/wire` `listenTcp`, so each
  worker binds every port. An extension's `beforeWorkers` step runs in the supervisor (haraka-suite: the shared store
  processes). Each worker's FS queue is a partition: it leases and watches
  only the items whose id hashes to it (`@haraka/queue` `partition`). A `QUEUE_HINT` a worker sends (`hintQueue`) goes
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
  bare shape or any Standard Schema), `schema`, and everything from `@haraka/core` re-exported. A plugin file in the install's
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
| `config/plugins`             | plugin list with scopes (see `@haraka/core`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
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
| `queue.ini [main]`           | `store` (`fs`; `sqlite`: `@haraka/queue-sqlite`; `postgres`: `@haraka/postgres`, installed beside haraka; both warn at start when the file queue `dir` still holds mail), `dir` (`queue`: the file queue), `fsync` (true; false logs a warning at start, docs/guide Durability)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `queue.ini [sqlite]`         | `dir` (`queue-sqlite`: `queue.sqlite` and the bodies)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `queue.ini [postgres]`       | `url` (required for `store = postgres`), `schema` (`haraka_queue`), `pool` (10 connections per process), `shared` (false; true: several hosts lease from the queue, and `[bodies]` must be S3 or a shared mount, else it refuses to start)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `queue.ini [bodies]`         | The bodies of `store = postgres`: `store` (`fs`; `s3`: `@haraka/blob-s3`), `dir` (`queue-postgres`), `shared` (false; true: `dir` is a filesystem every host mounts), `endpoint`, `bucket`, `region`, `prefix`, `access_key_id`, `secret_access_key`, `path_style`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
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

- Depends on: `@haraka/core`, `@haraka/config`, `wire`, `smtp`, `queue`, `message-index` (the MIME parser), `sasl`,
  `outbound`, `ban`, `legacy`, `mailauth`, `rspamd`, `clamav`, `external`, `plugin-bundled`, `queue-sqlite` with
  `blob-s3` (loaded only for `queue.ini store = sqlite`), `shaping-cluster` (loaded only for `outbound.ini [shaping]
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
