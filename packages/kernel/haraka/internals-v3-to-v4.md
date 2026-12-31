# Haraka internals: v3 → v4

Operator upgrade guide (config, behaviour changes, queue commands): [v3-to-v4.md](v3-to-v4.md). This file maps the
code for a developer who knows Haraka v3.4.2 from the inside.

- v3 paths are relative to the v3.4.2 tree (`c142f7d5`); `name:123` is a function at that line in v3.4.2.
- v4 paths are relative to this repo. v4 functions are named, without line numbers.
- Line counts (`wc -l`) are from 2026-12-01 and only show relative size.

## Where things live

| v3 | lines | v4 | lines |
| --- | --- | --- | --- |
| `bin/haraka` | 601 | `packages/kernel/haraka/src/cli.ts`, `v3-cli.ts` | 344, 145 |
| `server.js` (cluster, signals) | 938 | `packages/kernel/haraka/src/supervisor.ts`; `runDaemon`, `guardProcess` in `cli.ts` | 111 |
| `server.js` (setup, listeners) | | `packages/kernel/haraka/src/create-server.ts`, `config.ts`, `service.ts` | 756, 180, 99 |
| `server.js` (sockets), `tls_socket.js`, `line_socket.js` | 844, 24 | `packages/kernel/haraka/src/wire/socket-driver.ts`, `proxy.ts`, `driver.ts`, `engine.ts`; `packages/kernel/haraka/src/cert-stores.ts` | 837, 158, 113, 56 |
| `connection.js` (bytes, framing) | 1946 | `packages/protocols/smtp/src/server-engine.ts`, `parser.ts`, `registry.ts`, `reply.ts` | 849, 152, 126, 26 |
| `connection.js` (`*_respond` reply matrix) | | `packages/protocols/smtp/src/legacy-replies.ts`, `reply-table.ts`; `packages/kernel/haraka/src/smtp/replies.ts` | 190, 79, 107 |
| `connection.js` (session, hooks, AUTH) | | `packages/kernel/haraka/src/smtp/session.ts` (`SessionDriver`), `state.ts`, `handler.ts`, `sender-check.ts`, `credentials.ts` | 831, 355, 50, 82, 21 |
| `transaction.js`, haraka-message-stream | 281 | `packages/kernel/haraka/src/smtp/body.ts` (`MessageBody`), `headers.ts`; `SmtpTransaction` in `state.ts` | 201, 120 |
| `plugins.js` (loader, hook loop) | 606 | `packages/kernel/haraka/src/core/kernel/` (`index.ts`, `phase.ts`, `plan.ts`, `policy.ts`, `scope.ts`, `context.ts`), `packages/kernel/haraka/src/core/loader/` | 381, 635, 145, 88, 44, 222 |
| `plugins.js` for v3 plugins | | `packages/kernel/haraka/src/v3/runner.ts` (`HookRunner`), `plugin.ts`; `packages/kernel/haraka/src/legacy/plugins.ts` | 428, 284, 194 |
| `Connection`/`Transaction` as plugins see them | | `packages/kernel/haraka/src/v3/connection.ts`, `transaction.ts`, `state.ts`, `bridge.ts`; `packages/kernel/haraka/src/legacy/compat.ts` | 367, 204, 129, 94, 235 |
| `logger.js` | 357 | `packages/kernel/haraka/src/core/runtime/logger.ts`; `packages/kernel/haraka/src/v3/logger.ts` | 234, 198 |
| haraka-config | | upstream `@haraka/config/schema` (`lib/schema/loader.js`, `compile.js`, `types.js`) | 390, 340, 221 |
| haraka-results, haraka-notes | | `packages/kernel/haraka/src/core/runtime/results.ts` (`bindResults`), `notes.ts`; `@haraka/results` backs sessions and the test kit | 13, 50 |
| `http/`, `setup_http_listeners` | | `packages/kernel/haraka/src/http.ts`, `admin.ts`, `metrics.ts` | 202, 181, 176 |
| `outbound/index.js` | 348 | `packages/kernel/haraka/src/queue-default.ts`; `packages/kernel/haraka/src/v3/outbound.ts`, `packages/kernel/haraka/src/legacy/outbound.ts` | 60; 52, 60 |
| `outbound/queue.js`, `qfile.js`, `todo.js` | 402, 93, 17 | `packages/kernel/haraka/src/queue/fs-store.ts`, `qfile.ts`, `item.ts`, `store.ts`, `outbound.ts` | 1373, 230, 97, 92, 150 |
| `outbound/hmail.js` | 1529 | `packages/kernel/haraka/src/outbound/runner.ts`, `transport.ts`, `client.ts`, `mx.ts`, `classify.ts` | 634, 370, 336, 138, 112 |
| `outbound/hmail.js` (bounces), haraka-dsn | | `packages/kernel/haraka/src/outbound/dsn.ts`, `dsn-queue.ts` | 134, 153 |
| `outbound/client_pool.js` | 57 | `packages/kernel/haraka/src/outbound/pool.ts`, `dial.ts` | 90, 51 |
| `outbound/tls.js` | 85 | `packages/kernel/haraka/src/outbound/tls-policy.ts`, `mta-sts.ts`, `dane.ts`, `tls-rpt.ts`, `tls-rpt-send.ts`; `packages/protocols/smtp/src/client-policy.ts` | 72, 236, 77, 150, 164, 110 |
| `outbound/config.js` | 134 | `packages/kernel/haraka/src/outbound/config.ts` | 155 |
| `smtp_client.js` | 489 | `packages/protocols/smtp/src/client-engine.ts`; `packages/kernel/haraka/src/outbound/client.ts` (`SmtpClient`) | 429 |
| `plugins/queue/lmtp.js`, `smtp_forward.js`, … | | local delivery: `packages/kernel/suite/src/deliver/`; native ports: `packages/kernel/haraka/src/plugin-bundled/` | |

The rest of the suite (store, IMAP, JMAP, DAV, webmail) has no v3 ancestor and is out of scope here.

## Reading order

1. `packages/kernel/haraka/src/core/hooks.ts` and `decision.ts`: the six hook kinds and the decision set that replace `next(retval)`.
2. `packages/kernel/haraka/src/create-server.ts` (`createServer`): one function assembles everything, in boot order.
3. `packages/kernel/haraka/src/smtp/session.ts` (`SessionDriver`) beside `packages/protocols/smtp/src/server-engine.ts`: v3's
   `connection.js`, split at the byte/session boundary.
4. `packages/kernel/haraka/src/core/kernel/index.ts`, then `phase.ts`: how a hook chain runs, crashes and times out.
5. `packages/kernel/haraka/src/legacy/plugins.ts` (`legacyPluginDefinition`), then `packages/kernel/haraka/src/v3/runner.ts`: how a v3
   plugin becomes one kernel plugin.
6. `packages/kernel/haraka/src/wire/socket-driver.ts`: sockets, TLS, PROXY, backpressure.
7. `packages/kernel/haraka/src/queue/store.ts` and `outbound.ts`: the queue contract and `AttemptEnd`.
8. `packages/kernel/haraka/src/outbound/runner.ts` (`#run`, `#finish`), then `transport.ts` and `client.ts`.

## 1. The SMTP server path

### Flow

```
cli.ts main → runDaemon ─┬─ nodes=0: createServer → server.listen()
                         └─ nodes>0: supervise() forks N workers, each runs createServer → listen()
wire (socket-driver.ts): accept → [PROXY header] → [implicit TLS] → SocketConnection
  bytes → SmtpServerEngineImpl.push → events (command, data chunk, tls-up, …)
  → SessionDriver.onEvent → kernel phase (decide/provide/…) → Decision
  → mapReply (smtp/replies.ts) → engine submit({type:'reply'}) → formatReply → wire writes
end of DATA → data_post → queue/queue_outbound (provide) → plugin receipt, or the core default:
  QueueStore.enqueue (fsync) → 250 → class `local`: deliver worker → mail store
                                    class `remote`: outbound runner → SMTP client → next hop
```

### Process and boot

| v3 | v4 | What changed and why |
| --- | --- | --- |
| `bin/haraka` (nopt flags, `-i` install, `-p`, `-t`, `--qlist`…) | `packages/kernel/haraka/src/cli.ts` `main` (`node:util` `parseArgs`); v3 flags in `v3-cli.ts` (`qlist`, `qstat`, `qunstick`, `order`, `list`) | Subcommands added: `config check`, `explain`, `mcp`, `auth`, `blob`, `store verify`, `quickstart`. Queue flags call the running server's admin API; a second process reading the queue would race its leases. `-p`, `-t`, `--graceful`, `--qempty`, `-i` are gone |
| `Server.daemonize:80` | none | Run under a service manager. `guardProcess` (cli.ts) logs a dropped promise at crit and keeps serving; an uncaught exception exits for the supervisor |
| `init_master_respond:766` (cluster fork), `cluster_exit_listener:824`, `respawn:836` | `supervise` in `supervisor.ts` | The primary only forks and supervises: no plugins, never in the accept path. Linux: independent processes with SO_REUSEPORT (`HARAKA_REUSEPORT=1`, kernel balances accepts); elsewhere node:cluster round robin. A crashed worker restarts after 1 s, doubling per crash of that slot to 30 s |
| `smtp.ini nodes` (default 1) | `nodes` (default 0 = one process, no supervisor; `N`; `cpus`); `workerCount` in `config.ts` | Single process by default; the queue then runs in `exclusive` mode (leases in memory, no watcher) |
| `gracefulRestart:132`, `_graceful:161` (SIGUSR2, pid heirs) | `Supervisor.restart` | One worker at a time: SIGTERM drain, fresh worker on exit. No queue hand-over between pids: the FS queue is shared by rename leases |
| `performShutdown:144` (SIGTERM drain only as pid 1) | `stopOnSignals`, `Server.drain`, `Supervisor.stop` | SIGTERM and SIGINT always drain (`drain_timeout`, 30 s); the supervisor SIGKILLs a worker still running 5 s past that. Drain order: protocol services beside their listeners (421/BYE), the rest in reverse start order |
| SIGHUP → `flushQueue:115` | SIGHUP → `Server.reload` (config) | The temp-fail flush moved to `POST /api/v1/queue/retry` |
| `sendToMaster:328`, `receiveAsMaster:341` | none | No master↔worker RPC: workers share the queue directory and config files |
| `Server.createServer:391`, `load_smtp_ini:32`, `setup_smtp_listeners:631` | `createServer` in `create-server.ts` | Order: `log.ini` → `smtp.ini`/`http.ini`/`config/me`/listeners/`config/services` → service registry (metrics, DNS, clock, FS queue) → extension points → `config/plugins` (native + v3) → native `setup()` → `createKernel` → `init_master`/`init_child` → TLS → `config/services` factories in order → `listen()`. Library mode takes plain objects instead of a directory |
| `listen=`, `port`, `listen_host`, `smtps_port` | `[listener:<name>]` sections of `smtp.ini` (`host`, `port`, `tls`, `auth`, `sender_check`, `proxy`, `proxy_trusted`) | One place for MX, submission and submissions; the section name is also a `config/plugins` scope. v3 keys still work when no section exists |
| plugins own protocols (`init_master` + their own `net.Server`) | `ServiceFactory` (`service.ts`) listed in `config/services` | `smtp`, `store`, `deliver`, `outbound`, `haraka-suite/dav` are built in; any other line names a package. A service returns `tcp` mounts, `http` mounts, `provides` (ServiceRefs), `start`/`drain`/`health` |
| `init_http`, express `server.http.app`, `setup_http_listeners:700` | `packages/kernel/haraka/src/http.ts` (WHATWG `Request`/`Response`, longest-prefix mounts, WebSocket upgrade), `admin.ts` (`/api/v1`), `adminRoutesExtensionPoint` | One HTTP(S) listener for admin API, JMAP, webmail, DAV, MCP. `operator` mounts need the `http.ini [admin] token`, else the install's `data/admin.token` file. Express plugins do not run |

### Sockets and TLS

| v3 | v4 | What changed and why |
| --- | --- | --- |
| `get_smtp_server:575` (`net.createServer`/`tls_socket.createServer`), `onConnect` | `createWireDriver().listen` in `packages/kernel/haraka/src/wire/socket-driver.ts` | One driver for every TCP protocol: SMTP, LMTP-in, IMAP, POP3, ManageSieve (their `tcp` mounts all go through `Server.listen`). Outbound and LMTP-out use the same driver's `connect`. HTTP has its own listener in `http.ts` |
| `line_socket.js` + `process_data:376`/`_process_data:401` (line splitting on the socket) | engines get raw bytes; framing is the engine's | The driver knows no protocol. Engines are sans-IO: `push(bytes)`/`submit(input)`/`transport(event)` return actions (`write`, `starttls`, `close`, timers, pause/resume) (`packages/kernel/haraka/src/wire/engine.ts`) |
| `tls_socket.js` `pluggableStream:34` (socket swap for STARTTLS) | `upgrade()` and `SocketConnection.#starttls` | STARTTLS runs after the 220's write callback; plaintext pipelined behind STARTTLS is discarded |
| `tls_socket.js` `load_tls_ini:198`, `get_certs_dir:445`, `SNICallback:439` | `tls.ini [main] key, cert, min_version` read in `createServer`; `layeredCertStore` in `cert-stores.ts`; `ContextCache` (SNI) in `socket-driver.ts` | Certificates come from `CertStore`s: services (`HarakaService.certStores`, the ACME store in `haraka-suite/onboard`), plugins (`certStoresExtensionPoint`), then tls.ini. A store's `watch` drops cached contexts on renewal. `addOCSP`/`ocspStapler` → `ocspStapler` (`packages/kernel/haraka/src/ocsp.ts`) with `tls.ini [main] ocsp_stapling` (v3 `requestOCSP`), on the wire listeners (`TlsOptions.ocsp`) and HTTPS; no `@haraka/ocsp` dependency. No `config/tls/` directory scan, dhparam or per-plugin TLS options |
| the `tls` plugin advertised STARTTLS when it found a key | built into the `smtp` service; the `tls` plugin line only logs a notice | STARTTLS without a certificate runs plaintext with a warning; implicit TLS without one refuses to boot |
| HAProxy `PROXY` as an SMTP verb (`cmd_proxy:1246`, `connection.ini [haproxy] hosts`), prefix sniffing in `create_smtps_server:439` | `readProxyHeader` (`socket-driver.ts`), `parseProxy` (`proxy.ts`) | PROXY v1 and v2, before any engine byte, only from `proxy_trusted` CIDRs, with a header timeout |
| `inactivity_timeout` | `smtp.ini [main] idle_timeout` (5m; v3's key when unset, `readSmtpConfig`) → driver `idleMs`; write-stall close (30 s); read/write high-water marks; cork per turn | Timers are driver-owned; engines ask for them by name |
| log `[uuid]` via `connection.loginfo` | `DriverConnection.log` bound to `conn_id`; `rebind({ txn_id })` at each transaction | Every line carries `[conn]` or `[conn.n]` (00 §3.2.14, checked by `tools/log-ids`) |

### Protocol engine (`connection.js`, byte half)

`packages/protocols/smtp/src/server-engine.ts` (`SmtpServerEngineImpl`) owns everything the session does not decide:

- Command framing and parsing (`parseCommand`, `parseParams` in `parser.ts`; v3's `cmd_mail:1352`/`cmd_rcpt:1419`
  used haraka-rfc1869 in `connection.js`). The session receives one parsed command at a time; pipelined commands wait
  in the engine buffer. v3 counted them with `count_complete_commands:43`.
- ESMTP extensions as a registry (`registry.ts`, `extensions.ts`): an extension declares its MAIL/RCPT parameters.
  Unknown parameters get 555; v3 ignored them.
- DATA: `#scan` finds line starts with `Buffer.indexOf`, unstuffs dots and hands on subarrays of the input. v3 ran
  `accumulate_data:1601` once per line. BDAT/CHUNKING is new.
- Smuggling defences (v3 had some of them): a bare CR in a command → 500 5.5.2, a command ending in a bare LF too
  unless `bare_lf = normalise`; in DATA a CR run before LF is one line end, as in v3; another bare CR or LF gets 451
  and a close (`reject`) or becomes CRLF (`normalise`), and only a real `CRLF.CRLF` ends DATA (a line of only a dot
  beside a bare CR or LF gets 451 in both modes). Commands sent after end-of-DATA, before its reply, get one 503 each;
  a TLS ClientHello on a plaintext port gets 501 and a close.
- A second MAIL in a transaction is 503; v3 reset silently.
- Reply formatting (`reply.ts`), enhanced status codes whenever the registry offers them (RFC 2034 §4: after HELO
  too; never on the greeting, the HELO/EHLO/LHLO reply or a 3xx), AUTH framing (334 rounds, 12288-octet
  lines), LMTP per-recipient replies.
- `smtp.ini [main] max_errors` (10) closes a session after that many error replies.

Tests: v3's connection tests ported (`packages/protocols/smtp/test/v3-ported.test.ts`), a fuzzer and chunk-split properties, and
a differential run against v3.4.2 (`conformance/smtp/diff.ts`, 49 scripts).

### Session (`connection.js`, hook half)

`SessionDriver` in `packages/kernel/haraka/src/smtp/session.ts` runs the phases. Its state lives in `SmtpSession`/
`SmtpTransaction` (`state.ts`), which keep a v3-shaped state object so the compat `Connection` can read it without a
copy.

| v3 | v4 | Notes |
| --- | --- | --- |
| `Connection` constructor, `connect_init_respond:742`, `lookup_rdns_respond:746`, `connect_respond:822` | `SessionDriver.open` | Ban check (`banServiceRef`, 421 4.7.0) before any hook. `connect_init` is `lifecycle`; `lookup_rdns` is `provide` (a plugin may return the name or refuse) |
| `helo_respond:877`, `ehlo_respond:907`, `capabilities` hook | `#hello`; `capabilities` is a `transform` hook | `DISCONNECT` has no case in v3: the hello stands and is answered as for `CONT`, EHLO capabilities included |
| `mail_respond:1008`, `rcpt_respond:1135`, `rcpt_ok_respond:1088` | `#mail`, `#rcpt`, `#rcptDone` | With no plugin deciding `rcpt`, built-in relay rules apply: relaying sessions anywhere, else our domains from the directory or `smtp.ini host_list`. v3 needed `rcpt_to.in_host_list` and logged "No plugin determined if relaying was allowed" |
| AUTH via `auth/auth_base` plugins | `#auth`, `#saslStep` through `saslServiceRef` (`haraka-suite/auth`), else a v3 plugin inheriting auth_base (`legacy/auth.ts`); then the native `auth` decide hook | SASL is a service; an auth plugin (`auth/flat_file` native port) provides it. Without one, the first v3 plugin with auth_base's checks answers the methods its capabilities hook lists, through v4's mechanisms. AUTH only after TLS, unless auth.ini `plaintext_without_tls` (`authPolicyRef`, every auth plugin). Success sets relaying; `auth=required` listeners answer MAIL before AUTH with 530 5.7.0. The password never reaches `notes.auth_passwd` (`credentials.ts`) |
| `xclient` plugin | `#xclient`, `smtp.ini [xclient] hosts` + `config/xclient.hosts` | Postfix semantics: new 220, client must EHLO again |
| `cmd_data:1542`, `data_respond:1566`, `data_done:1644`, `data_post_respond:1693` | `#dataCommand`, `#bdat`, `#data`, `#endOfData` | At end of DATA: size check (`max_data_exceeded`), `max_received` loop check, submission sender check (`sender-check.ts`), Authentication-Results cleanup, `Received`, then `data_post` |
| `received_line:1468` | `#received` | Same wording; prepended at end of DATA, not at DATA start |
| `auth_results:1495`, `auth_results_clean:1530` | `connection.auth_results()` in the compat view; `smtp.ini [headers] clean_auth_results` | Incoming A-R renamed to `Original-Authentication-Results` (RFC 8601 §5). The native `auth_results` policy writes one field for the mailauth checks |
| `queue_outbound_respond:1795`, `queue_respond:1869`, `queue_msg:1753` | `#queue` | `queue`/`queue_outbound` are `provide` hooks returning a `QueueReceipt`. With no provider the core default enqueues (below). v3's `queue` without a plugin answered 451. As in v3, a legacy verdict's reply at these hooks, refusals included, ends in ` (<txn id>)`; `DISCONNECT` at `queue_outbound` falls to the core default |
| `queue_ok_respond:1922` | `queue_ok` `observe` | Runs after the 250 is written, before `reset_transaction`; the transaction stays bound until both are done and the next command waits for them (v3 `reset_transaction:788` paused the connection) |
| `rset`, `quit`, `reset_transaction` | `lifecycle` hooks | Run every handler, awaited, no verdicts |
| `cmd_internalcmd:1263` | removed | It ran any master method named over SMTP |
| `respond:529` + `loop_respond:718` (LOOP after a connect refusal) | `#submit`, `#bannerReply` | v3 LOOP kept: after a 554 at connect every later command but QUIT gets 503 (v3 3.5.2); 421 closes |

### Hook model

v3: one hook loop (`run_hooks:394`, `run_next_hook:427`), every hook the same shape, the verdict a number. v4: hook
kinds with typed decisions (`packages/kernel/haraka/src/core/hooks.ts`, `decision.ts`).

| Kind | Semantics | v3 hooks that became it |
| --- | --- | --- |
| `decide` | series; first decision wins | `connect`, `helo`, `ehlo`, `mail`, `rcpt`, `rcpt_ok`, `data`, `data_post`, `vrfy`, `noop`, `unrecognized_command`, `deny`, outbound `send_email`, `deferred`, `bounce` |
| `provide` | series; first value or refusal wins | `lookup_rdns`, `queue`, `queue_outbound`, `get_mx` |
| `transform` | each handler gets the previous value | `capabilities`; new: `body_filter`, outbound `route`, `tls_policy`, `select_egress` |
| `check` | parallel inside a decide phase; returns findings, policy decides | new (`defineCheck`) |
| `lifecycle` | every handler, in order, awaited, no verdict | `connect_init`, `rset`, `quit`, `reset_transaction`, `init_master`, `init_child`, `pre_send_trans_email` |
| `observe` | after the reply is written; settles with its handlers or at the deadline, and only SMTP awaits it (`queue_ok`) | `queue_ok`, `disconnect`, `log`, outbound `delivered`; new `delayed` |

| v3 `next(…)` | v4 return |
| --- | --- |
| `CONT` / `next()` | `undefined` or `cont()` |
| `OK` | `accept()`; a provided value in `provide` hooks |
| `DENY` | `reject(code, enhanced, text)` |
| `DENYSOFT` | `tempfail(code, enhanced, text)` |
| `DENYDISCONNECT` / `DENYSOFTDISCONNECT` | `reject(…, { disconnect: true })` / `tempfail(…, { disconnect: true })` |
| `DISCONNECT` | `disconnect()` (421 4.3.2 at session phases) |
| `DELAY` (`send_email`) | `tempfail(…, { retryAfter })` |
| `deny` hook `OK` | `accept()` from a native `deny` handler |
| none | `discard(reason)`, `quarantine(reason, mailbox?)`, `reply(…)` |

- **Crashes** (00 §9.1, `on_error`): a throw, rejection, timeout or invalid return answers 451 4.3.0 (421 + close at
  connect), is logged at crit and counted in `plugin_errors_total`. v3 continued after a synchronous throw and
  died on an async rejection. `on_error=continue` on a `config/plugins` line restores v3's behaviour. Phase
  deadline: `smtp.ini plugin_timeout` (30 s); a plugin's own timeout (`timeout_ms=`, a legacy `<name>.timeout`) replaces
  it for that plugin's handlers.
- **Allowed decisions** per hook are in the hook map; the compiler refuses a wrong one for native plugins. A v3 verdict
  the hook cannot carry (OK on `noop`) continues the chain.
- **Checks and policy**: a check returns findings (`spf.mfrom=fail`), stored as top-level keys of its
  `results` entry. Policy turns findings into decisions: `[policy] finding=value` ini rules, then the check's own
  `policy`, then `definePolicy` hooks. `compileRule` in `packages/kernel/haraka/src/core/kernel/policy.ts`.
- **Scopes**: `config/plugins` sections `[listener:]`, `[tenant:]`, `[domain:]`, `[account:]`
  (`packages/kernel/haraka/src/core/loader/plugins-file.ts`, `packages/kernel/haraka/src/core/kernel/scope.ts`). Chains are flattened per scope
  once and cached. v3 had one global chain. SMTP runs listener scopes only; tenant, domain and account scopes reach the
  local delivery hooks, and a plugin they would not reach is refused at start. `[sender:]` is refused.
- **Explain**: every decision records `decidedBy` (plugin, hook, kind, scope, reason, rule, findings).
  `haraka explain <txn or queue id>` and `GET /api/v1/explain/:id` show them.
- **Sync fast path**: a phase stays synchronous until a handler returns a promise; one deadline timer per phase.
- **Typed composition**: `HarakaHooks` (`packages/kernel/haraka/src/hooks.ts`) extends each package's hook map; a name clash
  fails to compile. Plugin authors use `definePlugin`/`defineCheck`/`definePolicy` from `haraka`
  (`packages/kernel/haraka/src/define.ts`).
- **Runtime hook table**: `createHookTable` in `packages/kernel/haraka/src/hook-table.ts` (kind, context, allowed decisions per
  hook; deliver and outbound spread their own tables in).

### How v3 plugins still run

- Loading: `config/plugins` is parsed by `parsePluginsFile` (`packages/kernel/haraka/src/core/loader/plugins-file.ts`); old names are
  redirected by `renameV3Plugins` with v3's `deprecated:319` table (`packages/kernel/haraka/src/v3/renamed.ts`). Each line
  resolves to a native definition (built-ins and `haraka/plugin-bundled` win) or a v3 plugin found in
  `plugins/` (a file or a package directory), `node_modules` (Node's resolution from the root), then v3 master's bundled
  plugins shipped in `packages/kernel/haraka/plugins/`. An install's own `plugins/<name>` file or package
  directory wins over a built-in.
- v3 `Plugin` (`plugins.js:22`: `_get_plugin_path`, `_compile` in a `vm` context, `register_hook`, `inherits`,
  `<name>.timeout` by `get_timeout:256`) → `packages/kernel/haraka/src/v3/plugin.ts` (`Plugin`, `loadAndCompile`). `this.config`
  and `require('haraka-config')` are `@haraka/config` 2, also when the install has its own haraka-config. A plain
  plugin that requires another v3 core dependency gets `haraka/v3`'s 2.x `@haraka/*` module with v3's signatures restored (`packages/kernel/haraka/src/v3/v3-modules.ts`).
- Each v3 plugin becomes one kernel plugin (`legacyPluginDefinition` in `packages/kernel/haraka/src/legacy/plugins.ts`)
  with a handler per hook and `register_hook` priority (`PluginDefinition.prioritized`). The kernel orders a chain by
  priority (native hooks and checks at 0), then `config/plugins` position (`planChain`), which is v3's order: v3
  sorted by priority, ties in load order. Inside each handler, `HookRunner` (`packages/kernel/haraka/src/v3/runner.ts`,
  a port of `run_hooks`/`run_next_hook`, differential-tested against v3's own `plugins.js`) runs that plugin's methods
  of that priority with v3's `next()` semantics on the compat `Connection`. The verdict travels beside the decision, so the reply comes
  from v3's `*_respond` matrix (`legacyReplyTable`, oddities included).
- `v3Hooks` (`packages/kernel/haraka/src/legacy/hooks.ts`) is one table of every hook v3.4.2 runs: the compat object v3
  passed (`connection`, `server`, or an `HMailItem`), its positional params, and how v3's `<hook>_respond` read the
  verdict where that differs from the generic mapping. A v3 hook outside it is not wrapped. Address objects are
  reshaped per plugin (`modern` or `rfc2821`). `legacy-hooks.test.ts` runs a plugin on every row.
- The compat `Connection` (`packages/kernel/haraka/src/legacy/compat.ts`, a subclass of `packages/kernel/haraka/src/v3/connection.ts`)
  and `Transaction` are views: prototype accessors (`stateAccessors` in `packages/kernel/haraka/src/v3/state.ts`) read the v4
  session's state. `transaction.header` and `message_stream` are adapters over the one v4 header list and body
  (`LegacyHeader`, `LegacyMessageStream`).
- `deny` hook: native refusals reach v3 `deny` plugins with v3's params. The cross-plugin `deny` detour inside
  one v3 chain does not run, because each v3 plugin is its own kernel entry.
- `outbound.send_email` from a v3 plugin: `packages/kernel/haraka/src/v3/outbound.ts` → `queueSender`
  (`packages/kernel/haraka/src/legacy/outbound.ts`) → `QueueStore.enqueue`; local recipients get class `local`.
- `server.notes`, `server.cluster` and the v3 logger are provided per process (`legacyRegistry.server`).
- `add_body_filter` and `set_banner`: `v3PartFilter` (`packages/kernel/haraka/src/legacy/body-filters.ts`) gives each
  part's filters what haraka-email-message's Body gave them; `filterBody` (`packages/kernel/haraka/src/smtp/body-filter.ts`)
  runs them before the `body_filter` hook, after DATA and before data_post.
- `transaction.parse_body` and `attachment_hooks`: `SmtpTransaction.parseLegacyBody`
  (`packages/kernel/haraka/src/smtp/state.ts`) runs haraka-email-message's Body over the message after the body
  filters, so `transaction.body` and the attachment streams are v3's.
- Outbound hooks (`send_email`, `get_mx`, `deferred`, `bounce`, `delivered`) run on `HMailItem`
  (`packages/kernel/haraka/src/v3/hmail.ts`), one per delivery attempt: `todo` (`domain`, `mail_from`, `rcpt_to`, haraka-notes
  `notes` from the queued item, `queue_time`, `uuid` = queue id), `num_failures`, `filename` = queue id; `path` is
  null. `get_mx` answers go through v3's `HarakaMx`. v3 verdicts: `send_email` DELAY only; `deferred` OK drops,
  DENYSOFT `<s>` reschedules; `bounce` anything but CONT sends no DSN.
- A plugin that calls `register_hook` after `register()` returns (elasticsearch, after its ES ping; v3 #3734) adds a
  handler and the kernel plans its chains again (`Kernel.replan`); the next phase runs it in priority order.

Parity per bundled plugin, with the test behind each row: [docs/reference/v3-plugin-parity.md](../../../docs/reference/v3-plugin-parity.md).
The test kit `@haraka/test-fixtures` (formerly `haraka-test-fixtures`) is reimplemented over the compat objects in
`packages/kernel/testing` and published as `@haraka/v3-test-fixtures`; a plugin suite installs it under the name it
loads as an npm alias.

### Config, logging, results, notes

| v3 | v4 | Notes |
| --- | --- | --- |
| haraka-config `config.get(name, type, cb)` | `@haraka/config/schema` `createConfigLoader`, `schema()` | Field DSL (`'int=100'`, `duration`, `bytes`, `enum:a\|b`, `secret?`), validated frozen snapshots, `${env:}`/`${file:}` refs, env override `HARAKA_<FILE>__<SECTION>__<KEY>`, JSON Schema export. Reload results: `swapped`, `unchanged`, `kept-old` (invalid file keeps the old snapshot), `restart-required`. v3 plugins keep reading through `@haraka/config` 2 (with v3's `getDir` callback), also when the install has its own haraka-config |
| `config/smtp.ini`, `connection.ini` keys | `smtpSchema` and `readListeners` in `packages/kernel/haraka/src/config.ts` | `haraka config check` validates them. Mapping table: [v3-to-v4.md](v3-to-v4.md#config-mapping) |
| `logger.js` (levels, `log` hook plugins, `[uuid]` slot) | `createLogger` (`packages/kernel/haraka/src/core/runtime/logger.ts`); sinks `textSink`, `jsonSink`, `logfmtSink`; `log.ini [main] level, format, timestamps` | No logger without a context: `conn_id`/`txn_id`/`queue_id`/`account`, or a scope marker (`[boot]`, `[config]`, `[worker:3]`, `[supervisor]`). v3 plugins log through `packages/kernel/haraka/src/v3/logger.ts`, which takes the ids from `logScope` (AsyncLocalStorage). `log` is an `observe` hook |
| haraka-results `transaction.results` | haraka-results stores shared by `ctx.results` (`bindResults`) and v3 plugins | Native findings and v3 results are the same entries |
| haraka-notes | `createNotes` (`packages/kernel/haraka/src/core/runtime/notes.ts`) over the same object; typed keys via `defineNote` | Notes hold JSON only. Queued items keep notes as JSON (`jsonNotes` in `queue-default.ts`) |
| none | metrics (`packages/kernel/haraka/src/metrics.ts`, Prometheus at `/api/v1/metrics`, fed by diagnostics channels) | Per worker; with SO_REUSEPORT a scrape sees one worker |

### Message body (DATA, message stream)

| v3 | v4 | Notes |
| --- | --- | --- |
| `transaction.add_data:137`, `end_data:171`, haraka-message-stream (optional spool via `connection.ini [main] spool_after`) | `MessageBody` (`packages/kernel/haraka/src/smtp/body.ts`) | Chunks kept as received (dot-unstuffed, CRLF); the header block is parsed once when the blank line arrives; every `stream()` is an independent reader. Past `connection.ini spool_after` (25 MiB, as message-stream 2.x) or a full `max_message_memory`, the bytes move to an encrypted, unlinked spool file (`haraka/core/spool`); the session pauses reading while the spool is behind; the at-DATA refusal check and `direct_local` read it through `stream()` |
| `transaction.header` (haraka-email-message) | `Headers` (`headers.ts`), `txn.headers` / `ctx.headers`; the v3 views are `LegacyHeader` (`legacy/compat.ts`) | One header list; edits before DATA go on top of the received block; `decoded()` for RFC 2047. `LegacyHeader` keeps v3's shapes (`get` folded with a trailing `\n`, `get_decoded` without line breaks, `add` keeping the folds it was given; `units.test.ts` compares against the v3 `Header`), and `render()` keeps the folds a message arrived with |
| `transaction.body` (parsed MIME, `parse_body`) | `MessageBody.mime()` → lazy `MimeTree` from `@haraka/message-index` | Parsed only when a check asks for it |
| `connection.ini [max] bytes` (25 MB), checked in `accumulate_data:1601` | `smtp.ini [main] max_message_bytes` (25 MB; v3's key when unset) → SIZE and the engine's limit | Over the limit the engine stops buffering; `max_data_exceeded` runs at the end |

### Queueing at the end of DATA

`#queue` in `session.ts` runs `queue_outbound` when the transaction relays, else `queue` (as v3). A plugin may return a
receipt (v3 `queue/qmail-queue`, `smtp_forward`, `lmtp` run unchanged or natively). With no provider and a queue
store, `defaultEnqueue` (`packages/kernel/haraka/src/queue-default.ts`) splits recipients: our `local` domains → class
`local`, transport `store`; the rest → class `remote`, transport `smtp`, one item per recipient domain.
`QueueStore.enqueue` resolves after fsync, then the client gets `250 2.0.0 Message Queued (<txn id>)`.

v3 sent `queue_outbound` CONT to `outbound.send_trans_email` (remote only) and needed a queue plugin for inbound. In
v4 one queue holds both; the classes decide who leases them.

### Inject paths

- `Server.inject(listener, remote)` (`packages/kernel/haraka/src/inject.ts`): an in-memory connection through the listener's
  real handler and engine, no socket. Tests and embedders use it; v3 had no equivalent.
- Mail from inside the server goes straight to `QueueStore.enqueue`: v3 plugins' `outbound.send_email` (above), JMAP
  `EmailSubmission` (`packages/kernel/suite/src/jmap/mail/submission.ts`, with `holdUntil` for send-later and Undo Send), DSNs
  (`packages/kernel/haraka/src/outbound/dsn-queue.ts`), TLS-RPT reports (`tls-rpt-send.ts`), Sieve redirects and vacation
  (`packages/protocols/sieve/src/forward.ts`), iMIP (`packages/kernel/suite/src/dav/scheduling/scheduler.ts`).
- LMTP-in (`packages/kernel/suite/src/deliver/lmtp.ts`, `deliver.ini [listener:lmtp]`) skips the queue and delivers to the store
  directly, one reply per recipient.

## 2. Outbound

### Flow of one delivery attempt

```
QueueStore (FS)  ── onReady / poll ──▶ OutboundRunner.kick(destination) → #fill
  reserve slots (max_connections, max_per_destination, [classes]) → store.lease(destination, n, lease)
  #attempt → #run:
    send_email (decide)          accept → delivered · tempfail+retryAfter → #delay (delayed) · tempfail → deferred
    [relay] applied → route (transform: Destination)
    #route: relay host | get_mx (provide) | resolveMx (mx.ts)        failure → bounced / deferred
    #policy: MTA-STS lookup → basePolicy → tls_policy (transform) → filterMx   REQUIRETLS checks
    transport.deliver (SmtpTransport): for each MX, each address:
        pool.take (RSET) | dial (wire connect) → greeting → EHLO → STARTTLS/DANE → AUTH
        → pipelined MAIL/RCPT*/DATA → body → per-recipient outcomes → pool.give
    #finish: classify deferrals → retry schedule or expiry bounce → deferred (decide: discard?)
             → DSNs enqueued → store.complete | store.defer → delivered / bounce observe hooks
```

Every attempt ends in terminal events that cover each recipient once (below). A crash inside `#run` defers the item
(451 4.3.0) and quarantines it after `retry.quarantine_after_crashes`.

### Map of v3 outbound

| v3 | v4 | What changed and why |
| --- | --- | --- |
| `outbound/index.js` `send_email:76`, `send_trans_email:215` | `defaultEnqueue` (SMTP path), `queueSender` (v3 plugins), `QueueStore.enqueue` | Enqueue is one call with all destinations; the store splits and fsyncs them as a group |
| `get_deliveries:190` (split per domain, `always_split`) | `EnqueueRequest.rcpts[].destination`; one `QueueItem` per destination | `always_split` is gone; per-recipient state lives in the item |
| `process_delivery:280`, `build_todo:318` (todo JSON + body in one file) | `FsQueueStore.enqueue` (`fs-store.ts`), `encodeNative` (`qfile.ts`) | Same container: 4-byte length, JSON header, raw message. The header is a `QueueItem` (`v: 1`) |
| `TODOItem` (`todo.js`) | `QueueItem` (`packages/kernel/haraka/src/queue/item.ts`) | Adds `traceId`, `tenant`, `destination` (class, domain, transport, relay), per-recipient `status`/`attempts`/`lastReply`/`dsn`, `origin`, `tlsPolicy`, `priority`, `holdUntil`, `quarantined` |
| `HMailItem:67` (one object per file, EventEmitter, `refcount`) | `Lease` + `DeliveryAttempt` (`packages/kernel/haraka/src/queue/outbound.ts`) | Holding a lease is the right to deliver; no in-memory object per queued message |
| `queue.js` `delivery_queue:88` (`concurrency_max`), `temp_fail_queue:105` (`TimerQueue`), `load_queue` | `OutboundRunner` (`runner.ts`): `kick`, `#fill`, `#take`, `#start`; `QueueStore.ready`/`lease`/`onReady` | No in-memory list of every message: ready queues per (class, domain, transport, relay) live in the store. Slots are reserved before the lease awaits |
| per-pid ownership: `rename_to_actual_pid:171`, `scan_queue_pids:381`, `load_pid_queue:319`, heirs on worker exit | rename-as-claim leases in one shared directory | Any worker can take any item; an expired lease is taken over and ends as one `deferred` |
| `qfile.js` names `<arrival>_<next>_<attempts>_<pid>_<uniq>_<counter>_<host>` | `q4_<fmt>_<id>_<rev>_<state>_<nextAttemptAt>_<attempts>_<expires>_<token>` (`formatNative`, `parseName`) | State `R`/`L`/`C`/`Q` in the name. v3 files are indexed in place (id `v3.<queueTime>.<pid>.<uniq>.<counter>`) and rewritten natively on their first change. v3 ignores v4 names. Writing v3 format for a downgrade is not built |
| `__tmp__.` files, `error.` prefix, `delete_dot_files` | the same prefixes; stale temp files removed at open | |
| `flush_queue:302` (SIGHUP, `--qunstick`) | `QueueStore.retryNow` via `POST /api/v1/queue/retry` | |
| `list_queue:111`, `stat_queue:119` (`--qlist`, `--qstat` read the directory) | `QueueStore.list`/`stats`/`get` via `GET /api/v1/queue`, `/queue/stats`, `/queue/:id` | Paged list with filters (`class`, `domain`, `from`, `rcpt`, `state`, `older_than`); `DELETE /queue/:id`; `POST /queue/suspend` per destination (new) |
| `send:182`, `send_email_respond:205` (DELAY) | `send_email` decide in `#run`; `#delay` | DELAY is `tempfail` with `retryAfter`: recipients untouched, one `delayed` event |
| `get_mx:219`, `get_mx_respond:224`, `get_mx_error:273`, haraka-net-utils `get_mx` | `#route` in `runner.ts`; `resolveMx`, `resolveHost`, `sortMx` in `mx.ts`; v3 answers: `mxHosts` (`packages/kernel/haraka/src/v3/hmail.ts`) | NXDOMAIN and Null MX bounce; every other DNS error defers, even a throwing resolver (v3 #3516). Null MX only when every record is `.`. Implicit MX. DNS goes through `dnsServiceRef` |
| `found_mx:290` (`resolve_mx_hosts`, `inet_prefer`) | `resolveHost`, `address_preference` | Default `prefer-ipv4`; every address of every MX is tried |
| `try_deliver:324` (`local_mx_ok`, next MX on connect failure) | `SmtpTransport.deliver` (`transport.ts`) | Loopback/link-local MX skipped. Connection, greeting, EHLO and TLS failures move to the next address; MAIL/RCPT/DATA replies are final for the attempt. After a partly sent body the attempt defers and the next MX waits for the next attempt |
| `try_deliver_host_on_socket:382` (580 lines: an inline client state machine) | `SmtpClient` (`packages/kernel/haraka/src/outbound/client.ts`) over `SmtpClientEngineImpl` (`packages/protocols/smtp/src/client-engine.ts`) | The engine is sans-IO like the server's. EHLO→HELO fallback, LHLO, STARTTLS + re-EHLO, AUTH PLAIN/LOGIN, PIPELINING groups MAIL+RCPT*+DATA when offered (v3 sent one command at a time), SIZE/8BITMIME/SMTPUTF8/DSN/REQUIRETLS only where offered, RFC 5321 §4.5.3.2 timeouts. DATA, not BDAT. Dot-stuffing turns bare CR/LF into CRLF so no relay forwards a smuggled terminator |
| `client_pool.js` `get_client:15`, `release_client:53` (3.4.2: a new socket per delivery, destroyed after) | `ConnectionPool` (`pool.ts`), `socketDialer` (`dial.ts`) | Reuse by (address, port, MX name, source address, mode, AUTH user), RSET on checkout, `pool.max_messages` (100), `pool.idle` (30 s). A pooled connection carries a message only when that message's TLS policy is met. `dial.ts` dials an IP with `servername` = MX name and `localAddress` = `MxHost.bindIp` |
| `split_to_new_recipients:1460` (partial failure → new queue file) | per-recipient outcomes in one item; `complete`/`defer` record each | One file per destination for its whole life |
| `delivered:1320`, `delivered_respond:1407` | `delivered` observe hook with a `DeliveryReport` | v3's positional params become a record. The hook cannot keep the file |
| `temp_fail:1358`, `deferred_respond:1372` | `#finish`: `classify` + `planRetry` (`classify.ts`), `deferred` decide hook | Replies classified (greylist, throttle, dns, connection, timeout, tls, protocol, transient, permanent); greylist waits at least 5 min, throttle 10 min; ±10% jitter. A throttle reply halves the destination's limit, each success gives one slot back. `deferred` must return `discard` to drop mail; v3 deleted on any non-CONT/DENYSOFT |
| `convert_temp_failed_to_bounce:1348` (past `temp_fail_intervals`) | expiry in `#finish` | Past `retry.schedule` or `retry.max_age` (5 d) the recipient bounces 5.4.7 with the last error |
| `bounce:1253`, `bounce_respond:1275`, `populate_bounce_message:977`, `double_bounce:1311` | `bounce` observe hook; `queueDsn` (`dsn-queue.ts`), `buildDsn` (`dsn.ts`) | RFC 3464 in RFC 6522 multipart/report; RFC 6533 for UTF-8 recipients; `Auto-Submitted: auto-replied`; RET absent → `dsn.ret` (HDRS); FULL capped at `dsn.max_full`. NOTIFY honoured, one delay DSN after `retry.delay_notice` (4 h), `relayed` DSNs. DSNs are queue items of class `dsn` (class `local` when the sender has a mailbox here), DKIM-signed for `main.me` when keys exist. Null-sender mail is never bounced; v3's `double_bounce` only logged and unlinked |
| `bounce_message`, `bounce_message_html`, `bounce_message_image` templates | none | Fixed text. A `bounce` hook suppresses the DSN with `discard` (v3: any verdict but CONT); it runs before the DSN is queued |
| `get_force_tls:1414`, `tls.js` `get_tls_options:39`, `[outbound]` in tls.ini, `no_tls_hosts`/`force_tls_hosts` | `basePolicy`, `filterMx` (`tls-policy.ts`), `tls_policy` hook, `planTls` (`packages/protocols/smtp/src/client-policy.ts`) | Strictest wins: `[tls] mode` (`none`, `opportunistic`, `required`, `verify`), a v3 queue file's `force_tls` (at least `required`), `verify_domains`, `no_tls_domains`, MTA-STS, DANE, REQUIRETLS |
| `check_tls_nogo:52`, `mark_tls_nogo:67` (Redis: skip TLS for a failing host for 7 days) | cleartext fallback on a new connection, per attempt, only when STARTTLS itself fails (`#session` in `transport.ts`) | No memory of TLS failures; a policy that requires TLS never falls back |
| none in v3.4.2 core or bundled plugins | MTA-STS (`mta-sts.ts`, RFC 8461), DANE (`dane.ts`, `stubResolver` in `packages/kernel/haraka/src/outbound/dns/`, RFC 7672), REQUIRETLS (RFC 8689), `TLS-Required: No`, TLS-RPT collection and daily sending (`tls-rpt.ts`, `tls-rpt-send.ts`) | MTA-STS policies cached in KV when a KV service exists |
| `get_mx` OK with `auth_user`/`auth_pass`, `smtp_forward` for outbound | `outbound.ini [relay]` (`host`, `port`, `user`, `pass`, `lmtp`, `implicit_tls`) for all non-local mail; `route` hook per destination; `get_mx` returning `MxHost.auth` | A refused AUTH to a relay defers, never bounces. AUTH CRAM-MD5 is not offered |
| `mx.using_lmtp`, `queue/lmtp` | transport `lmtp` (built-in `SmtpTransport` in LMTP mode), also for an MX with `lmtp` (a `get_mx` answer); native `queue/lmtp` queues with that transport | Per-recipient LMTP replies. Unix-socket `path` targets are not supported |
| `queue/lmtp` or `smtp_forward` to a separate mailbox server | class `local` → `startLocalDelivery` (`packages/kernel/suite/src/deliver/worker.ts`) → `DeliverService` (`service.ts`) → `AccountStore.append` | Built-in `deliver` service (`packages/kernel/haraka/src/deliver-service.ts`). Resolve (aliases, lists, forwards, catch-all), Sieve, classify (Junk), quota, store. Local bounces go through outbound's DSN builder (`dsnReporterRef`). An external store over LMTP: `createLmtpStoreTransport` (`lmtp-out.ts`) |
| `pre_send_trans_email` | `lifecycle` in `SessionDriver.#queue`; `sendTransEmail` (legacy/outbound.ts) | Runs on relayed mail before the core enqueue, verdicts ignored as in v3; and on a sessionless transaction for mail plugins send with `outbound.send_email`, DSNs and TLS reports, before outbound signs them |
| `received_header` (`Received: (Haraka outbound)` on relayed mail) | none | The inbound `Received` field already names the submission |
| `notes.outbound_helo`, `mx.bind_helo` | `[main] me` for every connection | Per-MX HELO is not built; `MxHost.bindIp` sets the source address |
| `cfg.disabled` | `[main] enabled` | |
| none | DKIM signing: native `dkim_sign` on `queue_outbound` (`packages/kernel/haraka/src/outbound/dkim/`) | RSA-SHA256 and Ed25519-SHA256, every key of the From domain, oversigning. Keys from `dkimKeyStoreRef` or `config/dkim/<domain>/<selector>.pem` |

### `outbound.ini` keys

The v3 keys of outbound.ini itself are read for their v4 key when that is unset (`outboundConfigSchema`).

| v3 (`outbound/config.js`, `tls.ini [outbound]`) | v4 (`packages/kernel/haraka/src/outbound/config.ts` `outboundConfigShape`) |
| --- | --- |
| `disabled` | `[main] enabled` (true) |
| `concurrency_max` (code default 10000) | `[main] max_connections` (100), `max_per_destination` (10), `[classes] dsn`, `report` (2) |
| `tls` (`opportunistic`; `none`, `required`, `verified`), `enable_tls` | `[tls] mode` (`opportunistic`; `verified` is `verify`) |
| `maxTempFailures` (13), `temp_fail_intervals` (2^(n+5) s, about 3 days) | `[retry] schedule` (`1m,5m,10m,20m,40m,1h*2,2h*2,4h*4,8h*12`, same `*n` syntax, about 5 days), `max_age` (5d), `delay_notice` (4h), `quarantine_after_crashes` (5) |
| `inet_prefer` (`default`, `v4`, `v6`) | `[main] address_preference` (`prefer-ipv4`, `prefer-ipv6`, `ipv4`, `ipv6`) |
| `connect_timeout` (30) | `[timeouts] connect` (30s), `greeting` (5m), `command` (5m), `data_end` (10m) |
| `local_mx_ok` | `[main] local_mx_ok` |
| `always_split`, `received_header` | none |
| `tls.ini [outbound]` `no_tls_hosts`, `force_tls_hosts` | `[tls] no_tls_domains` + `no_tls_hosts`, `verify_domains` + `verify_hosts` (read from tls.ini when unset) |
| `tls.ini [outbound]` `minVersion`, `ca` | `[tls] min_version`, `ca` |
| `tls.ini [outbound]` `key`, `cert` (inherited from `[main]`), `[main] mutual_tls`, `[mutual_auth_hosts]` | `[tls] key`, `cert` (read from `[outbound]` when unset; no inheritance, no per-host certificates) |
| `tls.ini [redis] disable_for_failed_hosts` | none |
| none | `[main] me`, `lease` (10m), `poll` (5s); `[pool]`; `[dsn] ret`, `max_full`; `[tls] mta_sts`, `dane`, `dane_resolver`; `[tls_rpt]`; `[relay]` |

### Hooks

| v3 hook (on `HMailItem`) | v4 hook (`OutboundHooks` in `packages/kernel/haraka/src/queue/outbound.ts`) | Kind |
| --- | --- | --- |
| `pre_send_trans_email` | `pre_send_trans_email` | lifecycle |
| `send_email` | `send_email` | decide: `accept`, `tempfail` (with `retryAfter` = DELAY) |
| none | `route` | transform `Destination` (relay, transport, class) |
| `get_mx` | `get_mx` | provide `MxHost[]`, or `reject`/`tempfail` |
| none | `tls_policy` | transform `TlsPolicy` |
| none | `select_egress` | transform the egress pool name (traffic shaping on) |
| `deferred` | `deferred` | decide: `discard` drops; `tempfail` with `retryAfter` sets the next attempt |
| `bounce` | `bounce` | decide: `discard` sends no DSN; runs before the DSN is queued |
| `delivered` | `delivered` | observe |
| none | `delayed` | observe |

Handlers get `ctx.delivery` (the `DeliveryAttempt`) and `ctx.log` bound to `queue_id`, `trace_id`, the original
`txn_id` and `tenant`, so inbound and outbound lines of one message join on the ids.

### Exactly one terminal event (`AttemptEnd`)

Contract (TSDoc on `AttemptEnd` and `QueueStore`, checked by `conformance/server/queue/kit.ts`):

1. Every attempt reports each of its recipients exactly once: `delivered`, `bounce` or `deferred`, one event per group
   with the same outcome.
2. A `send_email` DELAY ends the attempt with exactly one `delayed` covering every recipient.
3. A crash, timeout or lost lease ends the attempt as `deferred`, fired once before the item is leased again; after a
   restart the process that takes the expired lease fires it.
4. No event fires twice for one attempt and recipient, so a counter raised at attempt start (limit's outbound
   concurrency, postshiba-08) can be lowered on these events and never leaks. v3 had no such rule.

Order inside `#finish`: `deferred` and `bounce` decide hooks → DSNs enqueued → `complete`/`defer` durable →
`delivered` hook. `deferred` and `bounce` run before the state is written, because their verdicts change it. A crash
between steps may repeat a DSN or one of those hooks, never lose a DSN.
Gap: outbound does not fire the `deferred` hook for a lease the store expired after a crash (the store records it).

### Queue store internals (`packages/kernel/haraka/src/queue/fs-store.ts`)

- Durability: enqueue writes temp files, fsyncs them, renames them in, fsyncs the directory once per group.
  `complete`/`defer` claim (`L`→`C`), write rev+1 to a temp file, fsync, rename, unlink the claim, fsync the
  directory. Lease, release and expiry renames are not fsynced.
- Concurrency: a rename of the exact name read is the claim; ENOENT means another process won. `fs.watch` plus a
  full rescan every 30 s keeps each process's index fresh; correctness never depends on the index.
- `exclusive` mode (`nodes=0`): leases in memory, no watcher; a delivery costs one unlink and a grouped directory
  fsync.
- `holdUntil`: not leased before it; `remove(id)` cancels (JMAP send-later and Undo Send).
- Suspensions per destination in `.suspended.json`. Quarantine is state `Q`.
- Crash test: kill -9 under load, every acknowledged item present once with its body
  (`conformance/server/queue/crash-kit.ts`, 150 iterations, 0 failures).
- A Postgres queue store is planned behind the same interface (00 §3.2.7).

### Admin API and v3 queue commands

| v3 | v4 (`packages/kernel/haraka/src/admin.ts`, operator credentials) |
| --- | --- |
| `haraka --qlist` (CLI reads the queue directory) | `GET /api/v1/queue`; `haraka --qlist` calls it |
| `haraka --qstat` | `GET /api/v1/queue/stats` |
| `haraka --qunstick [domain]`, SIGHUP | `POST /api/v1/queue/retry?domain=` |
| `haraka --qempty`, `rm` in the queue dir | `DELETE /api/v1/queue/:id` (no bulk empty) |
| `status` plugin `STATUS QUEUE …` over SMTP | native `status` port (local clients only), and the routes above |
| none | `GET /api/v1/queue/:id`, `POST /api/v1/queue/suspend`, `GET /api/v1/explain/:id`, the admin UI queue page, MCP operator tools |

### Performance

Current numbers against v3 and how to rerun them: [docs/BENCHMARKS.md](../../../docs/BENCHMARKS.md).

## What v3 had that v4 does not

- `INTERNALCMD` (`cmd_internalcmd:1263`): it ran any master method named over SMTP.
- Master↔worker messaging (`sendToMaster`, per-pid queue ownership and heirs): workers share the queue by leases.
- `haraka -p` (plugin scaffold), `-t` (test one plugin), `-i` (install), `--graceful`, `--qempty`.
- `server.http.app` (express) and `init_wss` for plugins: native plugins add routes with `adminRoutesExtensionPoint`
  or a service's `http` mounts.
- `hmail.path` (no file per message).
- `config/tls/` per-host certificate scan, OCSP stapling, dhparam: certificates come from `CertStore`s.
- TLS NO-GO memory in Redis (`mark_tls_nogo`): opportunistic TLS falls back per connection.
- Outbound AUTH CRAM-MD5, per-MX HELO (`bind_helo`, `notes.outbound_helo`), `always_split`, the outbound
  `Received` header, bounce message templates.
- `queue/smtp_bridge` and vpopmaild CRAM-MD5: both need the client's password after the session.
- AUTH PLAIN/LOGIN without TLS on private networks.
- `notes.auth_passwd`.
- Writing v3-format queue files for a downgrade (`v3Interop`).
- LMTP to a unix socket (`lmtp.ini path=`).
