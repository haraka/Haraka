# @haraka/core

The hook kernel and the shared types of Haraka v4. It has no dependencies and runs inside every process that runs
plugins: the server process (SMTP, IMAP, the other protocols) and any embedder of `createServer()`.

## What it does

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

## Public API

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
  `BOUNCE_CATEGORIES`. Also exported alone as `@haraka/core/events` for browser bundles (the admin UI).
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
- Outbound requests to URLs others chose (`@haraka/core/public-net`): `publicFetch` (http(s) to public addresses only,
  checked on the address the socket connects to, so DNS rebinding cannot pass; redirects returned, never followed),
  `publicAgent` (keep-alive connections for repeated requests to one origin, each checked as it opens), `publicLookup`, `publicOnly`, `isPublicAddress` (IANA special-purpose blocks, embedded IPv4 included) and
  `addressList` (CIDRs an operator opens); refusals throw `NON_PUBLIC_ADDRESS`. The one CIDR list and IPv4-mapped
  helpers of v4: `addressList` → node:net `BlockList`, `inAddressList(list, ip)`, `unmapIpv4`.
- The encrypted body spool (`@haraka/core/spool`): `Spool` (a body on an unlinked file sealed with
  AES-256-GCM per 64 KiB frame; `write`, `read`/`stream`, `end`, `close`, `backlog`, `drained`, `error`),
  `SpoolPause` (stops a connection's reader while more than `SPOOL_WINDOW` bytes wait for the disk),
  `openSpoolBytes` (the `haraka_spool_bytes` gauge) and the `spoolFiles.open` seam. The SMTP session and LMTP-in
  spill to it; deliver copies a body it cannot re-read to it.
- The blob store contract (`@haraka/core/blob`): `BlobStore`, `BlobWriter`, `BlobWriteResult`, `bytesStream`, and
  `StoreError`/`StoreErrorCode`, which blob drivers throw. `@haraka/store` re-exports them; here so that
  `@haraka/blob-fs`, `@haraka/blob-s3` and the queue stores need no suite package.
- External plugin types: MTA Hooks request, response, registration and discovery objects, `MilterSpec`,
  `PolicyDelegationSpec`, `HARAKA_EXT` (`com.harakamail`).
- Sharing rights (`rights.ts`, docs/reference/sharing.md §1): `Right`, `Rights`, `ShareKind`, `Grantee`,
  `SUPPORTED_RIGHTS`, `KNOWN_RIGHTS`, `PRESETS`, `parseRights`, `changeRights`, `normalizeRights`, `imapRights`,
  `effectiveRights`, `checkGrant`, `JMAP_RIGHTS`, `toJmapRights`, `fromJmapRights`. Also exported alone as
  `@haraka/core/rights` for browser bundles (the admin UI, the webmail): it imports no Node built-ins.

## Configuration

None of its own. The kernel's input is `config/plugins`, read by `parsePluginsFile`. Config files are
`@haraka/config/schema`'s.

## Standards

- Enhanced status codes (RFC 3463) on every reject and tempfail decision.
- draft-degennaro-mta-hooks-02 object model (types only; the client is in `@haraka/external`).
- Standard Schema v1: `StandardSchemaV1` and its members under flat names (`StandardSchemaIssue`,
  `StandardSchemaResult`, `StandardSchemaProps`, `InferInput`, `InferOutput`), from `@standard-schema/spec`.

## Depends on / used by

- Depends on: no workspace package; `@standard-schema/spec` (types only).
- Used by: every other package.

## Tests

```sh
node --test 'packages/kernel/core/test/**/*.test.ts'
node bench/kernel/kernel.bench.ts   # per-hook overhead against the 05 §8.3 budgets
```

The kernel, hooks, decisions and error policy are on the 100% coverage list.

## Limits and gaps

- Observe hooks run in a microtask; the protocol calls `observe` after it writes the reply.
- Core defines the service refs only. `haraka` provides DNS, metrics and the clock; KV, pub/sub and the rate limiter
  have no built-in implementation and must be injected (`createServer({ services })`).
