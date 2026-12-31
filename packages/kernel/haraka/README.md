# haraka

The Haraka v4 mail server (MTA): the `haraka` CLI daemon, the `createServer()` library entry, and the plugin-author
entry point (`import { definePlugin, reject } from 'haraka'`). It composes the services into one server process (or a
supervisor plus `nodes` workers) and runs the SMTP session itself. The mailbox suite (store, local delivery, IMAP,
POP3, JMAP, DAV, webmail, admin UI) is [haraka-suite](../suite/README.md), which extends this package.

The MTA's parts are modules of this package, each in `src/<module>/` with a section below: the kernel (`core`), the
socket layer (`wire`), the v3 plugin runner (`v3`), the queue stores (`queue`, `queue-sqlite`) and blob stores
(`blob-fs`, `blob-s3`), the Redis client (`redis`), outbound delivery (`outbound`), SASL (`sasl`), suppression lists
(`suppression`), cluster shaping (`shaping-cluster`), mail authentication (`mailauth`) and the built-in plugins
(`plugin-bundled`, `rspamd`, `clamav`, `ban`, `external`, `bulk-inject`, `bulk-events`).

## What it does

- `createServer(options)`: loads config (a directory with watching, or plain objects in library mode), `log.ini`, the
  service registry (injected services, metrics, DNS, clock, the queue store), plugins (native by value or by name,
  v3 plain and npm plugins through `haraka/v3`), native `setup()`, the kernel over `HarakaHooks`,
  `init_master`/`init_child`, then the services listed in `config/services`, in order. A plugin's config is its
  definition's file through its schema plus the ini's `[policy]` rules (`pluginConfig` in `src/plugin-config.ts`);
  `followConfig` keeps a kernel binding on the file's latest snapshot.
- Built-in services: `smtp` (the SMTP listeners), `outbound` (`haraka/outbound`), `suppression`
  (`haraka/suppression`: per-tenant suppression lists, checked at RCPT of relayed mail) and `otel` (`@haraka/otel`,
  when installed); an extension adds its own (haraka-suite: `store`, `deliver`, `imap`, `webmail`, …). Any other
  `config/services` line names a package whose `service` (or default) export is a `ServiceFactory`; a name from before
  4.0 (`@haraka/imap`) fails the boot with `did you mean imap?`. A line naming `store` or `deliver` without haraka-suite, or a package that is not
  installed, fails the boot: `config/services names store, a haraka-suite service: install haraka-suite and run the
haraka command (npx haraka), not src/cli.ts`. So do a suite plugin in `config/plugins` (`junk_classify`, `imip`,
  `rspamd_learn`) that the install does not provide itself, and a suite command (`haraka auth`, `roles`, `blob`, `store`, `mcp`, `quickstart`): `src/cli.ts` is the MTA
  alone (`src/suite-names.ts` lists the names).
- Extensions (`PackageExtension`, `haraka/extension`): a package passes itself to `createServer({ extensions })` and the
  CLI's `main(argv, io, extensions)` to add service factories by `config/services` name, hook-table entries, built-in
  plugins (imported only when `config/plugins` names them), CLI subcommands and a step the supervisor runs before its
  workers. haraka imports no extension; its `haraka` bin (`src/bin.ts`) hands over to haraka-suite's CLI when Node
  resolves `haraka-suite` from it: in a project that has it, and globally when haraka-suite is installed beside it.
- SMTP session over `@haraka/smtp`, `haraka/wire` and the kernel: connect_init → lookup_rdns (a name that is not a host name is `Unknown`) → connect → banner,
  HELO/EHLO (on ports 587 and 465 a name that is not a host name or address becomes the client's address literal,
  as v3 #3724) and `capabilities`, MAIL, RCPT, rcpt_ok, DATA/BDAT, `body_filter`, data_post, `queue`/`queue_outbound` (default: enqueue
  local recipients as class `local`, others as `remote`), queue_ok, RSET, NOOP, VRFY, QUIT, `unrecognized_command`,
  STARTTLS, AUTH through `saslServiceRef` and the `auth` hook (only after TLS unless auth.ini `[main]
  plaintext_without_tls`, which the server provides to every auth plugin as `authPolicyRef`), submission `auth=required`, XCLIENT from trusted peers,
  PROXY v1/v2, implicit TLS, SRS bounce reversal, the ban check at connect (421 4.7.0).
- MAIL FROM and RCPT TO are parsed by `@haraka/email-address` in postel mode (`smtp.ini [main] postel`, true): a
  local part and a path up to 998 octets (RFC 5321 §4.5.3.1 says 64 and 256) and any `[IPv6:…]` literal are accepted,
  so a bounce to this server's own SRS sender and an ESP's bounce address (Resend, SES) arrive; every other rule stays
  strict (`501 5.1.7`, `5.1.3`). The parsed address keeps its local part and host for the relay rules and SRS.
  v3 3.5 defaulted to false: its `connection.ini [main] postel` is read when smtp.ini sets none.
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
  `haraka-suite/auth`), else config/host_list (a `^…$` entry is a regex; host_list_regex is deprecated) and `smtp.ini [main]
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
  `queue/:id` (get, delete), `queue/:id/release`, `queue/retry`, `queue/suspend`, `queue/resume`, `queue/rebind`, `queue/bounce`,
  `queue/summary`, `outbound/shaping` (and its `overrides`),
  `outbound/sources/:name/quarantine` (`haraka/outbound` README); more routes through `adminRoutesExtensionPoint`.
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
  the number of items it matched. `POST queue/:id/release` takes one quarantined item out of quarantine and retries it
  now (404: no such item; 409: not quarantined); `queue/retry?state=quarantined` releases every quarantined item that
  matches.
- Supervisor for `nodes` > 0: SO_REUSEPORT workers on Linux, cluster round-robin elsewhere, restart with backoff,
  SIGTERM drain, SIGHUP reload (held for a starting worker until it reports ready), SIGUSR2 rolling restart. Every TCP
  listener (the protocol listeners and the shared HTTP listener) binds through `haraka/wire` `listenTcp`, so each
  worker binds every port. An extension's `beforeWorkers` step runs in the supervisor (haraka-suite: the shared store
  processes). Each worker's FS queue is a partition: it leases and watches
  only its own directory of the queue, the items whose id hashes to it (`haraka/queue` `partition`). A `QUEUE_HINT`
  a worker sends (`hintQueue`) goes to every worker's queue store. An admin change of another worker's queue items
  (`QUEUE_ADMIN`) goes to that worker, its answer (`QUEUE_ADMIN_REPLY`) back (`createQueueAdminBridge`); a worker
  that is not running fails it at once. Workers run with `--max-semi-space-size=8` unless the operator's flags or
  `NODE_OPTIONS` set it.
- Sizing `nodes`: each worker holds its own V8 heap, loaded modules, SQLite page cache and connection pools (about
  85 MB at rest). For bulk sending on the SQLite queue, 2 to 4 workers deliver as fast as one per CPU with less CPU
  per message: every worker shares the file's one write lock, and with traffic shaping a site's connections go to
  workers 4 at a time, so workers beyond that only wait for the lock.
- Crash containment: a plugin crash is a 4xx; an unhandled rejection is logged at crit and counted
  (`haraka_unhandled_rejections_total`); an uncaught exception exits for the supervisor to restart.
- Drain order: protocol services drain beside their listeners (SMTP 421, IMAP/ManageSieve BYE), the rest in reverse
  start order.
- Built-in native plugins, loaded when `config/plugins` names them: `dkim_sign`, the `haraka/mailauth` checks,
  `rspamd`, `clamav`, `milter`, `policy`, `mtahooks`, and `haraka/plugin-bundled`; haraka-suite adds `junk_classify`,
  `imip` and `rspamd_learn`. `haraka/mailauth` is imported only when one of its plugins is named.

## Public API

- The one import for plugin authors is `haraka`. Its other `exports` subpaths serve haraka-suite, `@haraka/smtp`,
  `@haraka/postgres`, `@haraka/testing` and `@haraka/otel`, may change in any release, and are listed under
  [Internal subpaths](#internal-subpaths). In this README `haraka/<module>` names the module in `src/<module>/`.
- `createServer(options)` → `Server` (`listen`, `listeners`, `http`, `services`, `inject`, `reload`, `health`,
  `explain`, `drain`, `close`). Options: `config`, `plugins`, `external`, `services`, `env`, `log`, `queue`,
  `extensions`, `signal` (haraka-suite's `createServer` adds `store`).
- Plugin authoring: `definePlugin`, `defineCheck`, `definePolicy` bound to `HarakaHooks`/`HarakaNeeds` (config as a
  bare shape or any Standard Schema), `schema`, everything from `haraka/core`, and the names below, re-exported. A plugin file in the install's
  `plugins/` imports them from `haraka`; without a `haraka` of its own in `node_modules` (a global install) that import
  resolves to the running server's package.
- Envelope addresses for `setMailFrom`, `addRecipient` and `replaceRecipient`: `parseAddress(text)` and
  `buildAddress(localPart, domain)`, checked as the session checks MAIL FROM and RCPT TO (`AddressOptions.postel`, on
  by default as in smtp.ini). `v3HeadersDecoded(headers)`: v3's `headers_decoded` map, as the legacy layer builds it.
- Service contract (`service.ts`): `ServiceFactory`, `ServiceContext`, `HarakaService`, `TcpMount`, `ListenSpec`,
  `HttpMount`, `HttpClient`, `ServiceHealth`. The shared HTTP listener bounds every request body: `HttpMount.maxBodyBytes`
  (default 1 MiB, `DEFAULT_MAX_BODY` in `http.ts`); above it the client gets 413. The longest matching prefix wins, the
  earlier mount of equally long ones; an `HttpMount.exact` mount matches only its own path (the webmail's `/`), a mount
  with `HttpMount.hosts` only requests for those Host names. An `HttpMount.plain` mount (ACME HTTP-01) is also served
  on the plain-HTTP redirect listener, which answers every other request with a 301 to https. A client that leaves mid-response cancels the body stream.
  `ServiceContext.ownHost` tells whether a request's host is one of the server's names (config/me, a mount's `hosts`,
  a name on the certificate it presents for that host, a local mail domain); JMAP and MCP build their absolute URLs on
  such a request's own origin, and a page names itself after it.
- `httpDispatchRef` (`haraka.http`, `HttpDispatch`): a request through the shared listener's routing and credential
  checks without a socket (the MCP operator tools call the admin API with it).
- Seams the suite provides: `operatorAuthRef` (a web sign-in with the `operator` role for the admin API) and
  `sendRightsRef` (send rights for the sender check).
- `haraka/config`: the shapes and schemas of the core config files (smtp.ini, tls.ini, http.ini, …).
- `haraka/i18n`: message catalogs and language choice for text a person reads, in English and Canadian French:
  `defineNamespace`, `registerCatalog`, `loadCatalogs`, `t`/`parts`, `negotiate`, `languageForPerson`, `Intl` helpers and the
  `en-XA` pseudo-locale. A leaf module with no `node:` imports. Core pages call `negotiate()` themselves (the one-click
  unsubscribe page). Plugin guide: `docs/guide/plugins/localizing.md`; contributors: `docs/dev/localization.md`.
- Also re-exported from the root, for plugins that use them:
  - Outbound hooks: `OutboundHooks` and the types its hooks pass ([`DeliveryAttempt`](../../../docs/reference/generated/objects.md#deliveryattempt), `MxHost`, `DeliveryReport`, `DeferInfo`,
    `DelayInfo`, `AttemptEnd`, `Destination`, `Relay`, `TlsPolicy`, `TlsAttempt`, `DeliveryCtx`, [`DeliveryContext`](../../../docs/reference/generated/objects.md#deliverycontext),
    `SendTransCtx`, [`SendTransContext`](../../../docs/reference/generated/objects.md#sendtranscontext)), `QueueItem`, `QueueRecipient`, `QueueRecipientStatus`; `queueStoreRef`,
    `QueueStore`, `EnqueueRequest`.
  - Login plugins: `saslServiceRef`, `authPolicyRef`, `createSaslService`, `Authenticator`, `plainMechanism`,
    `loginMechanism`, `cramMd5Mechanism`, `DirectoryBackend`, `Principal`, `SaslService`, `SaslMechanism`.
  - Text for a person: the `haraka/i18n` helpers of the localizing guide (`defineNamespace`, `registerCatalog`,
    `loadCatalogs`, `negotiate`, `languageForPerson`, `markup`, `escapeHtml`, the `format*` functions, `Translation`,
    `Locale`).
  - Requests to URLs others chose: `publicFetch`, `readLimitedText`, `PublicFetchOptions`.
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

haraka-suite adds `haraka mcp`, `auth`, `roles ensure`, `blob`, `store verify` and `quickstart`.

A command's stdout carries only what it prints, so JSON output (`--qstat`, `explain`, `-t --json`, `auth`, `mcp`)
parses: the bins send `console` output of libraries (`@haraka/tld`, `@haraka/email-message` log at import) to stderr.
The server (`-c <dir>` alone) keeps `console.log` on stdout, as v3 did.

### Internal subpaths

Every `exports` key except `.`. Used by haraka-suite and the add-ons; a plugin imports the root (Redis for plugins is
`redisServiceRef`). `redis` is the raw client and unstable.

- `haraka/backup`: backup contributors and file helpers
- `haraka/ban`: the ban service
- `haraka/blob-fs`: the blob store on files
- `haraka/blob-s3`: the blob store on S3
- `haraka/bulk-events`: bulk event export sinks
- `haraka/bulk-inject`: bulk injection
- `haraka/cli-console`: console routing of CLI commands
- `haraka/config`: the shapes and schemas of the core config files
- `haraka/core`: the kernel, definitions and contexts; the root re-exports all of it
- `haraka/core/blob`: the blob store contract
- `haraka/core/events`: delivery event types, for browser bundles
- `haraka/core/lru`: a bounded least-recently-used map
- `haraka/core/public-net`: requests to public addresses only
- `haraka/core/rights`: rights, for browser bundles
- `haraka/core/spool`: the encrypted body spool
- `haraka/core/submission`: the submission sender check
- `haraka/core/video`: the video provider contract
- `haraka/extension`: `PackageExtension` and the CLI it extends
- `haraka/i18n`: message catalogs and language choice
- `haraka/idna`: internationalized domain names and addresses
- `haraka/idna/display`: the display form of a domain, for browser bundles
- `haraka/mailauth`: the SPF, DKIM, DMARC and ARC checks
- `haraka/mailauth/authserv`: Authentication-Results helpers, for browser bundles
- `haraka/outbound`: delivery, TLS policy, DKIM signing, shaping and bounce rules
- `haraka/outbound/header-text`: splitting and encoding of header text
- `haraka/queue`: the `QueueStore` contract and the file queue
- `haraka/redis`: the raw Redis client
- `haraka/rspamd`: the rspamd check and client
- `haraka/sasl`: SASL, directory and password contracts
- `haraka/shaping-cluster`: cluster-wide traffic shaping
- `haraka/smtp/headers`: header editing for a message
- `haraka/suppression`: suppression lists, ARF and unsubscribe handling
- `haraka/v3`: the v3 plugin runner and compat API
- `haraka/wire`: protocol engines on sockets

## Configuration

| File                         | Keys (defaults)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/services`            | service list in start order; default `smtp` and `outbound` (v3's pair; library mode: `smtp`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config/plugins`             | plugin list with scopes (see `haraka/core`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `config/me`                  | server name; default the host name                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `smtp.ini [main]`            | `nodes` (`0`; N or `cpus`), `drain_timeout` (30s), `max_message_bytes` (25MB), `max_message_memory` (512MB: in-memory bodies of all SMTP sessions of a process; past it a body moves to its spool file, or with spooling off gets 452 4.3.1), `max_received` (100), `max_recipients` (1000 RCPT commands per transaction, refused ones included, then 452 4.5.3; LMTP-in too; 0 no limit), `postel` (true: MAIL FROM and RCPT TO are parsed in postel mode, a local part and a path up to 998 octets and any `[IPv6:…]` literal, so a bounce to this server's own SRS sender and an ESP's bounce address are accepted; the rest of the address grammar stays strict; false: RFC 5321 §4.5.3.1's 64 and 256 octets, v3 3.5's default), `banner`, `host_list`, `postmaster` (where `RCPT TO:<Postmaster>` goes, RFC 5321 §4.5.1; unset: postmaster@ the local domain set up first, the directory's earliest created or else the first host_list name, looked up at each RCPT; with no local domain, `postmaster@<me>`. Core accepts it unless a rcpt plugin or the directory refuses it), `plugin_timeout` (30s; the deadline of plugins without their own `timeout_ms=` or v3 `<name>.timeout`; v3's `config/plugin_timeout` when unset), `bare_lf` (`reject`; `normalise`), `invalid_helo` (`reject`: 501 for a HELO/EHLO name that is no host name or address literal; `accept`: the client's address literal stands in, as on 587 and 465), `max_errors` (10), `early_talker_delay` (0ms), `idle_timeout` (5m), `explain_keep` (10000 transactions, fewer when they average more than 50 decisions and changes); each read from its v3 key when unset (v3-to-v4.md, Config mapping); v3's `listen`, `port`, `listen_host`, `smtps_port` when no listener section exists (ports 587 and 465 get `auth = required`, as v3 required it there; no `sender_check`)                                                                                                                                                                                                      |
| `smtp.ini [listener:<name>]` | `host` (`0.0.0.0`; a comma-separated list binds each address on one port), `port`, `tls` (`starttls`; `none`, `implicit`), `auth` (`optional`; `none`: no AUTH on this listener, neither in EHLO nor accepted; `required`: MAIL needs AUTH, or relaying granted by a plugin, RFC 6409 §4.3), `sender_check` (unset: on when `auth = required`), `proxy` (false), `proxy_trusted`, `max_connections` (2000; 0 no cap), `max_connections_per_ip` (100, IPv6 by /64; 0 no cap; over it: 421); default one `smtp` listener on 25                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `smtp.ini [headers]`         | `add_received` (true), `clean_auth_results` (true)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `smtp.ini [xclient]`         | `hosts` (CIDRs); also v3's `config/xclient.hosts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `connection.ini [main]`      | v3's `spool_after` (25 MiB; -1 never): past it a body moves to a spool file, encrypted (AES-256-GCM, a key per transaction held only in memory) and unlinked as soon as it is open; `spool_dir` (the OS temp directory; also where LMTP-in spools and deliver copies a body it cannot re-read). While the spool is more than 1 MiB behind the client, the session stops reading its socket; a spool write failure gets 452 4.3.1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `connection.ini` (v3)        | `[max] line_length` (512; 512 to 65536: longer command lines get 421 and a close), `data_line_length` (1000, the CRLF included and a stuffed dot not counted: longer DATA lines are wrapped), `rcpt_targets` (5: alias targets per recipient, 0 off), `[message] helo`, `close` (the EHLO and QUIT texts), `[uuid] banner_chars` (0: characters of the session id after the banner); `[main] postmaster`, `postel`, `[max] bytes`, `rcpts`, `[message] greeting[]` and `[headers]` `add_received`, `clean_auth_results`, `max_received`, `show_version` stand for the smtp.ini keys they map to (`postel=false` there, as in v3's shipped file, keeps the strict 64-octet local part)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tls.ini [main]`             | `key` (`tls_key.pem`), `cert` (`tls_cert.pem`), `min_version` (`TLSv1.2`), `ocsp_stapling` (false: staple the OCSP response of a certificate that names a responder, on every TLS listener and HTTPS; v3 `requestOCSP`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `http.ini`                   | `[main] enabled` (true; false in a v3 install, a daemon without `config/services`), `host` (`127.0.0.1`; a list as for listeners), `port` (8080), `tls` (false; with true the CLI connects over https to the listener, checking its certificate for `config/me` against the system roots and tls.ini `cert`), `access_log` (false: one line per request under its connection id), `max_connections` (2000), `max_connections_per_ip` (500, IPv6 by /64; over it the connection is closed; trusted proxies are exempt), `trusted_proxies` (empty: proxy headers ignored; CIDRs of reverse proxies whose header names the client, read right to left, one hop per trusted proxy: auth throttling, bans, rate limits, logs and the TLS state use that client), `proxy_header` (`x-forwarded-for` with `X-Forwarded-Proto`, or `forwarded`, RFC 7239; the other is ignored); request bodies above a mount's `maxBodyBytes` (1 MiB default) get 413; `[admin] token` (empty: the daemon keeps one in `<root>/data/admin.token`, mode 0600, made at the first start with `[main] enabled`; the CLI reads it; library mode makes one per process, `Server.adminToken`); every response carries `nosniff` and `X-Frame-Options: DENY` unless the mount sets its own |
| `http.ini [static]`          | a static website (`static-site.ts`), every key reloads: `root` (empty: none; relative to the install root; resolved per request, so renaming a new symlink over it deploys atomically; v3 `[main] docroot` when unset), `prefix` (`/`: it takes the bare address from the webmail's redirect, longer prefixes keep their mounts), `hosts` (empty: every host; else only these Host names, the others keep the other mounts), `canonical_host` (one of `hosts`; the others get 301 to it), `immutable` (`/_nuxt/,!/_nuxt/builds/`: path prefixes cached a year, `!` excludes), `max_age` (`1m`, everything else), `csp` (Nuxt-ready default with `'unsafe-inline'`, `'wasm-unsafe-eval'` and `frame-ancestors 'self'`; empty: none), `hsts` (`365d` on TLS requests; 0: none), `compress` (true), `compress_min` (`1KB`). Serves `x`, `x/index.html`, `x.html`; the site's `404.html` with 404; `.br`/`.gz` beside a file by Accept-Encoding, else on-the-fly brotli/gzip for text; ETag, Last-Modified, 304; HEAD; one byte range; `X-Frame-Options: SAMEORIGIN`, so the site can frame its own pages; never a path outside the root (symlinks resolved) or a dotfile outside `/.well-known/`                                                                                                                              |
| `http.ini [redirect]`        | a plain-HTTP listener on `[main] host`, read at start: `enabled` (unset: on when `[static] root` is set and `[main] tls` is on), `port` (80). Every request gets a 301 to https on `[main] port` (same host, path and query; the site's `canonical_host` applied), except `HttpMount.plain` mounts (ACME HTTP-01), which it serves. It provides `plainHttpRef`, so onboard opens no `[acme] listen` responder; `Server.httpRedirect` is its address                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `queue.ini [main]`           | `store` (`fs`; `sqlite`: `haraka/queue-sqlite`; `postgres`: `@haraka/postgres`, installed beside haraka; both warn at start when the file queue `dir` still holds mail), `dir` (`queue`: the file queue), `fsync` (true; false logs a warning at start, docs/guide Durability)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `queue.ini [sqlite]`         | `dir` (`queue-sqlite`: `queue.sqlite` and the bodies)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `queue.ini [postgres]`       | `url` (required for `store = postgres`), `schema` (`haraka_queue`), `pool` (10 connections per process), `shared` (false; true: several hosts lease from the queue, and `[bodies]` must be S3 or a shared mount, else it refuses to start)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `queue.ini [bodies]`         | The bodies of `store = postgres`: `store` (`fs`; `s3`: `haraka/blob-s3`), `dir` (`queue-postgres`), `shared` (false; true: `dir` is a filesystem every host mounts), `endpoint`, `bucket`, `region`, `prefix`, `access_key_id`, `secret_access_key`, `path_style`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `otel.ini`                   | Only read by the opt-in `otel` service (`@haraka/otel`, `config/services`; docs/METRICS.md lists the native metrics): `[main] sample_ratio` (1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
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
files it cannot check: those without a schema (a v3 plugin's own ini), and those nothing configured reads. It also
opens the files the server reads at start (tls.ini's key and certificate, the DKIM keys) and checks that the install
and queue directories are writable, as the user that runs it. It prints errors, then notes, one per line, marked
`error:` or `note:` and sorted by file and line, all on stdout. A last `listeners:` line names what the server would
listen on, in config/services order, then HTTP: `<name> <address>`, or `<name> off` for a listener an empty value turns
off (`imap.ini [listener] imap=`); an extension names its services' listeners without a `[listener:<name>]` section
(`PackageExtension.listeners`).

## Standards

RFC 5321 and the SMTP extensions of `@haraka/smtp`; RFC 6409 (submission, `auth=required`), RFC 8314 (implicit
TLS), RFC 4954 (AUTH), RFC 8601 (Authentication-Results), Postfix XCLIENT, the PROXY protocol, RFC 6455 upgrades on the
HTTP listener.

## Depends on / used by

- Depends on: `@haraka/config`, `@haraka/smtp`, `@haraka/message-index` (the MIME parser), `mailauth` (npm);
  `@haraka/postgres` and `@haraka/otel` when installed (optional peers, loaded only when a config selects them);
  the 2.x line of v3's libraries: `@haraka/constants`, `@haraka/net-utils`,
  `@haraka/notes`, `@haraka/results`, `@haraka/utils`. No package of the suite (`test/package-split.test.ts`).
- Used by: haraka-suite and every other published package, through the subpaths above.

## Tests

```sh
node --test 'packages/kernel/haraka/test/**/*.test.ts'
npm run conformance:server-crash   # plugin crashes against the real CLI process
npm run bench:v4                   # v4/v3 ratios against Haraka v3.4.2 (bench/v3)
npm run dev:suite                  # run examples/suite (haraka-suite)
```

## Limits and gaps

- The cross-plugin legacy `deny` detour does not run (each v3 plugin is its own kernel entry).
- With `nodes` > 0 each worker runs its own KV and bans (metrics are aggregated across ready workers by the supervisor over IPC), and forks its own FTS5 process to answer searches;
  with store-sqlite, `search = fts5` and the `in-process` notifier the supervisor does the indexing (one FTS5
  process, kicked by the notifier hub).
- A plain v3 plugin's `server` global is one object per process.

Details: [v3-to-v4.md](v3-to-v4.md) (upgrading from v3), [internals-v3-to-v4.md](internals-v3-to-v4.md) (v3 code → v4 code).

## Core: kernel, definitions and contexts (`src/core`)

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
- Records `decidedBy` (plugin, hook, kind, scope, reason, rule, findings) on every decision. A map finding is recorded as
  its first 64 keys.
- Matches `[policy]` rules (`finding=value`) against a scalar finding, each element of a list finding and each key of a
  map finding (`FindingMap`; Rspamd's `symbols`). The `junk` policy's rules match the same way.
- Publishes `haraka:hook` timings, `haraka:decision`, `haraka:plugin:error` and, for checks, `haraka:check` (the findings,
  or why the check was skipped); `DiagnosticChannels` types the messages and `publishDiagnostic(name, message)` is the
  publisher every package shares (docs/METRICS.md).
- Resolves check `needs` from the session and transaction (`remote.ip`, `helo`, `tls`, `auth`, `envelope.mailFrom`,
  `envelope.rcpts`, `headers`, `body`); a missing need skips the check.
- Runs the deny chain once per refusal (SMTP `deny`); an `accept` from it resumes the chain.
- Aborts `ctx.signal` on handler timeout, phase end, disconnect (`kernel.abort(session)`) and drain.
- Parses `config/plugins` (v3 lines plus `[listener:]`, `[tenant:]`, `[domain:]`, `[account:]` sections, inline
  `on_error` and `timeout_ms`) and resolves each entry to a native definition or a v3 plugin. SMTP resolves listener
  scopes only, so start and `config check` refuse a `[tenant:]`, `[domain:]` or `[account:]` plugin with a hook outside
  local delivery (`deliver_*`), any v3 plugin there, and every `[sender:]` section (`scopeProblem`).
- Provides the runtime pieces every process shares: the logger (text, JSON and logfmt sinks; every line carries its
  connection/transaction ID or a scope marker), typed notes, the haraka-results store and the service registry.

### Public API

- `createKernel(options)`, `Kernel`, `HookTable`, `coreNeeds`, `defaultCrashReply`, `HookContext`,
  `serverContext`/`sessionContext`/`transactionContext`, `resolveScope`, `compileRule`.
- Decisions: `accept`, `reject`, `tempfail`, `disconnect`, `discard`, `quarantine`, `cont`, `reply`, `isDecision`;
  types [`Decision`](../../../docs/reference/generated/objects.md#decision), [`DecidedBy`](../../../docs/reference/generated/objects.md#decidedby), [`RecordedDecision`](../../../docs/reference/generated/objects.md#recordeddecision).
- Definitions: `definePluginFor<H>()`, `defineCheckFor<H, Needs>()`, `definePolicyFor<H>()`. Plugin authors use the
  bound `definePlugin`/`defineCheck`/`definePolicy` from `haraka`.
- Hook map types: `CoreHooks` (`init_*`, `log`), `DecideSpec`, `ProvideSpec`, `TransformSpec`, `LifecycleSpec`,
  `ObserveSpec`, `ContextKind`.
- Session model types: [`Session`](../../../docs/reference/generated/objects.md#session), [`Transaction`](../../../docs/reference/generated/objects.md#transaction), `Envelope`, [`MessageBody`](../../../docs/reference/generated/objects.md#messagebody), [`ChangeLogEntry`](../../../docs/reference/generated/objects.md#changelogentry), and the branded IDs
  ([`SessionId`](../../../docs/reference/generated/objects.md#sessionid), [`TransactionId`](../../../docs/reference/generated/objects.md#transactionid), [`AccountId`](../../../docs/reference/generated/objects.md#accountid), `MailboxId`, `BlobId`, ...).
- Services: `createServiceRef`, `createExtensionPoint`, `provideExtensionPoint`, `ServiceRegistry`, and the refs
  `dnsServiceRef`, `kvServiceRef`, `pubsubServiceRef`, `metricsServiceRef`, `rateLimiterServiceRef`,
  `clockServiceRef`, `certStoresExtensionPoint`. A `KeyValueStore` write takes a TTL in seconds or `KvWriteOptions`
  (`{ ttl, keep }`; `kvTtl` reads the TTL): `keep` marks security state a bounded store never evicts.
- Video calls for bookings (`video.ts`, also `haraka/core/video`): the `VideoProvider` a plugin provides through
  `videoProviderRef` (one per server), with `VideoBooking`, `VideoMeeting`, `VideoRole`, `joinPaths` and
  `VideoProviderError`.
- Delivery event export: `DeliveryEvent` (the versioned event schema), `EventBatch` and `EventSink`, the contract a
  sink of `haraka/bulk-events` implements (a third-party Kafka or ClickHouse sink needs only this package);
  `BOUNCE_CATEGORIES`. Also exported alone as `haraka/core/events` for browser bundles (the admin UI).
- Plugin loading: `parsePluginsFile`, `resolvePlugin`, `loadPlugins`.
- Runtime: `createLogger`, `createScopedLogger`, `logScope`, `textSink`, `jsonSink`, `logfmtSink`, `createNotes`,
  [`defineNote`](../../../docs/reference/generated/objects.md#definenote), `bindResults` (a store with the calling plugin bound; the store is haraka-results, `createResultStore` in
  `@haraka/testing` for tests).
- Errors: `HarakaError`, `AbortError`, `PluginError`, `DEFAULT_ON_ERROR`. `instanceof HarakaError` is also true for
  any Error with a string `code` and a boolean `temporary` (`@haraka/config/schema`'s
  `ConfigError`).
- `retryBusy(fn)`: SQLite setup (the WAL switch, the schema) retried on SQLITE_BUSY, which SQLite returns at once
  when several processes open one new file together.
- Line safety (`line-safe.ts`): `hasControl`, `assertLineSafe` (untrusted text in a line protocol) and
  `assertHeaderField` (a header field stays one field: folding only); both throw `UNSAFE_VALUE`.
- `publicBase(request, publicUrl?, ownHost?)`: the base of a response's absolute URLs, the request's own origin on one
  of the server's names (`OwnHost`, `ServiceContext.ownHost`), else `publicUrl`. `hostTitle(request, ownHost, fallback,
  kind?)`: what a page calls the server, `<host> mail` (or `<host> <kind>`) on one of its names, else `fallback`.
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
  `StoreError`/`StoreErrorCode`, which blob drivers throw. `haraka-suite/store` re-exports them; here so that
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
- draft-degennaro-mta-hooks-02 object model (types only; the client is in `haraka/external`).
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

- Observe hooks run in a microtask after the protocol writes the reply. `observe` returns a promise that settles when the
  handlers have, or at the hook's deadline. SMTP awaits it for `queue_ok`: the next command waits.
- Core defines the service refs only. `haraka` provides DNS, metrics and the clock; KV, pub/sub and the rate limiter
  have no built-in implementation and must be injected (`createServer({ services })`).

## Wire: protocol engines on sockets (`src/wire`)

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

## v3 plugins: legacy runner and compat API (`src/v3`)

Runs Haraka v3 plugins unchanged on v4: the v3 hook runner, the compat `Connection`/`Transaction`/`Plugin` objects,
the v3 logger and the bridge that makes a v3 plugin a kernel plugin. The server process loads v3 plugins through it
whenever `config/plugins` names one; it also carries Haraka v3's bundled plugins (v3 master, 15e2522) as files.

### What it does

- `HookRunner`: a port of v3's `plugins.js` hook loop: v3 return codes and `next()` arguments (including extra args),
  HOOK_NEXT, the `deny` detour, per-plugin `on_error` (default tempfail; `log` crashes stay CONT) and `<name>.timeout`.
- Bridge: `legacyDefinition(plugin, onError?, replan?)` turns a v3 plugin into a kernel definition, in the hook order
  below; pass `replan` (`() => kernel.replan()`) to run a `register_hook` made after the call. `legacyDecision` maps `{retval, msg}` to the decision the kernel records, with the code
  `legacyReplyTable` (`@haraka/smtp`) gives that verdict at that hook (550 and 450 where the table has no cell), so the
  recorded decision and the reply on the wire agree, as `docs/reference/generated/hooks.md` lists.
- Compat surfaces: `Connection` and `Transaction` with v3's fields, `notes`, `results`, `message_stream` (including
  `unpipe`; `get_data` resolves its Buffer and calls a v3 callback; `for await` reads it), v3 address shapes (`LegacyAddress`), and an `outbound` shim whose `send_email` reaches the v4 queue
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
  directory `plugins/<name>/` (loaded by its `main`), the package `<name>`, then this package's `plugins/` (v3 master's
  bundled plugins, unmodified, less those plugins/README.md lists as left out), then the package
  `haraka-plugin-<name>` from this package's own `node_modules`: its `optionalDependencies` are the npm plugins
  Haraka 3.5.4 installed with itself, less `spf`, `dkim` and `rspamd`, which are built in, and `syslog`, which has an
  install script (next point). Packages, and the bases `inherits()` names, resolve as Node does from the install root
  (its `node_modules`, those above it, `NODE_PATH`). A native plugin of the same name in `haraka/plugin-bundled` or the
  server's built-ins takes precedence; an install's own file, package directory or npm package wins over both. The
  exception is a copy of this package's own plugins that npm hoisted beside it and the install's own `package.json`
  does not depend on: one of its `optionalDependencies`, or a dependency of one (`haraka-plugin-spf`, of
  `haraka-plugin-bounce`). A name nothing provides fails the boot; for a plugin of v3's Plugin Registry the error gives
  the `npm install` that provides it.
- `haraka-plugin-syslog` is the one npm plugin v3 installed with itself that this package does not install. Its install
  script builds its native addon where the package ships no prebuilt one (Linux x64 with glibc or musl and arm64 with
  glibc ship one), so `npm install haraka` would run a compiler elsewhere. `npm install haraka-plugin-syslog` in the
  install directory adds it, and it loads as above; a `config/plugins` line `syslog` without it stops the boot with
  that command. Without the addon the plugin logs through `transport=udp` or `tcp`; its README has the commands that
  build it.
- Hook order (v3's): by `register_hook` priority (-100 first; native hooks and checks at 0), then `config/plugins`
  order, then registration order. A `register_hook` after `register()` returns (a callback, an async `register()`)
  joins its chain for the next session phase.
- Renamed v3 names (`renameV3Plugins`): old `config/plugins` entries load under their current plugin (`dnsbl` →
  `dns-list`, `rcpt_to.access` → `access`, ...); `dkim_sign` keeps its name as a native v4 plugin.
- v3 logger with `[conn_id]`/`[txn_id]` from the current scope (`[boot]` outside a session), in text, JSON and logfmt.

### Public API

- `HookRunner`, `LegacyResult` and the runner types.
- `legacyDefinition`, `bindCompat`, `legacyDecision`, `connectionContext`, `runPhase`.
- `Connection`, `createConnection`, `projectConfig`, `Transaction`, `createTransaction`.
- `Plugin`, `loadAndCompile`, `registry`, `newGlobals`, `bundledPluginsDir`.
- `logger`, `pluginConsole`, `LegacyAddress`, `detectShape`, `toShape`, `outbound`.
- `HMailItem`, `hmailFor`, `mxHosts`, `deferredParams`, `bounceParams`, `deliveredParams`, `InvalidQueueAddress`.
- `renameV3Plugins`, `v3Renamed`, `v3Fallbacks` (the `ResolveOptions` v3 searched after the install), `pluginMissing`.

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
the bundled v3 plugins through `createServer`; `plugin-suites.test.ts` runs v3's own tests of them. The v3.4.2-vs-v4 run of npm plugins is `test/parity/npm-plugins.ts`. The runner is
on the 100% coverage list.

### Limits and gaps

- Not ported by design: `queue/smtp_bridge` (needs the client's password), vpopmaild's `sysadmin` CRAM-MD5,
  INTERNALCMD.
- Not built: LMTP to a unix socket (`lmtp.ini path=`), `haraka -t` and `-p`, `server.http.app` (express) for v3
  plugins, `hmail.path`, hooks registered after `register()` returns.
- v4 behaviour changes for v3 operators: [packages/kernel/haraka/v3-to-v4.md](v3-to-v4.md).

Details: [docs/reference/v3-plugin-parity.md](../../../docs/reference/v3-plugin-parity.md).

## Queue: the QueueStore contract and the file queue (`src/queue`)

The `QueueStore` contract, the outbound hook types and the filesystem queue store. The server process (and each
worker when `nodes` > 0) opens the store; SMTP acceptance enqueues into it, and `haraka/outbound` and the local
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
- `partition: { index, count }` (the workers of `nodes` > 0): an item's file lives in `p<n>/`, n its id's hash
  (`partitionOf`, FNV-1a) modulo `count`. The store leases, announces and expires only the items of `p<index>/` and
  watches only that directory (and the queue directory, for `.suspended.json`), so a change wakes only its owner. A
  worker makes an enqueue durable in its own directory (one directory fsync for all its enqueues), then moves each
  other worker's item into that worker's directory by rename. Leases stay in memory as with `exclusive` (after a
  worker crash its leased items are ready again, with no `deferred` for the lost attempt), so only the owner knows
  them: `remove`, `quarantine`, `retryNow`, `rebind` and `bounceMatching` through another worker go to the owner
  (`admin`; the server relays them over IPC through the supervisor, `createQueueAdminBridge`), which applies them as
  for its own call (a leased item is left alone, or its attempt ends as lost). A worker that is not running fails the
  change at once, one that does not answer within 30 s after it: `queue partition <n>: owner not responding`. A worker
  reads and keeps in memory only its own items. Reads (`get`, `list`, `stats`, `summary`) also read the other
  directories, anew for each call, so an item another worker holds shows as ready. Each scan (at open, then every
  `rescanMs`) reads the worker's own directory and the directories no worker owns: the queue directory (a flat queue:
  `nodes=0`, or alpha.13 and before; v3 files included) and each `p<n>/` beyond `count`. It moves its own items found
  there into its directory, and the other partitions' items in its directory (another `count`, a move cut short by a
  crash) to theirs, one rename per file decided by the file name, unread; their owner then learns of them by its
  watch. A lease file of an older version still running stays until it ends or expires. A store without `partition`
  moves the items of any `p<n>/` back the same way. A dead worker's items wait for its restart (the supervisor
  restarts the same index).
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
- With `partition`, the item files and their temp files are in `p<n>/` subdirectories; `.suspended.json` stays in the
  queue directory.
- v3 files (`<queueTime>_<nextAttempt>_<attempts>_<pid>_<uniq>_<counter>_<host>` and the pre-2017 4-field form) are
  `remote` items with id `v3.<queueTime>.<pid>.<uniq>.<counter>`. Every recipient is `pending` (`deferred` when
  attempts > 0): v3 kept no per-recipient state.

### Public API

- `queueStoreRef` (`queue.store`): the [`ServiceRef`](../../../docs/reference/generated/objects.md#serviceref) the server provides.
- `hintQueue(store, target)`, `QUEUE_HINT`, `isQueueHint`, `QueueHintMessage`, `QueueHintTarget`.
- `createFsQueueStore(options)`, `FsQueueStore`, `FsQueueStoreOptions` (`dir`, `host`, `clock`, `log`, `fsync`,
  `onAttemptEnd`, `commitMs` 5 min, `watch`, `exclusive`, `partition`, `admin`, `rescanMs` 30 s, `tmpMaxAgeMs` 1 h);
  `FsQueueStore.applyAdmin`, `QueueAdminOp`; `partitionOf(id, count)`; `makeAddress` (the core [`Address`](../../../docs/reference/generated/objects.md#address) over plain fields, for stores that keep items as data).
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
  `LocalRecipientsEnded`; `haraka-suite/deliver`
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

The FS and SQLite queues are for one host; several hosts use `store = postgres` with `[postgres] shared = true`.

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
- Full rescans read the whole directory (a partitioned store reads only its own and the unowned ones).
- Admin reads of a partitioned store read every other partition's files on each call.
- A partitioned store whose watch misses an event (or fails) learns of a peer's enqueue only at the next rescan.
- On macOS, a watch started anywhere in the process restarts libuv's FSEvents stream, and changes made meanwhile reach
  the other watches only at the next rescan.

## SQLite queue store (`src/queue-sqlite`)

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

## Blob store on files (`src/blob-fs`)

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

- One file fsync per new blob caps throughput at a few hundred new blobs per second; `haraka-suite/blob-pack` is the
  batched alternative.
- Power loss is not tested (kill -9 only). On macOS, libuv's fsync is `F_FULLFSYNC`.

## Blob store on S3 (`src/blob-s3`)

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

## Redis and Valkey client (`src/redis`)

A small Redis and Valkey client over `node:net`: RESP2 encoding and parsing, and commands with replies. Used by
`haraka-suite/notify` (pub/sub), `haraka/shaping-cluster` (shaping state), `haraka/ban` (its key-value store) and the
plugin-facing service below.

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
- `redisConfigShape`, `redisConfigSchema`, `redisEndpointOf(config)`: `redis.ini`.

### Redis for plugins (`redisServiceRef`)

The server provides `redisServiceRef` (id `core.redis`, exported by the root `haraka`) for native plugins, unless an
embedder injects its own. It is a typed, promise-based client over `createRedisClient`: `get`, `set` (with a TTL),
`del`, `incr`, `expire`, `ttl`, `mget`, `hget`, `hset`, `hgetall`, `hincrby`, `hdel`, `command(args)` for the rest and
`multi()` for a MULTI/EXEC transaction. Values are strings. Failures are `HarakaError`s: `REDIS_COMMAND` for an error
reply, `REDIS_UNAVAILABLE` (temporary, naming host:port) for a connection that is down. The guide has the details
([Redis](../../../docs/guide/plugins/writing.md#redis)). Pub/sub, TLS, Cluster and Sentinel are not in it.

- It opens no connection until the first command, reconnects with the raw client's backoff, and each worker process
  has its own connection. The server closes it at shutdown.
- `redis.ini` is read at start (v3 `haraka-plugin-redis` keys: `[server]` `host`, `port`, `db`, `username`, `password`
  over `[opts]`). A reload that changes them replaces the connection on the next command.

### Configuration

`redis.ini`, read by the server for `redisServiceRef`; none by the raw client.

### Standards

- Redis RESP2; works with Valkey.

### Depends on / used by

- Depends on: nothing.
- Used by: `haraka-suite/notify`, `haraka/shaping-cluster`, `haraka/ban`.

### Tests

```sh
node --test 'packages/kernel/haraka/test/redis/*.test.ts'   # starts and removes a valkey/valkey container (Docker)
```

### Limits and gaps

- One endpoint: no TLS, Redis Cluster or Sentinel. RESP3 is not negotiated.

## Outbound delivery (`src/outbound`)

Outbound mail delivery: MX routing, connection pools, retries, DSNs, TLS policy (MTA-STS, DANE, REQUIRETLS, TLS-RPT)
and DKIM signing. The built-in `outbound` service (`config/services` line `outbound`) runs in the server process and
delivers the queue's `remote`, `dsn` and `report` items over the SMTP client engine.

### What it does

- MX: preference order with random ties, implicit MX, Null MX (556 5.1.10), NXDOMAIN bounces, every other DNS error
  defers; address literals; IPv4/IPv6 order (`address_preference`); unless `local_mx_ok`, an MX on
  this host (a loopback, link-local or interface address) ends the list: MX hosts not preferred over it are skipped
  (RFC 5321 §5.1).
- SMTP client over `@haraka/smtp` and `haraka/wire`: EHLO with HELO fallback, LHLO, pipelined MAIL/RCPT/DATA,
  STARTTLS and re-EHLO, AUTH PLAIN/LOGIN, SIZE/8BITMIME/SMTPUTF8/DSN/REQUIRETLS only where offered, RFC 5321
  §4.5.3.2 timeouts.
- Transport: tries every MX and address; connection failures move on, transaction replies are final; per-recipient
  outcomes: any 2xx to RCPT accepts, and a 552 to RCPT defers (RFC 5321 §4.5.3.1.10: a recipient limit).
- Pools: RSET on checkout, `max_messages` per connection, idle QUIT; reuse only when the TLS policy is still met.
- Scheduler: per-destination leases, `max_connections`, `max_per_destination`, per-class limits (`dsn`, `report`);
  a throttle reply halves a destination's limit; wakes on `onReady` plus a poll; crash → defer → quarantine after N.
  An outcome the queue fails to record is written again while the lease lasts, never deferred as a crash (that would
  resend what the peer took); unrecorded, its lease expires into a deferral.
  With traffic shaping on, also limits per (egress source, MX site) (below).
- Retries: a 5xx reply bounces, a 4xx one is retried on the schedule (`*n` repeats, jitter); the reply's bounce
  category (below) says how: `rate_limit` and `reputation` (and any 421) back off (the destination's concurrency
  halves, at least 10 minutes), `greylist` waits at least 5 minutes. Past `max_age` it bounces 5.4.7 with the last
  error.
- DSNs: RFC 3464 multipart/report (its text us-ascii, or quoted-printable UTF-8; `BODY=8BITMIME` when it returns 8-bit content; RFC 6533 `message/global-delivery-status`, `message/global` and `message/global-headers` for UTF-8 addresses and headers), RET FULL/HDRS, ENVID, ORCPT, NOTIFY; one delay DSN per recipient after
  `delay_notice`; `relayed` DSNs; null-sender mail never bounced; DSNs queued as class `dsn` (class `local` for a
  sender with a mailbox here) and DKIM-signed from the key store (`dkimKeyStoreRef`, e.g. the `haraka-suite/onboard/dkim`
  service, else the files in dkim_sign.ini `keys_dir`, as `dkim_sign` reads them; no key: unsigned), with the keys of `main.me`, else of its
  nearest parent domain with keys (relaxed DMARC alignment); TLS reports too. Before signing, the `beforeQueue` option
  runs on each (haraka runs v3 plugins' `pre_send_trans_email` there, so haraka-plugin-dkim signs them as in v3); a message it
  marked `notes.dkim_signed`, or one already signed for that domain, is not signed again. The same builder reports the delivery
  step's bounces and `delivered` notices (`dsnReporterRef`). Each failed or delayed recipient carries the reply that
  ended it, in the text and in `Diagnostic-Code`, local reasons included; `Remote-MTA` only for a peer's reply.
- TLS policy, strictest wins: opportunistic (with cleartext fallback), verify, MTA-STS (discovery, HTTPS fetch,
  cache in KV or memory, enforce filters MX, testing only reports), DANE (TLSA DANE-EE/DANE-TA against a validating
  resolver), REQUIRETLS (5.7.30), `TLS-Required: No` waiver.
- TLS-RPT: collects RFC 8460 results and, when enabled, sends daily reports by HTTPS POST or mail (gzip).
- Smarthost (`[relay]`): host, port, AUTH, LMTP, implicit TLS.
- Hooks: `send_email`, `route`, `get_mx`, `tls_policy`, `select_egress`, `deferred`, `bounce`, `delivered`,
  `delayed`, with one terminal event per recipient per attempt. `route` runs on every attempt: a `relay` skips
  `get_mx` and DNS, `reject` bounces and `tempfail` defers. `deferred` may `discard`, or `tempfail` with
  `retryAfter` to set the next attempt; `bounce` runs before the DSN is queued and `discard` sends none. An MX with
  `lmtp` is delivered by the `lmtp` transport.
- An item an operator bounced (`bounceMatching`: the destination's `bounce` reason) bounces every pending
  recipient with `550 5.3.0 <reason>` before `send_email` or shaping: the `bounce` hook and DSNs run as for any
  permanent failure.
- A v3 hook's `HMailItem` parses the item's addresses in postel mode: a sender an SRS forward rewrote with a
  local part over 64 octets goes out, as v3 sent it. An address that is no address even then bounces the item with
  `550 5.1.3` (a recipient) or `5.1.7` (the sender) without running the hooks.
- `dkim_sign` plugin (`queue_outbound`): DKIM-signs relayed mail for the From domain (else the envelope
  sender's) with every key of that domain: RSA-SHA256 and Ed25519-SHA256, simple/relaxed, oversigning, `x=`; keys from
  `dkimKeyStoreRef` or `config/dkim/<domain>/<selector>.pem`. Skips a message with `notes.dkim_signed`; signs a domain
  once per message also beside the v3 `dkim.ini [sign]`.
- Log lines of a delivery carry `queue_id`, `trace_id`, the original `txn_id` and `tenant`; `haraka:delivery:start`/`end`
  diagnostics channels mark each attempt, the end one with the recipients by outcome, the destination's provider group
  (`providerOf`), the attempt's time and the item's age (docs/METRICS.md).
- Event export channels (`RecipientsEnded`, published once the queue recorded the outcome, with the item, the
  attempt, the `Message-ID`, each recipient's reply and host, the MX site and egress source):
  `haraka:delivery:delivered`, `haraka:delivery:deferred` (with `nextAttemptAt`; a crashed attempt too),
  `haraka:delivery:bounced` (also recipients a `deferred` handler discarded), `haraka:delivery:expired` (past
  `max_age`). `queueDsn` publishes `haraka:dsn:queued` for every DSN. A `send_email` DELAY or a shaping delay is not an
  attempt and publishes nothing. Without a subscriber nothing is built and the `Message-ID` is not read; with one it is
  taken from the body as the transport sends it, read again only when the attempt sent no data.

### Public API

- Service: `outboundService(options?)` → `ServiceFactory` (options `transports`, `dialer`, `stsFetch`, `ca`,
  `hostname`, `configDir` for dkim_sign.ini `keys_dir`, `beforeQueue` for generated mail). Needs `queueStoreRef` and `dnsServiceRef`; uses `kvServiceRef`, `clockServiceRef`,
  `metricsServiceRef`, `directoryServiceRef` and `dkimKeyStoreRef` when present; `shaping` gives a supervised worker
  its `ShapingBackend` (`ipcShapingBackend`) and the worker count. Provides `tlsReportsServiceRef`,
  `dsnReporterRef` (DSNs for the delivery step's final outcomes) and `egressAdminRef` (`EgressAdmin`: the shaping view,
  operator overrides and source quarantine, for the admin API). `main.me` defaults to the server's name (config/me).
- `dkimSignPlugin(options?)`, `dkimKeyStoreRef`, `dkimSignConfigShape`, `fileKeyStore`, `memoryKeyStore`,
  `signMessage`, `signHeaders`, `BodyHasher`; `withSignatures` (adds no second signature for a domain) and
  `signAuthored` (for the From domain: mail a user wrote outside SMTP).
- `queueDsn`, `notifies`, `dsnReporter`, `dsnReporterRef`, `DsnReporter`.
- Building blocks: `OutboundRunner`, `SmtpTransport`, `ConnectionPool`, `StsResolver`, `httpsStsFetch`,
  `TlsReportCollector`, `sendTlsReports`, `stubResolver`, `matchTlsa`, the MX resolver, the DSN builder,
  `retryClass` and `planRetry`, `outboundHookTable`, `deliveryContext`.
- Traffic shaping: `TrafficShaper`, `SiteResolver`, `compileShaping`, `validateLayer`, `mergeLayers`,
  `MemoryShapingCoordinator`, `ShapingBackend`, `ipcShapingBackend`, `shapingHub`, `overrideId`, `fireOverride`,
  `forgotten`, `warmupGrant`, `warmupPeriods` (the coordinator's rules, for cluster backends), `parseOverrideRequest`,
  `manualOverride`, `egressAdmin`, `TokenBucket`, `parseRate`.
- Bounce classification: `classifyReply`, `shippedBounceRules`, `loadBounceRules`, `compileBouncePack`,
  `validateBouncePack`, `parseReplyText` (the categories: `BounceCategory` and `BOUNCE_CATEGORIES` in `haraka/core`).
- `outboundConfigShape`, `toSettings`, `hostPort`.

### Configuration

`outbound.ini` (every key has a default; `enabled`, scheduling, retry, DSN and TLS settings follow reloads, pool and
timeouts apply at start). `enabled=false` on a reload stops new deliveries; attempts in flight finish:

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `enabled` (true), `me` (host name), `max_connections` (100), `max_per_destination` (10), `address_preference` (`prefer-ipv4`; `prefer-ipv6`, `ipv4`, `ipv6`), `local_mx_ok` (false), `mx_address_limit` (10: MX hosts looked up and addresses tried per attempt; 0 no limit), `lease` (10m), `poll` (5s) |
| `[classes]` | `dsn` (2), `report` (2) |
| `[pool]` | `max_messages` (100), `idle` (30s) |
| `[timeouts]` | `connect` (30s), `greeting` (5m), `command` (5m), `data_end` (10m) |
| `[retry]` | `schedule` (`1m,5m,10m,20m,40m,1h*2,2h*2,4h*4,8h*12`), `max_age` (5d), `delay_notice` (4h), `quarantine_after_crashes` (5) |
| `[dsn]` | `ret` (`HDRS`), `max_full` (10MB), `unverified` (`drop`; `send`): automatic mail to an unverified envelope sender, see below |
| `[tls]` | `mode` (`opportunistic`: a new cleartext connection only after STARTTLS is refused, the handshake fails or the TLS session closes before its first reply; `none`, `required`: STARTTLS with any certificate, else the next MX; `verify`), `verify_domains`, `no_tls_domains` (recipient domains), `verify_hosts`, `no_tls_hosts` (MX names, addresses, CIDRs), `key`, `cert` (client certificate PEM files in config/, read and checked at start, sent when an MX asks), `mta_sts` (true), `dane` (false), `dane_resolver`, `min_version` (`TLSv1.2`), `ca` |
| `[tls_rpt]` | `enabled` (false), `org`, `contact`, `from` |
| `[fairness]` | `weights` (none): shares of a busy destination, `<tenant>/<campaign>:<n>` or `<tenant>:<n>` (`/<campaign>` without a tenant), 1 to 1000; unlisted 1 |
| `[relay]` | `host`, `port` (25), `user`, `pass` (sent only over TLS unless `[tls] mode=none`), `lmtp` (false), `implicit_tls` (false) |
| `[shaping]` | `enabled` (false): traffic shaping, see below; `backend` (`memory`; `postgres` or `redis`: shared by a cluster), `url` (required for `postgres` and `redis`), `schema` (`haraka_shaping`, postgres), `prefix` (`haraka:shaping:`, redis), `poll` (1s) |

v3's keys (top level or `[main]`) are read for the v4 key they map to when that is unset: `disabled`, `tls` (`verified` is `verify`), `enable_tls`,
`concurrency_max`, `inet_prefer`, `connect_timeout`, `pool_timeout`, `temp_fail_intervals`, `maxTempFailures`
(`outboundConfigSchema`; the table is in packages/kernel/haraka/v3-to-v4.md). v3 tls.ini `[outbound] force_tls_hosts`
(else `[main]`'s) and `no_tls_hosts` fill both the domain and the host lists when those are unset, and its `key`, `cert`
the client certificate.

Per MX address, strictest wins (`hostPolicy`): a `verify_hosts` match raises the policy to at least `verify`; a
`no_tls_hosts` match, else a `get_mx` answer's `tls` (v3 `mx.tls`), replaces `[tls] mode` for that MX, but never a
policy a domain list, MTA-STS, REQUIRETLS, DANE or a `tls_policy` plugin set.

**Fair scheduling.** The queue keeps each tenant, campaign and egress pool of a destination as a ready queue of its
own. Where they share one room, each lease is shared between them in smooth weighted rotation by `[fairness] weights`,
the queues of one campaign (its domains and pools) taking turns, so a large campaign cannot starve a small one or
another tenant's mail. With shaping the room is the MX site's: a campaign to fifty Workspace domains and one to a single
domain of the same site get their weights' shares of the site. Without shaping it is `max_per_destination`. Each
destination keeps its own limit either way. Mail with no tenant, campaign or pool is one queue, scheduled as before.

**Backscatter rule.** `queueDsn` makes
every DSN, from this runner and from the delivery step's `DsnReporter`. When the queue item's envelope sender is not
verified (received unauthenticated, no SPF pass, no aligned DKIM pass: the `sender_auth` note, `senderVerified` in
`haraka-suite/deliver`), it sends no `delivered`/`relayed` report, sends `failed`/`delayed` reports only with
`[dsn] unverified = send` and then headers only, and otherwise logs `… DSN for … not sent: sender not verified …`
with the item's `queue_id`. `DsnReporter.unverified` gives the setting to the vacation and SRS paths.

`dkim_sign.ini [main]`: `canonicalization` (`relaxed/relaxed`), `headers`, `oversign`, `expire` (0 = no `x=`),
`keys_dir` (`dkim`, relative to the config directory). Add `dkim_sign` to `config/plugins` to sign.

### Traffic shaping

Off by default (`outbound.ini [shaping] enabled = false`): delivery then keeps v3's limits per destination and makes no
extra DNS lookup. On, it adds limits per **egress path**, an (egress source, MX site) pair:

- **MX site**: the MX hosts a domain's mail goes to. A provider site from the rules (`google` for every Gmail and
  Workspace domain), else the sorted MX host set (`mx:mx1.example.net,mx2.example.net`), so domains sharing MX hosts
  share one limit. A smarthost is `relay:<host>:<port>`; a domain with `mx_rollup: false`, an address literal or a
  failed MX lookup is `domain:<name>`. Sites are cached for the MX TTL (1 min – 1 h, 50k domains).
- **Egress sources and pools**: a source is a local address with its EHLO name (its PTR), optional warm-up schedule;
  a pool is a weighted list of sources, picked in smooth weighted rotation among those with room now. An item's pool
  is the one it is bound to (`Destination.pool`: bulk-inject's `pool`, or `rebind`), else the pool header
  (authenticated senders only; the header is removed before delivery), else `pool_selection` by its campaign, tenant,
  sender's domain and recipient domain, else `default`. A `select_egress` plugin sees that choice and may name another
  pool; a name the rules do not define keeps the choice. A suspended pool (`QueueStore.suspend({ pool })`) holds the
  items so routed too: each is put off (`delayed`, no attempt used) until the suspension ends, or for a minute at a time
  while it lasts until resumed. A suspension reaches the workers within a second. Without sources there is one, `default`, with the system's
  address and `main.me`.
- **Warm-up caps** (`per_hour`, `per_day`, by UTC hour and day) hold for the host, or for the cluster with a shared
  `[shaping] backend`: each delivering process asks the coordinator for sends in blocks of 1% of the smaller cap (1 to
  100) and they count as sent when granted. So the caps are never exceeded; a process can strand up to one block when
  a period ends. While a shared backend is unreachable, a warm-up source sends nothing.
- **Limits per path**: `max_connections` (one source to the site), `max_site_connections` (all sources),
  `max_connection_rate`, `max_message_rate` (token buckets; `100/s`, `10/min`, `5000/h`, `500/day`, bursting at most 50 ms
  worth, or one message per worker, so no second exceeds the rate by more than 5 %), `max_deliveries_per_connection` (replaces `[pool] max_messages`). Under `smtp.ini nodes = N` the
  workers split every connection limit so their parts add up to it, and each gets the part of a rate its connections
  are of the site's. With the file queue every worker gets a part (with 12 workers, 20 is 8 × 2 + 4 × 1), as each
  delivers only its own items; a limit smaller than the worker count is lent instead, one connection with its part of
  the rate for a second at a time, by the supervisor to the workers that ask, in turn. With the
  SQLite queue, where every worker leases every item and hears of new ready mail, a site's limits go to as few workers
  as hold 4 connections each (with 16 workers, 20 is 5 × 4 and 10 is 2 × 5): one connection per worker would hold
  each lease behind the attempt before it. The message tokens of room the scheduler holds are taken when it starts
  leasing, so a bucket refills while the store leases.
- **Automated backoff**: automation rules match the deferral and bounce replies of a path in a sliding window, by
  `match` (re2js regexes on `<code> <enhanced> <text>`), `category` (bounce categories, below) or both; at `threshold` matches within `window` the coordinator sets an override for `duration`:
  `throttle` (lower limits on the path), `suspend` (the path), `suspend_site` (every source to the site) or
  `suspend_source` (the source everywhere: its IP is blocklisted). Any MX host chooses its replies, so on a provider
  site only replies from hosts its MX rule matches count, and elsewhere a rule acts on that site alone
  (`suspend_source` suspends the path). A rule fires once per episode: matches while its
  override is live, or from attempts that started before it, do not count. A repeat within one duration after the
  override ended doubles the duration, up to 8 times. The coordinator runs in the supervisor and reaches every worker over IPC (in the process
  itself without a supervisor); `ShapingBackend` is the interface a cluster backend implements. With `[shaping] backend
  = postgres` the coordinator keeps its state in Postgres or YugabyteDB, with `redis` in Redis or Valkey
  (`haraka/shaping-cluster`), shared by every host that names the same `url` and `schema` (or `prefix`); each host
  reads the overrides every `poll` (1 s).
- Leasing waits for room: the runner leases no more items of a site than its paths can take now, and an item whose
  pool has no room after all is put off (`delayed`) without using an attempt.

Rules are YAML or JSON with `version: 1`: the shipped baseline (`data/shaping.yaml`: Gmail, Microsoft 365, Outlook.com,
Yahoo/AOL, iCloud, Fastmail, Proofpoint, Mimecast; by default, 3 `reputation` replies within an hour take a source out
of rotation for an hour), then `config/shaping.json`, then `config/shaping.yaml`, each
merged over the one before and reloaded live (a bad reload keeps the old rules). Every regex is compiled with re2js
(linear time). `haraka shaping import kumo <shaping.toml>` converts a KumoMTA shaping file.

```yaml
version: 1
default:                    # every site; limits merge key by key, automation is appended
  max_connections: 10
  sources: { ip2: { max_connections: 2 } }
sites:
  google:
    mx_suffix: [.google.com, .googlemail.com]   # or `mx:` re2js regexes
    max_message_rate: 100/s
    automation:
      - { match: '^421 4\.7\.28 ', threshold: 3, window: 10m, action: throttle, max_connections: 2, duration: 30m }
      - { category: reputation, threshold: 5, window: 1h, action: suspend, duration: 1h }
domains:
  example.net: { mx_rollup: false, max_connections: 1 }   # rollup (default): applies to the domain's site
sources:
  ip1: { address: 192.0.2.10, ehlo: mta1.example.com }
  ip2:
    address: 192.0.2.11
    ehlo: mta2.example.com
    warmup: { start: 2026-12-01, schedule: [{ day: 1, per_hour: 50, per_day: 500 }, { day: 8, per_day: 5000 }] }
pools:
  default: [ip1]
  bulk: [{ source: ip1, weight: 1 }, { source: ip2, weight: 3 }]
pool_selection:
  header: X-Haraka-Pool
  campaigns: { dec-promo: bulk }
  tenants: { acme: bulk }
  sender_domains: { news.example.com: bulk }
```

`replace_base: true` on a site or domain entry drops the earlier layers' entry; `sources` and `pools` entries replace
earlier ones by name.

Operators (the admin API core, `haraka`):

- `GET /api/v1/outbound/shaping` shows the sources (warm-up day and caps, sent and left today, quarantine), pools,
  busy sites with their limits, and the live overrides, as one worker sees them. Sent counts are the host's (or the
  cluster's, with a shared backend) as of that worker's last warm-up grant.
- `GET`/`POST /api/v1/outbound/shaping/overrides`, `DELETE .../overrides/:id`: list, add or end an override. A request
  is `{ action, source, site, duration, reason, ...limits }` (limits as in a rules file); it gets `rule: admin`, lasts
  at most 30 days, and replaces the operator's last override of the same action and scope. At most 1000 operator
  overrides are live at once. Any override can be ended, an automated one included.
- `POST`/`DELETE /api/v1/outbound/sources/:name/quarantine`: take a source out of every pool (`suspend_source`,
  `{ reason, duration }`, default 30 days) or end every quarantine of it. Traffic moves to the pool's other members.

Overrides go through the coordinator, so they reach every worker and, with `backend = postgres`, every host. Metrics: `outbound_shaping_delayed_total{reason}`,
`outbound_shaping_matches_total{action}`, `outbound_shaping_overrides{action}`, `outbound_egress_attempts_total{source}`.

### Bounce classification

Every failed recipient (deferred, bounced or expired) gets a **category** read from its reply by bounce rule packs:

| Category | Meaning |
| --- | --- |
| `invalid_recipient` | the mailbox or its domain does not exist, or is disabled |
| `mailbox_full` | the mailbox is over its quota |
| `spam` | the message was judged spam or phishing |
| `reputation` | the sending IP or domain is blocked for its reputation or a blocklist listing |
| `policy` | the receiver's local policy refused the mail |
| `rate_limit` | too much mail or too many connections, too fast |
| `dns` | a DNS lookup failed, or a record the receiver requires (PTR, the sender domain) is missing |
| `auth` | SPF, DKIM or DMARC failed or is missing |
| `greylist` | the receiver asks for a retry later, as anti-spam (greylisting) |
| `transient` | a temporary failure at the receiver or on the way to it |
| `content` | the message itself: its size, format, headers or attachments |
| `virus` | malware was found in the message |
| `other` | none of the above |

A pack is YAML or JSON with `version: 1`; its rules are tried in order and the first that matches decides. A rule
names a `category` and at least one of `code` (reply codes `550` or classes `5`), `enhanced` (status codes `5.1.1`,
`x.2.2` for either class, `5.1.*` for any detail) and `match` (re2js regexes on `<code> <enhanced> <text>`, as for
shaping automation); a rule needs every condition it gives, and one of a list. No match: `transient` for a 4xx reply,
`other` for the rest. Only the first 512 characters of a reply are read. An enhanced code a peer sent without
offering ENHANCEDSTATUSCODES is read from the text.

```yaml
version: 1
pack: mine            # rule ids are <pack>/<index>
rules:
  - { category: rate_limit, code: 421, match: '(?i)slow down' }
  - { category: mailbox_full, enhanced: [x.2.2] }
```

The operator's packs come first: `config/bounce_rules.yaml`, then `config/bounce_rules.json` (reloaded live; a bad
pack fails the boot, and a bad reload keeps the rules in use). Then the shipped packs (`data/bounce/`, MIT), written
from the providers' public postmaster pages: Gmail, Microsoft 365 and Outlook.com, Yahoo and AOL, Apple iCloud,
Comcast, GMX and WEB.DE, Orange, Mail.ru, Yandex, AT&T, Proofpoint, Mimecast, Zoho and Tencent QQ, then
`general.yaml` last (RFC 3463 codes and common MTA wording). `haraka shaping classify [-c <dir>] '<reply>'` shows
the category and rule of one reply line or DSN `Diagnostic-Code`, with the install's packs:

```sh
$ haraka shaping classify '421 4.7.28 Gmail has detected an unusual rate of email.'
rate_limit (gmail/4): too much mail or too many connections, too fast
```
`test/fixtures/bounce-corpus.yaml` holds the reply lines each rule is tested against.

The category goes with the recipient everywhere its outcome goes: `QueueRecipient.category` next to `lastReply` (the
admin API's queue listing), `category` on each recipient of the `haraka:delivery:deferred`, `bounced` and `expired`
channels and so on exported events (`haraka/bulk-events`), `failures` by category on `haraka:delivery:end` (metric
`haraka_delivery_failures_total{result,category,provider}`), shaping automation rules (`category:`), and
`haraka/suppression`, which counts a 5xx reply of `[bounce] categories` (default `invalid_recipient`) as a hard
bounce. A recipient past `max_age` keeps the category of its last deferral.

### Standards

RFC 5321, 1870, 2033, 2034, 2920, 3207, 3461 and 3464 (DSN), 3463, 3834, 4954, 6152, 6376 (DKIM), 6522, 6531, 6533,
7505 (Null MX), 7672 (DANE for SMTP), 8301, 8314, 8460 (TLS-RPT), 8461 (MTA-STS), 8463 (Ed25519 DKIM), 8689
(REQUIRETLS).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/queue` (sender verdict),
  `@haraka/smtp`, `haraka/wire`, `haraka/sasl`, `haraka` (service types), `re2js` and `yaml` (shaping rules, bounce rule packs), `libqp` (DSN text).
- Used by: `haraka` (built-in `outbound` service and `dkim_sign` plugin), `onboard` (DKIM keys), `plugin-bundled`.

### Tests

```sh
node --test 'packages/kernel/haraka/test/outbound/**/*.test.ts'
node conformance/outbound/postfix.ts      # black-box delivery to Postfix in a container (Docker)
node bench/outbound/run.ts --messages 2000
```

The tests deliver to a v4-engine SMTP sink over TCP (`conformance/outbound`), with a fake DNS zone and a test CA.

### Limits and gaps

- The crash count for quarantine is in memory; a restart resets it.
- After a mid-DATA failure the next MX is tried on the next attempt.
- An expired lease from a crashed process becomes a deferral in the store; outbound fires no `deferred` hook for it.
- DANE needs a DNSSEC-validating resolver on a trusted path (`dane_resolver`).
- Shaping: the site of an item is known before leasing, its pool only after (it may depend on a header), so with
  several pools a leased item can find its own pool full and is put off; limits are per host (shared by workers), not
  per cluster; the `route` and `get_mx` hooks do not change the site an attempt was counted against.

## SASL (`src/sasl`)

The SASL engine every protocol authenticates through, split from `haraka-suite/auth` so `haraka` (the MTA) carries it
without the directory, web sessions or their dependencies. `haraka-suite/auth` re-exports all of it.

### What it does

- SASL mechanisms PLAIN, LOGIN, SCRAM-SHA-256(-PLUS), OAUTHBEARER, XOAUTH2, CRAM-MD5 and EXTERNAL over one
  `Authenticator` (throttle, disabled principals, app-password scopes, the TOTP rule, authzid, failure sinks), and
  `createSaslService`.
- Passwords: scrypt PHC strings and OpaqueString normalisation; SCRAM keys; CRAM-MD5 contexts.
- The directory interface (`DirectoryBackend`, `Principal`, …) and the refs `saslServiceRef`, `directoryServiceRef`,
  `authFailureSinkRef`, `authPolicyRef` (the server's auth.ini policy, which every auth plugin's `Authenticator` takes).

The v3 `auth/*` plugins in `haraka/plugin-bundled` build their `Authenticator` from it. `haraka-suite/auth`'s README
describes the behaviour in full.

### Depends on / used by

- Depends on: `haraka/core`.
- Used by: `haraka`, `haraka-suite/auth`, `haraka/outbound`, `haraka/plugin-bundled`.

## Suppression lists (`src/suppression`)

Per-tenant suppression lists for senders: addresses and domains mail is no longer sent to, added by hard bounces,
feedback-loop complaints (RFC 5965 ARF), one-click unsubscribes (RFC 8058) and operators. Part of `haraka` (the MTA),
so it runs without haraka-suite. Off unless `config/services` lists `suppression`; an install without it runs exactly
as before.

### What it does

- **The list** (`suppressionListRef` in `haraka/core`): entries `{ tenant, target, reason, source, created, expires }`.
  `target` is a lower-cased address or a domain (covering every address in it); `reason` is `bounce`, `complaint`,
  `unsubscribe` or `manual`. Each tenant has its own list; `null` is the install's own. Matching ignores case. An entry
  past `expires` no longer applies and is deleted within the hour.
- **SMTP RCPT** (haraka's session): a relaying session's recipient found on the session tenant's list gets
  `550 5.7.1 <addr> is on the suppression list (<reason>)`; with `action = drop` it is accepted and discarded. A list
  that cannot be read answers 451 4.3.0. Inbound mail is not checked.
- **Injection** checks the list before it queues each recipient (`check`, `action`).
- **Hard bounces**: the service subscribes to `haraka:delivery:bounced` (`haraka/outbound`). A 5xx reply whose
  bounce category (`haraka/outbound` README, Bounce classification) is one of `[bounce] categories` counts against
  the recipient; `threshold` of them within `window` add a `bounce` entry. The default, `invalid_recipient`, is a
  mailbox or domain that does not exist or is disabled (RFC 3463 X.1.x and 5.2.1, and the providers' wording for
  them); a refusal for the message, the sender or its IP says nothing certain about the address.
- `fbl` plugin (feedback loops, in `config/plugins`): takes mail to `[fbl] addresses` in the session (its
  `queue` hook, which takes the message for every recipient), reads the ARF report (also when forwarded inside another message), and adds a `complaint` entry for
  each complaining recipient of a proven report when the feedback type is in `[fbl] types`, at most 5 per report.
  Anyone can mail a report, so the plugin takes one only with proof:
  - The reported message carries this server's one-click unsubscribe URL (`List-Unsubscribe`, which `bulk-inject`
    adds with `unsubscribe: { builtin: true }`). Its HMAC token names the recipient and tenant, so those are the
    complaint; addresses in the report's fields are ignored. A POST to the same URL would suppress them already.
  - Or the reported message's `Return-Path` (or the report's `Original-Mail-From`) is a mailing list's VERP bounce
    address (`team+bounces-<mac>@`) that the `lists` service verifies (`listBouncesRef` of `haraka/core`). The member
    it names, with the list's tenant, is the complaint; the report's addresses are ignored.
  - Or the report's From domain is in `[fbl] reporters` (or under one) and a DKIM signature aligned with that From
    passes. The recipients are then the report's `Original-Rcpt-To` or `Removal-Recipient`, else the reported
    message's `To` when it names one address; reporters that redact them add nothing.

  Any other report is accepted, logged (`feedback report ignored: <why>`), counted in
  `haraka_fbl_reports_ignored_total` and dropped. Each taken report is published on `haraka:fbl:report` with the
  recipients taken, the reported message's `Message-ID` and the transaction id from this server's `Received` field;
  `haraka/bulk-events` exports it as an `fbl` event. A message that is no report is accepted, logged and dropped. The
  report is read up to 1 MiB.
- **One-click unsubscribe** (RFC 8058): `unsubscribeUrl(tenant, address)` gives
  `<[unsubscribe] url>/unsubscribe/<token>` for `List-Unsubscribe` (with `List-Unsubscribe-Post:
  List-Unsubscribe=One-Click`). The token carries the tenant and address with a 128-bit HMAC under a secret kept in
  the database, so only this server mints them and every worker accepts them. A POST adds an `unsubscribe` entry; a
  GET only shows a button, because link scanners fetch URLs in mail. `unsubscribeTarget(url)` reads the tenant and
  address back from such a URL. The page is in English or Canadian French: `?lang=`, `Accept-Language`, then
  `i18n.ini [main] language` (read at start), then English. A recipient has no account, so no setting or domain applies.

### Admin API

Operator credentials (`/api/v1`); `tenant` selects the list (empty: the install's own).

| Request | What |
| --- | --- |
| `GET /api/v1/suppression?tenant=&reason=&search=&after=&limit=` | `{ entries, next }`, in target order, up to 1000 a page; `next` is the `after` of the next page |
| `POST /api/v1/suppression?tenant=` | JSON `{ target, reason?, source?, expires? }` (reason `manual`, source `admin` by default; expires ISO 8601 or epoch ms); 201 with the entry |
| `DELETE /api/v1/suppression/<target>?tenant=` | 204, or 404 without the entry |
| `POST /api/v1/suppression/import?tenant=` | CSV `target[,reason[,source[,expires]]]`, an optional header row, at most 50,000 rows; `{ added, invalid: [{ line, error }] }` |
| `GET /api/v1/suppression/export?tenant=` | CSV `target,reason,source,created,expires` (fields a spreadsheet would run as formulas get a leading `'`) |
| `GET /api/v1/suppression/unsubscribe-url?tenant=&address=` | `{ url }` |

### Configuration

`suppression.ini`; the `fbl` plugin reads it too.

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `action` (`reject`; `drop`), `store` (`auto`: Postgres when queue.ini `store = postgres`, else SQLite; `sqlite`; `postgres`, with `@haraka/postgres` installed) |
| `[sqlite]` | `path` (`data/suppression.sqlite`, relative to the install root) |
| `[postgres]` | `url` (queue.ini `[postgres] url`), `schema` (`haraka_suppression`) |
| `[bounce]` | `threshold` (1; 0 turns bounce suppression off), `window` (`30d`), `categories` (`invalid_recipient`; e.g. `invalid_recipient,mailbox_full`), `expire` (`0`: never) |
| `[fbl]` | `addresses` (none), `types` (`abuse,fraud,virus`), `reporters` (none: only reports proven by this server's unsubscribe token count) |
| `[unsubscribe]` | `url` (`https://<me>`) |

```ini
; config/services: smtp, outbound, suppression    config/plugins: fbl
[fbl]
addresses = fbl@example.com
; reports from these domains need no unsubscribe token, only an aligned DKIM pass
reporters = fbl.mail.example
```

### Public API

- `suppressionService(ctx)`: the `suppression` service factory; `fblPlugin`, `MAX_REPORT_RECIPIENTS`.
- `parseArf(message, me?)` → `ArfReport | null`; `SuppressionStore`, `sqliteDb` (Postgres: `@haraka/postgres`'s `postgresSuppressionDb`), `parseTarget`.
- `unsubscribeToken`, `readUnsubscribeToken`; `suppressionAdminHandler`, `unsubscribeHandler`.
- `suppressionShape`, `suppressionSchema`, `hardBounce`, `bounceCategories`.

### Metrics

`haraka_suppression_added_total{reason}`, `haraka_suppression_hits_total{reason}`, `haraka_fbl_reports_total{type}`,
`haraka_fbl_reports_ignored_total{reason}` (docs/METRICS.md).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config`, `@haraka/smtp` (hook types), `haraka` (service types); `@haraka/postgres` when installed (`store = postgres`).
- Used by: `haraka` (the `suppression` service, the `fbl` plugin, the RCPT check), `haraka/bulk-events` (`fbl`
  events), the admin UI.

### Sources

RFC 5965 (ARF), RFC 6650 (feedback reports), RFC 6591 (`auth-failure`), RFC 8058 (one-click unsubscribe), RFC 3463
(enhanced status codes), RFC 4180 (CSV). The ARF fixtures in `test/fixtures/arf` are written from the RFCs.

### Tests

```sh
timeout 120 npm run test:file -- packages/kernel/haraka/test/suppression/*.test.ts packages/kernel/haraka/test/suppression.test.ts
```

### Limits and gaps

- A complaint proven by a token goes to the token's tenant (a list bounce address: the list's); one from a listed
  reporter goes to the list of the tenant that received the report (the FBL transaction's).
- Mail without the built-in unsubscribe URL or a list bounce address (SMTP relay, `bulk-inject` with its own URL)
  carries no proof: its complaints count only from a listed reporter.

## Shaping shared across hosts (`src/shaping-cluster`)

Outbound traffic shaping state shared by several Haraka hosts. It implements `haraka/outbound`'s `ShapingBackend` on
Redis or Valkey, and holds the `ClusterShapingBackend` that `@haraka/postgres` runs on PostgreSQL or YugabyteDB, so an
automated backoff one host triggers (a provider answering `421 4.7.28`) slows every host of the cluster. The server
uses it when `outbound.ini [shaping] backend = redis`, or `postgres` with `@haraka/postgres` installed.

### What it does

- Each host's coordinator (the supervisor with `smtp.ini nodes > 0`, else the process itself) reports rule matches
  into the store and reads the live overrides from it; its workers get them over IPC as before.
- Matches are counted per rule, source and site in the rule's window across all hosts. When a rule fires, the override
  is written with the same rules as the in-memory coordinator: matches while it is live, or from attempts started
  before it, do not count, and a repeat within one duration after it ended doubles its duration, up to 8 times. Two
  hosts firing the same rule together fire it once.
- `suspend_source` (source quarantine) counts a source's matches at every site together and suspends it everywhere.
- Overrides are read every `pollMs` (1 s): the store holds a handful of them. An override is deleted one duration
  after it ended (until then a repeat escalates).
- A host that cannot reach the store keeps its last overrides until they end, and logs and drops its reports.
- Warm-up sends are counted per source, UTC hour and day across all hosts: a grant is counted at once and atomically,
  so the hosts together never exceed a cap. A host that cannot reach the store grants none (its warm-up sources wait).
  Counts are kept an hour past their period, so a host whose clock runs ahead cannot end another host's period early.

#### Redis and Valkey

- Keys under `prefix`: a sorted set of match times per rule, source and site (`<prefix>hits:<id>`, expiring one
  window after its last match), one hash of the overrides (`<prefix>overrides`), and warm-up counters per source
  (`<prefix>warmup:<source>:h<hour>` and `:d<day>`, expiring an hour after their period). A Lua script counts each
  match, so counting is exact; overrides and warm-up counts are written by compare-and-swap.
- Commands go through `haraka/redis`'s `createRedisClient`: one connection, made again on the first command after it
  drops. One endpoint only: no Redis Cluster, Sentinel or TLS (`rediss://` is refused). Needs `EVAL` (Redis 2.6+, any
  Valkey); a Redis ACL user needs `+eval +hgetall +zadd +zremrangebyscore +zcard +pexpire +del +hget +hset +hdel +get
  +incrby`.

### Public API

- `createRedisShapingBackend(options)` → `RedisShapingBackend`; options `url` (`redis://[user:pass@]host[:port][/db]`)
  or `host`, `port`, `username`, `password`, `db`; `prefix` (`haraka:shaping:`).
- It is a `ClusterShapingBackend` (a `ShapingBackend`, with `ready` and `ended`) and takes `pollMs` (1000), `now`,
  `log`. `ClusterShapingBackend` takes any `ShapingStore`; `@haraka/postgres`'s `createPostgresShapingBackend` is one.

### Configuration

`outbound.ini [shaping]`: `backend = postgres` or `redis`, `url`, `schema` (postgres), `prefix` (redis), `poll` (see
`haraka/outbound`).

### Depends on / used by

- Depends on: `haraka/core`, `haraka/outbound` (the `ShapingBackend` types and the coordinator's rules),
  `haraka/redis`.
- Used by: `haraka` (`outbound.ini [shaping] backend = redis`), `@haraka/postgres` (`backend = postgres`).

### Tests

```sh
node --test packages/kernel/haraka/test/shaping-cluster/*.test.ts     # valkey/valkey in Docker
```

`shapingStoreConformance` (`conformance/outbound/shaping-kit.ts`) runs against this store and `@haraka/postgres`'s: hosts counting together,
escalation and expiry, one firing per burst over every host, the window, quarantine, shared warm-up caps, a host clock
ahead, a second OS process, separate clusters, dropped connections and an unreachable server. Redis adds key expiry and
compare-and-swaps that keep losing.

## Bundled v3 plugins, ported (`src/plugin-bundled`)

Native v4 ports of plugins bundled with Haraka v3, under their v3 names and config files, so an unchanged
`config/plugins` keeps working. The plugins ship with the server (`bundledPlugins()` in `builtinPlugins`) and run in
the SMTP session when `config/plugins` names them; an install's own plugin file of the same name wins.

### What it does

| Plugin (`config/plugins` name) | Config file | Does |
| --- | --- | --- |
| `toobusy` | `toobusy.maxlag` (70 ms) | refuses connections while event-loop lag is over the limit |
| `status` | none | the v3 STATUS verb (QUEUE LIST/INSPECT/STATS/DISCARD/PUSH, POOL LIST) over the v4 queue, only when every PROXY/XCLIENT hop is local, rejecting traversal queue ids |
| `queue/smtp_forward` | `smtp_forward.ini` | queues accepted mail for a downstream SMTP host, per-domain routes, also as `get_mx` routes |
| `queue/smtp_proxy` | `smtp_proxy.ini` | relays the transaction to a downstream host |
| `queue/lmtp` | `lmtp.ini` (default `127.0.0.1:24`) | queues mail for LMTP delivery over TCP (also with a v3 `queue.wants=lmtp`), including cross-domain aliases whose target domains have `lmtp.ini` sections; its `route` hook reads the target on each attempt, and also sends mail to a local domain and to a domain with its own section by LMTP (haraka/Haraka#3716) |
| `auth/flat_file` | `auth_flat_file.ini` | AUTH against a user/password list, with optional sender constraint (a login without a domain sends from a local domain) |
| `auth/auth_proxy` | `auth_proxy.ini` | AUTH by trying the credentials on a downstream SMTP server; `[main] tls` = `none`, `opportunistic`, `required`, `verified` (default) |
| `auth/auth_bridge` | `smtp_bridge.ini` | AUTH through the downstream host of `smtp_bridge`; `[main] tls` as auth_proxy (v3 read it from auth_proxy.ini) |
| `auth/auth_vpopmaild` | `auth_vpopmaild.ini` (default `127.0.0.1:89`) | AUTH against vpopmaild; a login or password with a control character or a space fails without contacting vpopmaild; a vpopmaild that cannot be reached, or that stops before its `slogin` reply, is a temporary failure (`454 4.7.0 Temporary authentication failure`, not counted as a failed login); the whole session has 30 s (haraka/Haraka#3745) |
| `prevent_credential_leaks` | none | rejects mail that contains the session's own AUTH credentials |
| `tls`, `xclient`, `reseed_rng`, `profile` | none | log where the feature lives now in v4 and do nothing else |

### Public API

- `bundledPlugins()`: every port, for the server's built-in list.
- Plugins and helpers: `toobusyPlugin`, `lagMeter`, `statusPlugin`, `statusCommand`, `smtpForwardPlugin`,
  `forwardSchema`, `routeFor`, `smtpProxyPlugin`, `lmtpPlugin`, `lmtpSchema`, `flatFilePlugin`, `flatFileSchema`,
  `flatFileDirectory`, `constrainSender`, `authProxyPlugin`, `authProxySchema`, `authBridgePlugin`,
  `authBridgeSchema`, `proxyAuth`, `proxyDirectory`, `parseHost`, `vpopmaildPlugin`, `vpopmaildSchema`,
  `vpopmaildDirectory`, `vpopmaildLogin`, `preventCredentialLeaksPlugin`, `builtInNotices`, `bodyTexts`,
  `valueFile`.

### Configuration

The v3 files in the table above, with v3's keys and defaults. The `auth/*` plugins offer and accept SMTP AUTH only after
STARTTLS, unless auth.ini `[main] plaintext_without_tls=true` (off by default).

The downstream clients (smtp_forward, smtp_proxy, auth_proxy, auth_bridge) send AUTH credentials only over TLS, unless
TLS is off for that host (`tls=none`, `enable_tls=false`, `no_tls_hosts`). A peer that refuses STARTTLS gets the mail in
cleartext without AUTH, unless TLS is required.

smtp_forward and smtp_proxy read v3's `tls=none|opportunistic|required|verified` (default `opportunistic`) in `[main]`
and in each smtp_forward route section. `auth_user` is sent only over TLS unless `tls=none` is set: without STARTTLS
it defers with 451 4.7.4. `tls` wins over the deprecated `enable_tls` (`true` is `opportunistic`, `false` is
`none`). A route section without either takes `[main]`'s mode. An unknown `tls` value refuses the config. `required`
and `verified` defer with 451 4.7.4 when the backend does not offer STARTTLS or refuses it; `verified`, or
`[tls] rejectUnauthorized=true`, defers with 451 4.7.5 on an unverified certificate. `[tls] force_tls_hosts` raises a
backend to `verified` and `no_tls_hosts` lowers it to `none`; both match the route's host by name, address or CIDR.
A route section's own `tls` also sets the outbound mode of the MX smtp_forward's `get_mx` gives for it.

### Standards

Haraka v3.4.2 behaviour of each plugin; RFC 5321 and RFC 2033 for the downstream clients.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/smtp`, `haraka/queue`, `haraka/outbound`, `haraka/sasl`,
  `@haraka/message-index`; `@haraka/tld`.
- Used by: `haraka` (built-in plugins).

### Tests

```sh
node --test 'packages/kernel/haraka/test/plugin-bundled/**/*.test.ts'
```

The tests run each port through `createServer` over TCP against real downstream peers.

### Limits and gaps

- Not ported by design: `queue/smtp_bridge` (it relays with the client's password, which v4 does not keep), and
  vpopmaild's `sysadmin` CRAM-MD5.
- `queue/lmtp` speaks LMTP over TCP only (no `path=` unix socket).
- STATUS `POOL LIST` answers `{}`; pool gauges are on `/api/v1/metrics`.
- The other v3 bundled plugins run unchanged through `haraka/v3`.

Details: [docs/reference/v3-plugin-parity.md](../../../docs/reference/v3-plugin-parity.md).

## Rspamd (`src/rspamd`)

Rspamd as a check over its HTTP API, and spam training from the user's Junk moves. `rspamd` ships with the server
(`builtinPlugins` in `haraka`) and runs in the SMTP session at `data_post`; `rspamd_learn` ships with haraka-suite and
runs on the store's `message_moved` observe hook, through `learn` here.

### What it does

- `rspamd` check: POSTs the message to `/checkv2` with the SMTP facts as request headers (IP, HELO, sender,
  recipients, queue ID, authenticated user). Findings `action` (`no_action`, `greylist`, `add_header`,
  `rewrite_subject`, `soft_reject`, `reject`, `skipped`, `error`), `score`, `required`, `symbols` (the reply's map of
  symbol name to `{ name, score, metric_score, description, options }`, as haraka-plugin-rspamd stored it; `{}` when
  nothing was scanned). Rules match the names: `symbols=R_DKIM_ALLOW = quarantine` under `[policy]`. The results entry
  also gets `required_score` for v3 plugins.
- Defaults: `action=reject` → 550 5.7.1, `action=soft_reject` and `action=greylist` → 451 4.7.1. When Rspamd is
  unreachable the finding is `action=error` with no verdict (`action=error = tempfail` under `[policy]` makes it
  strict).
- Applies the headers Rspamd asks to add or remove (`milter.add_headers`/`remove_headers`).
- Skips messages above `max_size`.
- `add_header` and `rewrite_subject` file the message in Junk through `haraka/mailauth`'s `junk` policy.
- `rspamd_learn` (haraka-suite): a move into `\Junk` learns spam; a move out of `\Junk` (not to `\Trash`) learns ham;
  reads the moved messages from the store and POSTs them to `/learnspam` or `/learnham` on the controller.

### Public API

- `rspamdCheck`, `scan(cfg, envelope, body, signal)`, `learn(cfg, kind, body, signal)`.
- `rspamdConfigShape`, `RspamdConfig`, `RspamdAction`, `ScanEnvelope`.

### Configuration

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

### Standards

The Rspamd HTTP protocol (`/checkv2`, `/learnspam`, `/learnham`).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/smtp`.
- Used by: `haraka` (built-in plugins), haraka-suite (`rspamd_learn`).

### Tests

```sh
node --test 'packages/kernel/haraka/test/rspamd/**/*.test.ts'
node conformance/mailauth/blackbox.ts   # real Rspamd, Redis and ClamAV containers (Docker)
```

### Limits and gaps

- Learning runs per moved message with no batching or retry; a failure is logged at warn.

## Footer (`src/footer`)

A footer or disclaimer on the mail users send. The plugin ships with the server (`builtinPlugins` in `haraka`) and runs
on the `body_filter` hook when `config/plugins` names `footer`.

### What it does

- `footer` plugin (`body_filter`): adds `text` to the text/plain and `html` to the text/html parts of relayed and
  submitted mail (the session relays, which an authenticated session does), and of what users send from the webmail
  or MCP (JMAP EmailSubmission, through `submissionFilterRef`). Inbound mail and the mail the server writes (DSNs,
  list posts, iMIP, notices, bulk injection) are never changed.
- The copy in Sent stays as the user wrote it: JMAP stores it before it is submitted, and an Email's bytes never
  change.
- Only the message body: the first part of a multipart/mixed or related, each part of a multipart/alternative. Attachments
  and forwarded messages (message/rfc822) are left as they are.
- Text goes after a blank line at the end of the part; html before the last `</body>` (else `</html>`, else at the end).
  Both are written in the part's charset (UTF-8 when it names none) and its transfer encoding, so DKIM signing and
  ARC sealing, which come later, cover them.
- Once per message: it adds `X-Haraka-Footer: <me>` and leaves a message that already has that field alone.
- A `[domain:<domain>]` section applies to mail whose envelope sender is in that domain: its `text`/`html` (or their
  files) replace `[main]`'s pair, and its `enabled` replaces `[main]`'s.

### Public API

- `footerShape` (`haraka/config`); inside the package, `footerPlugin({ configDir })` and `footerSchema(configDir)`.

### Configuration

`footer.ini` (`[main]` and any `[domain:<domain>]`; keys in docs/reference/generated/config.md):

```ini
[main]
text = -- \nSent from Example Corp
html_file = footer.html

[domain:example.org]
text = Example Org, 1 Main St

[domain:lists.example.com]
enabled = false
```

`text_file` and `html_file` are read when footer.ini loads; edit footer.ini (or reload) to pick up a changed file.

### Standards

RFC 2045 (transfer encodings), RFC 2046 (multipart).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/message-index`, `iconv-lite`.
- Used by: `haraka` (built-in plugin).

### Tests

```sh
node --test packages/kernel/haraka/test/footer.test.ts
```

### Limits and gaps

- A footer character the part's charset cannot hold is written as `?`.

## ClamAV (`src/clamav`)

ClamAV virus scanning as a check, over clamd's INSTREAM command. The plugin ships with the server (`builtinPlugins` in
`haraka`) and runs in the SMTP session at `data_post` when `config/plugins` names `clamav`.

### What it does

- `clamav` check (`data_post`): streams the received message (unedited) to clamd over TCP or a unix socket as INSTREAM chunks.
- Findings: `result` (`clean`, `virus`, `error`, `skipped`) and `virus` (the signature name).
- Defaults: `result=virus` → 554 5.7.1; `result=error` → 451 4.3.0, so mail is never accepted unscanned (set
  `result=error = ignore` under `[policy]` to let it through).
- Skips messages above `max_size` (`result=skipped`); logs clamd errors at warn.

### Public API

- `clamavCheck`, `instream(target, body, timeoutMs, signal)`.
- `clamavConfigShape`, `ClamavConfig`, `ScanResult`.

### Configuration

`clamav.ini`:

| Key | Default |
| --- | --- |
| `[main] host` | `127.0.0.1` |
| `[main] port` | `3310` |
| `[main] socket` | unset (a unix socket path; wins over host/port) |
| `[main] timeout` | `30s` |
| `[main] max_size` | `25MB` (clamd's `StreamMaxLength`) |
| `[policy]` | `finding=value` rules over the defaults |

### Standards

clamd(8) INSTREAM protocol.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/smtp`.
- Used by: `haraka` (built-in plugin).

### Tests

```sh
node --test 'packages/kernel/haraka/test/clamav/**/*.test.ts'
node conformance/mailauth/blackbox.ts   # real ClamAV (EICAR), Rspamd and Redis containers (Docker)
```

### Limits and gaps

- One connection per message; no clamd connection reuse.

## Auto-ban (`src/ban`)

Auto-ban on authentication failures: per IP (IPv6 per /64) and per account, counted in a shared key-value store so
every process using one Redis/Valkey sees the same counts and bans. `haraka-suite/auth`'s service creates it in the server
process and provides it as `banServiceRef`; SMTP, IMAP and POP3 consult it at connect and SASL consults it on every
attempt.

### What it does

- Counts failures per IP (IPv4 address or IPv6 /64; IPv4-mapped IPv6 counts as IPv4) over `ip_window` and bans at
  `ip_threshold`. The first ban lasts `ban_duration`; each repeat offence within `repeat_window` doubles it, up to
  `max_ban`.
- Counts failures per account (username lower-cased) and source (IPv4 /24, IPv6 /56) over `account_window`, and
  locks the account for that source only for `account_lock` at `account_threshold`: no client can lock the owner out.
  Across all sources an account only slows down: past `account_delay_threshold` failures each login to it waits first,
  from 100ms doubling up to `account_max_delay`, and a correct password still signs in. At most 256 sources are locked
  per account at once; past that a new one is refused and logged as an error.
- A success clears the account's counters (the IP's stays).
- The allowlist is never counted or banned.
- Admin bans of an address or a CIDR range, `unban` (also forgets the address's failures and offences), `unlock`, and
  `list` of active bans.
- Reads fail open: when the KV store is unreachable nothing is banned or locked, and a warning is logged.
- Bans, locks, offences, the ban index and the rate count are kept keys (`KvWriteOptions.keep`): the in-memory store
  never evicts them. At most `auto_ban_rate` automatic IP bans are made a minute, so a flood of addresses cannot grow
  them without bound; past it a new one is refused and logged as an error, and the address gets `ip_threshold` login
  attempts a minute instead, shared by all its connections. Account locks and failure counts are not limited by it.
- A locked account answers as a wrong password, even to the right one (`check` says `locked`, the authenticator turns
  the right credentials into a failure), so a lock tells nothing about whether an account exists. A login name without
  an account (`accountExists`) is never locked and keeps no state.
- Key-value stores: an in-memory store with TTLs (one process) and Redis/Valkey over `haraka/redis`, which reconnects
  with backoff (atomic increment with TTL in one `EVAL`).

### Public API

- `banServiceRef` (`ban.service`), `createBanService({ kv, log, clock?, config? })` → `BanService`: `isBanned(ip)`,
  `check(ip, username)` (`blocked`, `retryAfterMs`, `delayMs`), `record(failure)`, `success(attempt)`, `ban(ipOrCidr, ms, reason)`, `unban`, `unlock`,
  `list`. It satisfies `haraka-suite/auth`'s `AuthThrottle` structurally.
- `createMemoryKv(clock?, sweepMs?, maxEntries?, maxKept?)`: plain keys are FIFO-evicted past `maxEntries` (default
  100,000); kept keys never are, and a new one past `maxKept` (default 200,000) is refused with `KV_FULL`. `createRedisKv({ url | host, port, username?, password?, db?, log })`
  (`redis://` only).
- `banConfigShape`, `banConfigSchema`, `banConfigDefaults`.
- Address helpers: `parseAddress`, `parseCidr`, `contains`, `banKey`, `sourceKey`, `cidrText`, `isSingleKey`; `formatDuration`,
  `systemClock`.

### Configuration

`ban.ini` (loaded by `haraka-suite/auth`'s service):

| Key | Default |
| --- | --- |
| `[main] enabled` | `true` |
| `[main] ip_window` | `10m` |
| `[main] ip_threshold` | `10` |
| `[main] ban_duration` | `15m` |
| `[main] max_ban` | `24h` |
| `[main] repeat_window` | `24h` |
| `[main] account_window` | `1h` |
| `[main] account_threshold` | `30` |
| `[main] account_lock` | `15m` |
| `[main] account_delay_threshold` | `100` |
| `[main] account_max_delay` | `5s` |
| `[main] auto_ban_rate` | `30` |
| `[main] allowlist` | `127.0.0.0/8,::1` (replaced when set) |
| `[main] key_prefix` | `ban:` |

The KV store is chosen in `auth.ini [kv]` (see `haraka-suite/auth`).

### Standards

- RFC 6177 (a /64 is the smallest end-site assignment), RFC 4291 §2.5.5.2, RFC 5952.
- Redis RESP2.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/redis`.
- Used by: `auth` (creates and provides it), `haraka` (SMTP connect check), `imap`, `pop3`.

### Tests

```sh
node --test 'packages/kernel/haraka/test/ban/**/*.test.ts'   # redis-kv.test.ts starts and removes a valkey/valkey container (Docker)
```

### Limits and gaps

- `list()` is best-effort: two processes banning at once can drop an entry from the index (the ban still holds); the
  index keeps at most 10,000 entries. The `ranges` key has the same race, and there it decides the ban.
- A failure recorded while the IP is already banned still counts toward the next, doubled ban.
- `haraka:ban` diagnostics: each ban, lock, lift and refusal by scope (`ip`, `range`, `account`) and origin (`auto`, `manual`), for the metrics (docs/METRICS.md); a KV outage logs one warning per lookup.
- One Redis endpoint: no Cluster, Sentinel or TLS (`rediss://` is refused).
- Redis's own eviction is the operator's: with `maxmemory` set, use `maxmemory-policy noeviction`. A `volatile-*`
  policy evicts bans and locks (they have TTLs); an `allkeys-*` policy evicts revocations too.

## Out-of-process plugins: milter, policy, MTA Hooks (`src/external`)

Out-of-process plugins: a milter client, a Postfix policy-delegation client and an MTA Hooks client.
The plugins ship with the server (`externalPlugins` in `builtinPlugins`) and run in the SMTP session when
`config/plugins` names them:

```
milter
policy
mtahooks
```

### What it does

- `milter`: the Sendmail milter protocol v6, as Postfix speaks it. Option negotiation (v2–v6 milters, NO*/NR_* skips,
  SKIP), Postfix default macros or the milter's own lists, every stage from connect to end of message, ABORT on
  reset, QUIT on disconnect. Replies accept, continue, reject, tempfail, discard, replycode (multi-line, 421),
  connfail, progress, skip. Modifications: add/insert/change/delete header, add/delete recipient, change sender,
  quarantine, replace body. Milters run in file order; the first refusal wins.
- `policy`: the Postfix policy delegation attribute protocol at MAIL, RCPT or DATA, over pooled connections, with the
  access(5) actions.
- `mtahooks`: draft-degennaro-mta-hooks-02 at the inbound stages (connect, ehlo, mail, rcpt, data): discovery,
  registration and renewal, filters, property projection, JSON Patch responses validated against the granted paths,
  actions mapped to decisions, header, recipient and sender edits. Transports: HTTP(S) with a bearer token or client
  certificate, NDJSON over a unix socket, or a scanner Haraka runs itself under Node `--permission`.
- Sockets: `inet:host:port`, `inet:port@host`, `inet6:`, `unix:`/`local:`.

### Public API

- Plugins: `milterPlugin`, `policyPlugin`, `mtaHooksPlugin`, and `externalPlugins` (all three).
- `MilterConnection`, `milterProtocol` (packet codec, option negotiation, macros), `PolicyClient`,
  `closePolicyClients`, `applyPatch`, `PatchError`, `invalidPatch`, `unsentRead`.
- `parseSocket`, `connectSocket`, and the `external.ini` shape from `config.ts`.

### Configuration

All three read `config/external.ini`.

#### Milter (`[milter.<name>]`)

```ini
[milter.rspamd]
; or inet:11332@127.0.0.1, inet6:…, unix:/run/rspamd/milter.sock
socket = inet:127.0.0.1:11332
stages = connect,ehlo,mail,rcpt,data
; connect, each command, and end of message (re-armed by progress)
timeout_ms = 10000
; or continue
on_error = tempfail
```

A failed milter (refused, timed out, broken) gets `on_error` for the rest of the session: `tempfail` answers 451 4.7.1
(421 at connect), `continue` skips it.

#### Policy delegation (`[policy.<name>]`)

```ini
[policy.postgrey]
socket = unix:/run/postgrey.sock
; mail, rcpt or data
stage = rcpt
timeout_ms = 10000
; 451 4.3.5 Server configuration problem, or continue
on_error = tempfail
```

OK and DUNNO have no opinion; REJECT, DEFER, DEFER_IF_PERMIT, `NNN text`, HOLD, DISCARD, PREPEND, REDIRECT, BCC, WARN
and INFO are honoured.

#### MTA Hooks (`[mtahooks.<label>]`)

draft-degennaro-mta-hooks-02 at the inbound stages. The label is the registration label scanners see in `decidedBy`.

```ini
[mtahooks.spam]
; or registration = https://…/v1/registrations
discovery = https://scanner.example/.well-known/mta-hooks
; or cert = / key = (client certificate); ca = private CA files
token = ${env:SCANNER_TOKEN}
stages = data
properties = /session,/envelope,/message,/rawMessage
grant[] = /action
grant[] = /response
grant[] = /message/headers
grant[] = /ext/org.example.spam max=4096
filter = {"authenticated": false}
; or tempfail
on_failure = continue
timeout_ms = 5000

[mtahooks.local]
; NDJSON lines carrying the draft's objects
socket = unix:/run/scanner.sock

[mtahooks.child]
; Haraka runs it under --permission, socket in HARAKA_MTAHOOKS_SOCKET (from Node 27 its only environment variable)
command = node /opt/scanner/index.js
allow_fs_read = /opt/scanner
restart = on-failure
```

A grant line is `path [values=a|b*] [max=N] [relax]`. Without `relax` a scanner can only make processing stricter.

### Standards

- Sendmail milter protocol v6 (Postfix MILTER_README behaviour).
- Postfix SMTPD_POLICY_README attribute protocol and access(5) actions.
- draft-degennaro-mta-hooks-02; RFC 6902 (JSON Patch), RFC 6901 (JSON Pointer).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/smtp`, `@haraka/email-address`.
- Used by: `haraka` (built-in plugins).

### Tests

```sh
node --test 'packages/kernel/haraka/test/external/**/*.test.ts'
node --test --test-name-pattern='external plugins' conformance/e2e/suite.test.ts
npm run conformance:milter                    # Rspamd's milter proxy in a container (Docker)
node conformance/external/policy-server.ts [port]   # a greylisting policy server
node conformance/external/reference-scanner.ts      # an MTA Hooks scanner (HTTP; NDJSON when run by Haraka)
```

### Limits and gaps

- MTA Hooks: no outbound stages (route, transmit, delivery, dsn), no CBOR, no network permission for spawned scanners,
  no body changes through `bodyValues`/`bodyStructure` (`rawMessage` works), no EHLO `capabilities`, one subscription
  per label. No third-party scanner was available to test against.
- The policy client does not support FILTER.
- OpenDKIM was not run (no maintained container image).

## Bulk HTTP injection (`src/bulk-inject`)

Bulk HTTP injection for Haraka v4 (`haraka-suite`): `POST /api/v1/inject` renders one template for many recipients and
queues each recipient's copy for outbound delivery. The copies go through the normal queue: DKIM-signed with the From
domain's key (the keys `dkim_sign` uses), tenant set from the token, outbound shaping and pools as for any mail.

Enable it with `bulk-inject` in `config/services` and at least one token in `bulk-inject.ini`. Without it, nothing
changes.

### Configuration: `bulk-inject.ini`

```ini
[main]
max_recipients = 1000        ; recipients per request
max_body = 10MiB             ; request body (413 past it)
max_message_size = 10MiB     ; one recipient's rendered message
rate = 10000                 ; recipients per minute per token
idempotency_window = 24h
; pool_header = X-Haraka-Pool  ; shaping.yaml pool_selection.header, refused in messages like X-Haraka-Pool
template_iterations = 10000  ; #each turns per render
template_depth = 32          ; block nesting

[store]                      ; idempotency keys and rate counters (unused when the server has a shared KV service)
backend = sqlite             ; or postgres, with @haraka/postgres installed
path = data/bulk-inject.sqlite
; url = postgres://…
; schema = haraka_bulk_inject

[token:acme-newsletter]
secret_sha256 = 5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8
tenant = acme
domains = acme.example, news.acme.example
pools = bulk
; rate = 600
```

- A token is `Authorization: Bearer <secret>`; the file holds only the SHA-256 of the secret
  (`printf %s "$SECRET" | sha256sum`). Use a long random secret (`openssl rand -base64 32`).
- Tokens are read per request: an edit (a revoked token) applies to the next request. A broken token section fails the
  boot; after a reload it is logged and the previous tokens stay.
- A token sends as its tenant's domains. The nearest of the sender domain and its parents that the directory knows
  decides: it must belong to the token's `tenant`. A domain the directory does not know must be in `domains` (a
  subdomain of a listed domain counts). This applies to `envelope_from` and to every From address.
- `pools` lists the egress pools a request may name. The pool is the queue item's (`Destination.pool`), which outbound
  takes before its own pool selection. Outbound also picks a pool by shaping's `pool_selection.header` for
  authenticated senders, so a message that carries the pool header itself (`X-Haraka-Pool` or `pool_header`, in
  `content.headers` or a raw message) is refused: set `pool_header` whenever shaping names another header, so no
  message can pick a pool its token may not use.
- The rate is a fixed one-minute window per token, shared by every worker through the store. A refused request (429,
  `Retry-After`) still counts.

### `POST /api/v1/inject`

```json
{
  "envelope_from": "bounces@acme.example",
  "content": {
    "from": { "email": "news@acme.example", "name": "Acme News" },
    "reply_to": "help@acme.example",
    "subject": "Hello {{first}}",
    "text": "Dear {{first}}, your code is {{code}}.",
    "html": "<p>Dear {{first}}</p>",
    "headers": { "X-Campaign-Id": "{{campaign}}" },
    "attachments": [{ "filename": "a.pdf", "content_type": "application/pdf", "content": "<base64>" }]
  },
  "recipients": [
    { "email": "ann@example.com", "name": "Ann", "substitutions": { "first": "Ann", "code": "A1" } },
    "bob@example.com"
  ],
  "substitutions": { "campaign": "dec" },
  "campaign": "dec-promo",
  "pool": "bulk",
  "template_dialect": "handlebars",
  "idempotency_key": "order-1234",
  "unsubscribe": { "url": "https://acme.example/u?id={{code}}" }
}
```

| Field | |
| --- | --- |
| `envelope_from` | required; the bounce address (MAIL FROM) |
| `content` | structured (above: `text` or `html` or both) or `{ "raw": "<RFC 5322 message>" }` |
| `recipients` | required; an address, or `{ email, name?, substitutions? }` |
| `substitutions` | shared template data; a recipient's own win key by key |
| `campaign`, `pool` | 1–64 of `A-Z a-z 0-9 . _ -`; the queue item's campaign and egress pool |
| `template_dialect` | `handlebars` (default) or `static` |
| `idempotency_key` | or the `Idempotency-Key` header; 1–255 printable ASCII |
| `unsubscribe` | `{ "url": "https://…" }` (a template) or `{ "builtin": true }` (the suppression list's one-click URL) |

- Each recipient's copy is its own message: `To` is the recipient, `Subject`, text, HTML and custom headers are rendered
  with its data. Only the HTML part is HTML-escaped. A rendered header value with a line break or another control
  character makes that recipient `invalid`: a substitution can never add a header.
- `content.raw` is rendered as one template (not escaped), with line endings made CRLF. It needs exactly one From
  field; its addresses must be the token's domains. `Date` and `Message-ID` are added when missing.
- The headers the injector writes (`From`, `To`, `Subject`, `Date`, `Message-ID`, `MIME-Version`, `Content-*`,
  `DKIM-Signature`, `List-Unsubscribe*`, …) cannot be set in `content.headers`.
- With `unsubscribe`, each copy gets RFC 8058 `List-Unsubscribe: <url>` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, both covered by the DKIM signature. The URL must be `https`.
- Recipients on the tenant's suppression list (`suppressionListRef`, from the `suppression` service) are reported
  `suppressed` and not queued, whatever the list's SMTP `action`.

#### Response

`200` with one entry per recipient, in request order:

```json
{
  "trace_id": "9f2c…",
  "campaign": "dec-promo",
  "queued": 1, "suppressed": 1, "invalid": 0, "failed": 0,
  "recipients": [
    { "email": "ann@example.com", "status": "queued", "queue_id": "…" },
    { "email": "bob@example.com", "status": "suppressed", "reason": "bounce" }
  ]
}
```

`invalid` (a bad or duplicate address, a render past a limit, a bad unsubscribe URL or raw message) comes with `error`.
`failed` means signing or queueing failed: retry that recipient (with a new idempotency key). The copies are queued
in batches of up to 1 MiB, each with one commit and one fsync (`QueueStore.enqueueMany`); a batch the queue refuses
fails all its recipients and queues none of them. `trace_id` is the queue items' trace id
(`haraka explain`, delivery events).

| Status | |
| --- | --- |
| 400 | not a valid request (`{ "error": … }`), or a template that does not parse |
| 401 | no valid token |
| 403 | a sender domain or pool the token may not use |
| 409 | a request with the same idempotency key is still running |
| 413 | body past `max_body` |
| 422 | the idempotency key was used with a different body |
| 429 | over the token's rate (`Retry-After`) |
| 503 | no queue |

#### Idempotency

The first request with a key runs; a repeat within `idempotency_window` gets the stored response (header
`Idempotent-Replayed: true`) and queues nothing. Keys are per token. A request refused before anything was queued
(429, an error) gives its key up. If the process dies while a request runs, its key answers 409 until the window ends.

### Templates

`template_dialect: handlebars` takes the Handlebars subset Amazon SES and KumoMTA templates use, so SES templates work
unchanged. Our own interpreter walks the template; it never compiles it to JavaScript.

| Construct | Notes |
| --- | --- |
| `{{name}}`, `{{a.b.c}}`, `{{a.[b c]}}`, `{{../x}}`, `{{this}}`, `{{.}}` | HTML-escaped in the HTML part |
| `{{{raw}}}`, `{{&raw}}` | never escaped |
| `{{#if x}}`, `{{else if y}}`, `{{else}}`, `{{#unless x}}` | Handlebars truthiness: `0`, `''`, `[]` are false |
| `{{#each list}}` with `{{this}}`, `@index`, `@key`, `@first`, `@last`, `{{else}}` | arrays and objects |
| `{{#with x}}`, `{{#list}}`/`{{^list}}` sections, `@root` | |
| `{{! comment }}`, `{{!-- comment --}}`, `\{{literal}}`, `~` whitespace control | standalone lines as Handlebars |

Helpers, partials, literals and block parameters (`as |x|`) are refused. Lookups read own properties only, so
`{{constructor}}` and `{{__proto__}}` find nothing. A render stops past `max_message_size` characters of output or
`template_iterations` loop turns; a template nesting blocks deeper than `template_depth` is refused.
`template_dialect: static` sends the text as it is.

### Licence

MIT. The conformance tests hold cases of the Handlebars spec (MIT) with the output Handlebars renders.

## Delivery event export (`src/bulk-events`)

Delivery event export for bulk and transactional senders: every queued, delivered, deferred, bounced and expired
recipient and every DSN becomes one versioned JSON event, written to a local durable log and shipped in batches to a
webhook, S3 or an NDJSON file. Part of `haraka-suite` (the `bulk-events` service). Off unless `bulk-events` is in
config/services and bulk-events.ini sets a sink; an install without it runs exactly as before.

### What it does

- Subscribes to the `node:diagnostics_channel` channels core publishes: `haraka:queue:queued` (every queue store, once
  the items are durable), `haraka:delivery:delivered`, `:deferred`, `:bounced`, `:expired` (the outbound runner, once
  the queue recorded the outcome), `haraka:delivery:local` (the delivery step of `haraka-suite/deliver`: queue, `direct_local`
  and LMTP-in), `haraka:dsn:queued` (every DSN) and `haraka:fbl:report` (every feedback-loop report
  the `fbl` plugin of `haraka/suppression` takes). Without this service nobody subscribes, and
  publishing builds nothing.
- Appends each channel message's events to a write-ahead log in `<[main] dir>/<worker>` (one per process; the first
  process also ships the logs of worker indexes no longer running, after a change of `smtp.ini nodes`). Appending only queues the
  lines; one write every 100 ms at most takes everything queued, so delivery never waits on the disk and an event is in
  the file within about 100 ms. A process that exits (an uncaught exception) writes what is queued on the way out; a
  SIGKILL loses it, not the delivery. Fsyncs are batched every `fsync_interval`, so a power loss loses at most that
  much more. The log is cut into `segment_bytes` files; a file
  goes once every sink has passed it.
- Ships each sink its events in order, one batch at a time (up to `batch_max` events or `batch_bytes`; a batch
  that is not full waits `batch_wait` for company, so a steady flow ships one batch per `batch_wait`). A batch counts as sent only when the sink acknowledges it; a failure
  retries the same batch with exponential backoff (`retry_min` doubling to `retry_max`, jittered). Each sink keeps its
  own position, so a slow or down sink delays only itself.
- Never makes delivery wait: a sink that is down builds a backlog in the log; past `max_bytes` new events are dropped
  and counted. A failed write (disk full) drops its events, counted and logged at most once a minute.
- **At least once.** A batch whose acknowledgement was lost (a crash between the sink's answer and the saved position,
  a timeout after the receiver stored it) is sent again. Each event's `id` is a hash of what makes it that event, so a
  repeat has the same `id`: consumers drop duplicates by `id`.
- Local delivery (`destination.class` `local`) has the same events with `local` set: a stored, forwarded or
  discarded copy is `delivered` (on every path), a refusal `bounced`, a temporary failure `deferred` and, from the
  queue, `expired` past the retry schedule. A `direct_local` delivery that falls back to the queue, or is refused before
  the SMTP session accepts it, has no failure event: the queue's attempts, or the SMTP reply, take over. LMTP-in's
  `deferred` has no `nextAttempt` (the LMTP client retries).
- A `send_email` DELAY or a traffic-shaping delay makes no attempt and no event.

### Event schema (version 1)

One JSON object per recipient and event; `v` changes only when a field is renamed or removed (fields may be added).

| Field                | Type           | Meaning                                                                                                                                                                                                                                                     |
| -------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`                  | `1`            | Schema version                                                                                                                                                                                                                                              |
| `id`                 | string         | 32 hex characters; the same for every copy of one event (dedupe key)                                                                                                                                                                                        |
| `time`               | string         | When the event was recorded, ISO 8601 UTC                                                                                                                                                                                                                   |
| `type`               | string         | `queued`, `delivered`, `deferred`, `bounced` (refused, or dropped by a `deferred` hook), `expired` (out of queue lifetime, bounced with 5.4.7), `dsn`, `fbl` (a recipient complained through a feedback loop)                                               |
| `queueId`            | string         | The queue item; one message to several domains has one item per domain. `fbl`: the transaction that sent the reported message (from this server's `Received` field), `""` when the report does not show it                                                  |
| `messageId`          | string \| null | The `Message-ID` field, unfolded, at most 998 characters                                                                                                                                                                                                    |
| `traceId`            | string         | The trace id the SMTP session started (logs, OpenTelemetry)                                                                                                                                                                                                 |
| `tenant`             | string \| null | The item's tenant                                                                                                                                                                                                                                           |
| `sender`             | string         | Envelope sender; `""` for `<>`                                                                                                                                                                                                                              |
| `recipient`          | string         | Envelope recipient                                                                                                                                                                                                                                          |
| `attempt`            | number         | The attempt that ended in this event, from 1; `0` for `queued`                                                                                                                                                                                              |
| `destination.domain` | string         | Recipient domain                                                                                                                                                                                                                                            |
| `destination.class`  | string         | Traffic class: `remote`, `local`, `dsn`, `report`, an operator's                                                                                                                                                                                            |
| `destination.mx`     | string \| null | The host that gave the reply; null when none was reached                                                                                                                                                                                                    |
| `destination.ip`     | string \| null | Its address, when the attempt delivered to it                                                                                                                                                                                                               |
| `destination.site`   | string \| null | The MX site traffic shaping grouped the domain into (`mx:…`, `site:google`); null without shaping                                                                                                                                                           |
| `source`             | string \| null | The egress source (a traffic-shaping `sources` entry); null without shaping                                                                                                                                                                                 |
| `campaign`           | string \| null | The sending campaign (bulk-inject's `campaign`); null without one, and for `fbl`                                                                                                                                                                            |
| `pool`               | string \| null | The egress pool: the one the attempt sent from (traffic shaping), else the pool the item is bound to; null without either, and for `fbl`                                                                                                                    |
| `reply`              | object \| null | `{ code, enhanced, text }`: the reply that decided the outcome (text at most 4096 characters); null for `queued` and `dsn`                                                                                                                                  |
| `nextAttempt`        | string         | `deferred` only: when the next attempt is due                                                                                                                                                                                                               |
| `category`           | string         | `deferred`, `bounced`, `expired`: why, read from `reply` by `haraka/outbound`'s bounce rule packs (`invalid_recipient`, `mailbox_full`, `spam`, `reputation`, `policy`, `rate_limit`, `dns`, `auth`, `greylist`, `transient`, `content`, `virus`, `other`) |
| `local`              | object         | Local delivery only: `{ account, mailbox }`, where a `delivered` copy was stored; both null for a forwarded or discarded copy and for failures                                                                                                              |
| `dsn`                | object         | `dsn` only: `{ action, queueId }`, the notification's action (`failed`, `delayed`, `delivered`, `relayed`) and its own queue item                                                                                                                           |
| `fbl`                | object         | `fbl` only: `{ feedbackType, userAgent, arrivalDate, reportingMta, sourceIp }` from the RFC 5965 report. `recipient` is `""` when the reporter redacted it, `sender` is the report's `Original-Mail-From`                                                   |

### Sinks

- **Webhook** (`[webhook] url`): `POST` of the batch as `application/x-ndjson`, with `X-Haraka-Event-Count` and, with
  a `secret`, `X-Haraka-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (check the time to refuse
  replays). With `gzip` the body goes gzipped with `Content-Encoding: gzip`; the signature still covers the NDJSON
  text. Any 2xx acknowledges. The URL must be `https`. The request goes through `haraka/core/public-net`: it
  reaches only public addresses, checked on the address connected to (so DNS rebinding cannot pass), and a redirect
  is a failure; `allow` opens CIDRs for a collector on the LAN. Batches share a kept-alive connection; an answer
  body past 64 KiB is dropped with its connection.
- **S3** (`[s3] bucket`): one object per batch, `<prefix><yyyy>/<mm>/<dd>/<first event id>-<count>.ndjson.gz`,
  gzipped with `Content-Encoding: gzip` (`gzip = false`: `.ndjson`, plain). The key is made from the batch, so a batch
  sent again overwrites its own object.
- **File** (`[file] path`): appended and fsynced before the acknowledgement; renamed to `<path>.<epoch ms>` at
  `rotate_bytes`, and with `gzip` compressed to `<path>.<epoch ms>.gz`. For Vector, Fluent Bit or `tail -F`.
- **Third-party** (`[main] modules`): an npm module exporting `createSink({ config, log, root })` that returns an
  `EventSink` (`haraka/core`): `send(batch, signal)` resolves once the receiver holds the batch durably. Kafka or
  ClickHouse sinks need only `haraka/core`.

### Public API

- `startEventExporter(options)` → `EventExporter` (`backlog(sink)`, `close(deadlineMs)`, `wal`).
- `EventWal` (the log: `append`, `read`, `ack`, `backlog`, `wait`, `close`).
- Sinks: `webhookSink`, `webhookSignature`, `s3Sink`, `fileSink`.
- Events: `queuedEvents`, `endedEvents`, `dsnEvents`, `fblEvents`, `eventId`.
- Config: `bulkEventsShape`, `bulkEventsSchema`, `sinksFromConfig`, `exporterSettings`, `EVENT_TYPES`.

### Configuration

`bulk-events.ini`; the `bulk-events` service of haraka-suite reads it.

| Section     | Keys (defaults)                                                                                                                                                                                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`    | `types` (all seven), `dir` (`queue/events`, relative to the install root), `max_bytes` (`1GiB`), `segment_bytes` (`16MiB`), `fsync` (true), `fsync_interval` (`1s`), `batch_max` (500), `batch_bytes` (`1MiB`), `batch_wait` (`1s`), `retry_min` (`1s`), `retry_max` (`5m`), `modules` |
| `[webhook]` | `url` (unset: no webhook), `secret`, `timeout` (`30s`), `allow` (CIDRs), `gzip` (false)                                                                                                                                                                                                   |
| `[s3]`      | `bucket` (unset: no S3), `endpoint`, `region` (`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix` (`events/`), `force_path_style` (false), `gzip` (true)                                                                                                       |
| `[file]`    | `path` (unset: no file), `rotate_bytes` (`100MiB`), `gzip` (false)                                                                                                                                                                                                                        |

### Metrics

`haraka_events_written_total{type}`, `haraka_events_dropped_total{reason}`, `haraka_events_sent_total{sink}`,
`haraka_event_batches_failed_total{sink}`, `haraka_events_backlog_bytes{sink}`, `haraka_events_log_bytes`
(docs/METRICS.md).

### Depends on / used by

- Depends on: `haraka/core` (`EventSink`, public-net), `haraka/queue`, `haraka/outbound` and `haraka/suppression` (channel types),
  `haraka/blob-s3` (the S3 client), `@haraka/config`.
- Used by: `haraka-suite` (`bulk-events` service).

### Tests

```sh
timeout 120 npm run test:file -- packages/kernel/haraka/test/bulk-events/*.test.ts packages/kernel/suite/test/bulk-events.test.ts
node bench/outbound/run.ts --only v4 --events   # the drain with export on; without --events: off
```

`crash.test.ts` kills an exporting process while a batch is in flight and checks that a restart ships every event,
repeats keeping their ids.

### Limits and gaps

- A crash while a rotated file is compressed leaves it uncompressed (and possibly a `.gz.tmp`); it is not retried.

## Mail authentication: SPF, DKIM, ARC, DMARC (`src/mailauth`)

Inbound mail authentication as native checks: SPF, DKIM, ARC and DMARC (RFC 9989), the Authentication-Results header,
and Junk filing from the findings. The plugins ship with the server (`builtinPlugins` in `haraka`) and run in the SMTP
session when `config/plugins` names them; verification uses the `mailauth` library (MIT) over the server's DNS
service.

### What it does

- `spf` check (phase `mail`): SPF on MAIL FROM, or on HELO for the null sender. Findings `mfrom`, `domain`. No verdict
  by default; an operator can add `mfrom=fail = reject 550 5.7.23` under `spf.ini [policy]`.
- `dkim` check (`data_post`): verifies every signature (RSA, Ed25519). Findings `result` (pass when any passes),
  `pass`, `fail` (signing domains), `signatures`.
- `arc` check (`data_post`): ARC chain verification of arriving mail. Findings `result`, `instance`.
- ARC sealing of what the server forwards (`createArcSealer`, `arc.ini [seal]`, the port of `haraka-plugin-arc`): the
  delivery step seals every alias, list and Sieve `redirect` copy before it is queued, as `d=<domain>` with that
  domain's first DKIM key (`dkim_sign.ini keys_dir`, else a `dkimKeyStoreRef` service). mailauth verifies the message
  as it goes out (SPF for the arrival IP and the envelope sender before SRS, DKIM, DMARC, the existing chain) and
  builds the set; the next receiver can still see the sender's results when SPF or DKIM fails at its end. A message
  that cannot be sealed (no key, DNS timeout, a chain whose newest seal says `cv=fail`) goes on unsealed and is logged.
- ARC sealing of relayed mail (`arcRelaySealPlugin`, loaded beside the `arc` check): with `[seal] domain`, a relayed
  transaction (`[seal] relayed`) or one whose `arc_seal` note is true gets its set at `data_post`, as haraka-plugin-arc
  sealed it; `arc_seal=false` never seals, and `arc_original_sender` is the sender SPF is checked for. The key may
  also be haraka-plugin-dkim's `dkim/<domain>/private` and `selector`.
- `dmarc` check (`data_post`): RFC 9989 with the DNS Tree Walk (`sp=`, `np=`, `t=y`, relaxed alignment through
  Organizational Domains). Findings `result`, `policy`, `domain`, `from`, `disposition`. Defaults:
  `disposition=reject` → 550 5.7.1, `result=temperror` → 451 4.7.5.
- Every SMTP listener (RFC 8601 §5): at end of DATA, before the body filters and `data_post`, the session renames each
  Authentication-Results field that claims this server's authserv-id (auth_results.ini `[main] authserv_id`, else
  `config/me`; also with `clean_auth_results=false`) in place to Original-Authentication-Results, and adds its own,
  `<id>; auth=pass` (no login name: it travels with outbound mail) or `<id>; none`, so the topmost field of ours is
  always this server's. Readers trust only Authentication-Results; the renamed fields stay as a spam signal for
  plugins, milters and the stored message. A message with any gets the result `auth_results` `fail: forged_own_ar`
  with their count in `forged`, the note `forgedOwnArNote` (`haraka/mailauth/authserv`; v3
  `transaction.notes.forged_own_ar`), and one info log line. `haraka/mailauth/authserv` (`authservId`,
  `ownAuthservId`) reads the fields without loading the checks.
- `auth_results` policy (`data_post`): replaces the session's field with one carrying the check results (and
  Received-SPF), plus `auth=pass` for a login.
- Relaying and authenticated sessions (submission, a relay ACL) get none of the checks and keep the session's field:
  `[skip]` in each ini file, `relaying` and `auth` true by default. SPF, DKIM and DMARC on a user's submission only report the
  user's home IP and their unsigned MUA, and a `dmarc=fail` would file their outgoing mail in Junk.
- A private client IP (RFC 1918, loopback, link-local) gets no SPF check, as in v3: an internal host is in no SPF
  record. DMARC judges its mail on DKIM alone.
- `junk` policy: rules over findings (default: DMARC `quarantine`, Rspamd `add_header`/`rewrite_subject`) mark the
  transaction (`junkNote` of `haraka/queue`); haraka-suite's `junk_classify` (`haraka-suite/deliver`) files each local copy
  in the Junk mailbox.

### Public API

- Checks and policies: `spfCheck`, `dkimCheck`, `arcCheck`, `dmarcCheck`, `authResultsPolicy`, `junkPolicy`.
- `verifySpf`, `verifyDkim`, `verifyArc`, `verifyDmarc`, `verificationsOf` (results shared per transaction so DMARC
  reuses SPF and DKIM), `mailauthResolver(dns, signal)`.
- Sealing: `createArcSealer({ domain, keys, dns, me, log, timeoutMs? })` → `ArcSealer`, a function of the forwarded
  queue item and its outgoing body that returns the ARC header block or null. `sealer.changed({ item, received })`
  runs the checks once on the message as it arrived and returns a sealer of each changed copy (mailing lists).
  `sealer.message({ origin, body })` seals a message that is no queue item yet (`ArcOrigin`: IP, HELO, sender, log).
- `dmarcPolicy(domain, dns)` → `none` | `quarantine` | `reject` | null: the DMARC policy for a From domain
  (`sp` for a subdomain under its Organizational Domain's record); a DNS failure throws.
- Config shapes: `authConfigShape`, `authResultsConfigShape`, `junkConfigShape`, `arcSealShape` (`arcSealConfig`).

### Configuration

| File | Keys (defaults) |
| --- | --- |
| `spf.ini`, `dkim.ini`, `arc.ini`, `dmarc.ini` | `[main] strict` (false), `min_bits` (1024), `me` (host name); `[skip] relaying`, `auth` (true: skip the check for a relaying or authenticated session); `[policy]` `finding=value` rules |
| `dkim.ini [sign]`, `[canon]` | haraka-plugin-dkim 1.x's signing keys, which the built-in `dkim` honours: `enabled` (false) signs relayed mail at `queue_outbound` and DSNs at `pre_send_trans_email` with `config/dkim/<domain>/private` and `selector` (the domain of a one-address From, else of Sender, else of the envelope sender, or its nearest parent with a directory), else `dkim.private.key` as `domain` and `selector`; skips a message with `notes.dkim_signed`, and sets it; `headers` (haraka-plugin-dkim's list; `From` always); `[canon] body` (`simple`), headers relaxed |
| `arc.ini [seal]` | `enabled` (true), `domain` (unset: nothing is sealed), `authserv_id` (`config/me`), `timeout` (`20s`), `relayed` (true). Read by the `arc` plugin, which seals relayed mail, and by haraka-suite's `deliver` service, which seals its forwards |
| `auth_results.ini` | `[main] authserv_id` (host name), `received_spf` (true); `[skip] relaying`, `auth` (true: no checks, the session's own field stays) |
| `junk.ini` | `[main] rules` (`dmarc.disposition=quarantine,rspamd.action=add_header,rspamd.action=rewrite_subject`), `mailbox` (`Junk`) |

Enable with `config/plugins` lines `spf`, `dkim`, `arc`, `dmarc`, `auth_results`, `junk` (and `junk_classify` with
haraka-suite).

### Standards

RFC 7208 (SPF), 6376 (DKIM), 8463 (Ed25519), 8301 (key sizes), 8617 (ARC: the check verifies, the sealer seals
what the server forwards), 9989 (DMARC), 8601 (Authentication-Results).

The sealer is a native port of [haraka-plugin-arc](https://github.com/baudehlo/haraka-plugin-arc) (MIT, Matt
Sergeant), whose logic it keeps: mailauth's `authenticate` with `seal`, a header block on top of the message, no
verdict ever. The plugin itself runs at a v3 session's `data_post`, where v4's delivery-time forwards (alias, list,
Sieve `redirect`) are not known yet.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/smtp`, `haraka/queue`; `mailauth` (MIT).
- Used by: `haraka` (built-in plugins).

### Tests

```sh
node --test 'packages/kernel/haraka/test/mailauth/**/*.test.ts'
node conformance/mailauth/blackbox.ts   # Rspamd, Redis and ClamAV containers (Docker)
```

Test messages are signed with `haraka/outbound`'s DKIM signer; DNS comes from fixtures, including SERVFAIL.
`seal.test.ts` seals with the sealer and verifies each set with mailauth's `authenticate` (second hop, `cv=fail`,
timeout, no key, Ed25519); `packages/kernel/haraka/test/arc-seal.test.ts` sends through the real server.

### Limits and gaps

- ARC seals only what delivery forwards (aliases, lists, Sieve `redirect`); a relaying session (submission,
  `queue/smtp_forward`) is not sealed, and a name's domain is not checked against the sealing domain.
- No DMARC aggregate or failure reports.
