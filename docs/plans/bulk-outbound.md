# Plan: bulk outbound (KumoMTA-class sending)

> **Status:** plan, not built; build order in §10. Written against v4 `main` of 2026-12-02; v4 has since added streaming
> delivery, per-recipient ARC sealing, a DKIM key store, outbound `tls=required`/host lists, and the `@haraka/*` 2.x
> modules, none of which change this plan.
>
> **Relation to the outbound `route` hook ([haraka/Haraka#3716](https://github.com/haraka/Haraka/pull/3716)):** the
> route hook answers _where each delivery attempt goes_ (MX, smarthost or LMTP, resolved per attempt); this plan answers
> _how fast and from where_ outbound mail leaves once its destination is known (MX-site grouping, egress IP pools,
> shaping, backoff, campaign/tenant fairness, million-message queues). They stack: shaping applies per (pool, site) to
> the destination the route hook chose.

Plan for adding ESP / bulk-sender outbound capabilities to Haraka v4, written against `main` (`15a9eef7`, 2026-12-02).
File paths and types below are as read from that `main`.

---

## 1. Answer first

1. **Haraka v4 already has the hard protocol pieces.** On a 16-vCPU EC2 box, v4's outbound already beats KumoMTA on raw
   durable relay (2.2×), STARTTLS (1.6×), and queue drain (9,355 msg/s durable; 15,072 msg/s `fsync = false`), and
   already ships connection pooling, PIPELINING, MTA-STS, DANE, REQUIRETLS, TLS-RPT, and multi-key RSA+Ed25519 DKIM.
   The plumbing for bulk sending is half-wired in `main`: `DialTarget.localAddress`, `MxHost.bindIp`, `ConnectionPool`
   keying by source address, `QueueItem.tenant` / `traceId`, `QueueStore.suspend` / `retryNow`, and data-driven
   `ClassRule` classification.
2. **What bulk senders actually choose KumoMTA for is traffic management and queue scale**, not raw SMTP speed:
   - **MX-site grouping** (all Google Workspace or Microsoft 365 domains share one limit);
   - **egress IP pools** with weighted rotation, warmup ramps, and automatic blocklist quarantine;
   - **provider traffic shaping** (per-site msg/sec and conn/sec token buckets, versioned provider profiles, and
     cluster-wide automated backoff from live deferral text — KumoMTA's `tsa-daemon`);
   - **campaign and tenant queues** with fairness, suspend, rebind, and bulk bounce;
   - **million-message deferred-queue footprint** without holding every queued item in worker RAM;
   - **bulk HTTP injection** with templating, **buffered delivery/bounce/FBL webhooks**, and **suppression lists**.
3. **Architecture rule:** keep `haraka/outbound` lean for normal mail servers. Core scheduling seams (site keying,
   rate limits, egress source selection, campaign/pool metadata) live in `haraka/queue` and `haraka/outbound` with
   zero cost when unused; heavy bulk features (Postgres/disk-indexed million-message queue, HTTP injection, event
   shipper, ARF FBLs, shaping automation) ship as opt-in packages and plugins (`@haraka/*` packages, plugins as `@haraka/plugin-*`).

---

## 2. Scope

### In scope

- **MX-site grouping:** ready queues and rate/concurrency limits keyed by `(egressSource, mxSite)` rather than
  recipient domain alone.
- **Egress IP pools & warming:** named source IPs (`localAddress`, EHLO name, weight, warmup schedule), pool routing by
  tenant/campaign/domain, automatic source quarantine on blocklist/block-rule triggers.
- **Traffic shaping & automated backoff:** token-bucket message/connection rate limiters, versioned JSON/YAML provider
  shaping rules + extended bounce classification regexes (compiled with `re2js` for linear-time safety), and a
  cluster-wide shaping coordinator (in-supervisor for single host; Postgres/Redis-backed for clusters) that turns live
  4xx/5xx patterns into temporary rate/concurrency overrides with TTL.
- **Campaign & tenant queue isolation:** `campaign` and `pool` dimensions on `QueueItem` and `QueueFilter`, fair
  scheduling across tenants/campaigns sharing a site, plus admin API suspend, resume, rebind (move to another pool),
  and bulk bounce.
- **Million-message queue backend:** `@haraka/postgres` (`SKIP LOCKED` leases, bodies in `haraka/blob-fs` or
  `haraka/blob-s3`, zero in-RAM item map) and an optional single-node SQLite-indexed queue (`haraka/queue-sqlite`) so
  holding 1M+ deferred messages stays in tens of MB of RAM.
- **Bulk HTTP injection & safe templating (`packages/kernel/haraka/src/bulk-inject`):** scoped `POST /api/v1/inject` with batch recipient
  fan-out, idempotency keys, and safe non-eval template substitution.
- **Event streaming, ARF FBLs & suppression (`packages/kernel/haraka/src/bulk-events`):** durable local-WAL webhook/NDJSON/S3 event
  shipper (through `haraka/core/public-net` SSRF guard), RFC 5965 ARF feedback-loop parser, and per-tenant suppression
  checks at SMTP RCPT and HTTP inject.

### Out of scope (v1 of this track)

- Lua configuration compatibility (v4 uses typed INI/JSON/YAML schemas + TypeScript plugins).
- ClickHouse/Kafka native wire drivers inside core (ship a pluggable `EventSink` interface + built-in webhook/S3/NDJSON
  sinks; Kafka/ClickHouse live as separate third-party plugins).
- Built-in DNSBL polling daemon (expose an admin/hook API to quarantine/restore an egress source; external monitors or
  a small plugin call it).

---

## 3. How it fits `main`

Every extension point needed already exists or needs minimal additive fields:

| Existing file in `main`                      | What is already there                                                                                                                                             | Additive change needed                                                                                                                                                |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------- | ------------------------------------------------- |
| `packages/kernel/haraka/src/queue/item.ts`         | `QueueItem` has `tenant`, `traceId`, `notes`, `destination: { class, domain, transport, relay }`                                                                  | Optional `campaign?: string                                                                                                                                           | null`, `pool?: string | null`, `site?: string | null`on`Destination`/`QueueItem`/`EnqueueRequest` |
| `packages/kernel/haraka/src/queue/store.ts`        | `QueueStore` has `lease`, `ready`, `suspend`, `retryNow`, `list(QueueFilter)` with `tenant`/`domain`/`class`/`state`; `Lease` designed for Postgres `SKIP LOCKED` | Add `campaign`, `pool`, `site` to `QueueFilter`; add `rebind(filter, target)` and `bounce(filter, reason)` (or keep bounce in outbound over `lease`)                  |
| `packages/kernel/haraka/src/queue/outbound.ts`     | `MxHost` has `bindIp?: string`; `OutboundHooks` has `send_email`, `route`, `get_mx`, `tls_policy`, `deferred`, `bounce`, `delivered`, `delayed`                   | Add `select_egress` hook (or extend `route` result with `pool`, `campaign`); add `site` and `source` to `DeliveryReport` / `DeferInfo`                                |
| `packages/kernel/haraka/src/outbound/dial.ts`     | `DialTarget` already passes `localAddress` to `haraka/wire`                                                                                                      | None                                                                                                                                                                  |
| `packages/kernel/haraka/src/outbound/pool.ts`     | `ConnectionPool` already keys parked connections by `(ip, port, servername, source, mode, user)`                                                                  | Add per-site `maxMessages` override on checkout/park                                                                                                                  |
| `packages/kernel/haraka/src/outbound/classify.ts` | `ClassRule[]` already "shipped as data so it can be replaced"                                                                                                     | Extend `FailureClass` with structured bounce categories (`hard`, `soft`, `block`, `auth`, `content`, `quota`, `ooto`) and compile external rule packs with `re2js`    |
| `packages/kernel/haraka/src/outbound/runner.ts`   | Per-destination concurrency + halves limit on `throttle`                                                                                                          | Replace flat destination map with `(source, site)` scheduler + token-bucket rate limiter + fair round-robin across `(tenant, campaign)` queues + live shaping overlay |
| `packages/kernel/haraka/src/admin.ts`        | `/api/v1/queue*` routes, operator token + tenant scoping                                                                                                          | Add site/campaign summary, suspend/rebind/bounce endpoints, egress pool status, live shaping overrides                                                                |

---

## 4. MX-site grouping, egress IP pools & traffic shaping

### 4.1 MX-site resolver (`packages/kernel/haraka/src/outbound/site.ts`)

- Given a recipient domain, resolve its MX hostnames (reusing `resolveMx` cache) and compute a canonical `SiteId`:
  1. Check explicit provider-mapping rules first (e.g. `*.aspmx.l.google.com` / `*.googlemail.com` → `site:google`,
     `*.mail.protection.outlook.com` → `site:microsoft`, `*.yahoodns.net` → `site:yahoo`, `*.pphosted.com` →
     `site:proofpoint`, `*.mimecast.com` → `site:mimecast`).
  2. Otherwise hash the sorted set of lower-cased MX exchanges (identical to KumoMTA's MX-rollup concept): any two
     domains sharing the exact same MX set automatically share one `SiteId`.
- Cache `domain → { site, mx, expiresAt }` with DNS TTL (bounded LRU, default 50k entries, clamped 60 s–1 h).
- `OutboundRunner` keys concurrency caps, rate limiters, and backoff state by `${sourceName}:${siteId}` instead of
  `destination.domain`. When `egress` / `shaping` are unconfigured, `sourceName = 'default'` and behaviour degrades
  cleanly to today's defaults.

### 4.2 Egress sources & IP pools (`packages/kernel/haraka/src/outbound/egress.ts`)

Config file `egress.ini` (or `egress.json` / `egress.yaml`, hot-reloaded via `@haraka/config`):

```ts
export interface EgressSource {
  readonly name: string;
  readonly ip: string; // IPv4 or IPv6 localAddress
  readonly helo: string; // EHLO hostname matching PTR
  readonly maxConnections?: number;
  readonly warmup?: readonly {
    readonly day: number;
    readonly maxPerHour: number;
    readonly maxPerDay: number;
  }[];
  readonly startedAt?: string; // ISO date for warmup day calculation
  readonly enabled: boolean;
}

export interface EgressPool {
  readonly name: string;
  readonly members: readonly {
    readonly source: string;
    readonly weight: number;
  }[];
}
```

- Pool routing: explicit `route` hook / `X-Haraka-Pool` header (stripped before delivery, only honoured from
  authenticated/trusted injection) / per-tenant default pool in `egress.ini` / fallback `default`.
- Weighted smooth round-robin chooses an active (non-quarantined, under warmup cap) source from the pool; if a source
  is quarantined (manual admin call or shaping rule `suspend_source`), traffic shifts automatically to healthy members
  of the same pool without re-queuing.
- `DialTarget.localAddress` gets `source.ip`, and EHLO sends `source.helo`.

### 4.3 Token buckets & provider shaping (`packages/kernel/haraka/src/outbound/shaping.ts`)

- Each `(source, site)` holds:
  - concurrency cap (`maxConnections`, slow-start ramp from low concurrency on new/cold sites);
  - connection rate token bucket (`maxConnectionRate`, e.g. `10/s`);
  - message rate token bucket (`maxMessageRate`, e.g. `100/m`, `5000/h`);
  - per-connection cap (`maxDeliveriesPerConnection`, overriding `[pool] max_messages` for that site);
  - idle timeout and retry schedule override.
- **Versioned shaping data files:** ship a clean MIT baseline (`packages/kernel/haraka/data/outbound/shaping-defaults.json`
  and `bounce-rules.json`) covering major ISPs (Gmail, Microsoft 365/Outlook, Yahoo/AOL, Apple iCloud, Fastmail,
  Proofpoint, Mimecast) plus operator overlay files (`config/shaping.json` / `shaping.yaml`, hot-reloaded).
- **ReDoS invariant:** every regex in shaping and bounce rule files is compiled via `re2js` (already a dependency in
  `@haraka/sieve`, linear time guaranteed) — arbitrary operator/community regexes can never stall a worker.

### 4.4 Automated shaping coordinator (the `tsa-daemon` equivalent)

- Runs as a lightweight coordinator inside the supervisor (single-host `nodes > 0`) or backed by Postgres/Redis
  (`haraka-suite/notify`, multi-host cluster).
- Every `deferred` and `bounce` reply carries `{ source, site, code, enhanced, text, ts }`.
- When a rule's sliding-window threshold fires (e.g., `>= 5` matches of `421 4.7.28` within 60 s on `(source, site)`),
  the coordinator publishes a `ShapingOverride`:
  - `action: 'throttle' | 'suspend_site' | 'suspend_source'`,
  - `maxConnections`, `maxMessageRate`, `durationMs` (TTL, e.g. 15 min, escalating on repeat triggers, auto-expiring).
- Workers apply overrides immediately in memory via `haraka-suite/notify` without restarting or touching disk. Operators
  inspect and clear overrides via `GET/DELETE /api/v1/outbound/shaping/overrides`.

---

## 5. Campaign/tenant queues & million-message spool

### 5.1 Fair scheduling across `(tenant, campaign)`

- `QueueItem` gains optional `campaign: string | null` and `pool: string | null`.
- Inside each `(source, site)` ready bucket, the scheduler performs weighted round-robin (deficit round-robin) across
  active `(tenant, campaign)` sub-queues instead of pure FIFO:
  - a 500k-message marketing campaign (`campaign = "promo-dec"`) cannot starve transactional mail
    (`campaign = "transactional"` or `null`) from the same or another tenant going to Gmail.
- Admin API additions under `/api/v1/queue`:
  - `GET /api/v1/queue/summary?groupBy=site|campaign|tenant|pool`
  - `POST /api/v1/queue/suspend` / `resume` by `{ tenant?, campaign?, pool?, site?, domain?, durationMs }`
  - `POST /api/v1/queue/rebind` (move queued items matching filter to another `pool` or `relay`)
  - `POST /api/v1/queue/bounce` (administratively fail matching queued items with a chosen 5xx reason, optionally
    suppressing DSNs).

### 5.2 Million-message queue stores (`@haraka/postgres` & `haraka/queue-sqlite`)

Today's `FsQueueStore` keeps a full `Map<QueueId, Entry>` in every worker's heap (~1 KB/item → 1 GB per worker at 1M
deferred items × 16 workers = 16 GB). Two backends solve this behind the existing `QueueStore` contract:

1. **`packages/storage/postgres/src/queue` (`@haraka/postgres`) — cluster & ESP scale:**
   - Metadata table `queue_items` indexed on `(state, class, site, pool, next_attempt_at)` plus `(tenant, campaign)`.
   - Bodies stored in `haraka/blob-fs` or `haraka/blob-s3` (content-addressed: a 100k-recipient campaign with identical
     or shared attachments deduplicates bodies automatically!).
   - `lease()` uses `SELECT ... FROM queue_items WHERE ... FOR UPDATE SKIP LOCKED LIMIT $n`, updating `lease_token`
     and `lease_expires_at` atomically.
   - `onReady` via Postgres `LISTEN/NOTIFY` (already used in `@haraka/postgres/store`).
   - Worker RAM stays O(in-flight items), independent of whether the queue holds 1,000 or 10,000,000 deferred messages.
2. **`packages/kernel/haraka/src/queue-sqlite` (`haraka/queue-sqlite`) — single-node million-message spool:**
   - One WAL SQLite index per queue shard (or owned by a dedicated queue process, matching `store-sqlite` processes) +
     bodies in `haraka/blob-fs` / `haraka-suite/blob-pack`.
   - Zero full-directory `readdir` on startup, bounded RAM at 1M+ deferred messages, no Postgres dependency.
   - `FsQueueStore` stays the default for small/v3-interop installs.

---

## 6. Bulk HTTP injection, event streaming & FBLs

### 6.1 `packages/kernel/haraka/src/bulk-inject` — HTTP injection & safe templating

- Mounted at `/api/v1/inject` on the shared HTTP listener, authenticated by scoped API key or OAuth token (`mail:inject`
  scope, tenant-bound).
- Request shape (JSON, capped body size via `haraka/core` budgets):
  - `envelope_from`, `pool?`, `campaign?`, `idempotency_key?` (dedup window in KV/SQL),
  - `recipients: [{ email, name?, substitutions?, metadata? }]` (capped per request, e.g. 1,000),
  - `content`: either raw RFC 5322 `raw` or structured `{ from, reply_to?, subject, headers?, text?, html?, attachments? }`
    with optional `{{var}}` substitutions (Handlebars-subset pure-TS renderer with HTML escaping in HTML parts, zero
    `eval`/`new Function`, strict nesting/output-size caps, RFC 5322 header CR/LF validation via `assertHeaderField`).
- Generates RFC 8058 `List-Unsubscribe` / `List-Unsubscribe-Post` headers when configured, runs suppression checks
  before enqueueing, runs `dkim_sign`, and enqueues one `QueueItem` per recipient (or grouped by domain when no
  per-recipient substitution).

### 6.2 `packages/kernel/haraka/src/bulk-events` — buffered webhooks, ARF FBLs & suppression

- Subscribes to outbound terminal events (`delivered`, `deferred`, `bounce`, `delayed`) and injection/FBL events.
- Writes structured JSON event records to a bounded local disk WAL (never blocks SMTP/outbound workers on slow
  downstream webhook endpoints!).
- Background flusher batches events (e.g. up to 500 events or 1 s) and delivers to configured sinks:
  - **Webhook sink:** HTTPS POST with HMAC-SHA256 signature header, gzip optional, retries with backoff, **every target
    URL checked through `haraka/core/public-net` SSRF guard** (same class fix as `sec-web`);
  - **NDJSON file sink:** size/time-rotated compressed logs (easy to tail into Vector/FluentBit/ClickHouse);
  - **S3 sink:** batched `.ndjson.gz` objects via `haraka/blob-s3` credentials.
- **ARF feedback-loop parser (RFC 5965):** inbound `deliver` / SMTP hook recognizes `multipart/report;
report-type=feedback-report` on designated FBL addresses (checking SPF/DKIM authentication before trusting), extracts
  `Original-Rcpt-To`, `Feedback-Type`, `Arrival-Date`, and original `Message-ID`/`X-Haraka-Trace`, emits an `fbl`
  event, and adds the recipient to the tenant's suppression list.
- **Suppression store** (SQLite or Postgres, cached in memory with `data_version`/notifier invalidation): keyed by
  `(tenant, recipient, reason: 'hard_bounce' | 'complaint' | 'unsubscribe' | 'manual')`, checked at HTTP inject and
  optionally at authenticated SMTP submission (`550 5.1.1 Suppressed` or silent drop per tenant policy).

---

## 7. Licensing & clean-room check

- Every new package/plugin is **MIT**.
- Regex matching for shaping and bounce rules uses `re2js` (MIT, already in tree).
- KumoMTA is Apache-2.0 (permissive, on the allow-list) — its public documentation and concepts may be read freely;
  shaping defaults and bounce regexes will be authored fresh in MIT JSON/YAML so the repo stays pure MIT with no
  third-party license notices required.
- Templating: small pure-TS Mustache/Handlebars subset (~250 LOC, zero dependencies, ReDoS-free, no code execution).
- Postgres driver: `pg` (MIT, already in tree).

---

## 8. Oracles & verification

1. **Simulated ISP sink (`conformance/outbound/isp-sink.ts`):**
   - Multi-domain mock MX hosting 50 domains behind 3 shared MX sets (simulating Google/Microsoft/Yahoo).
   - Programmable per-site and per-source-IP behaviours: `421 4.7.28` rate throttling, greylisting, connection-count
     enforcement, hard bounce vs soft bounce replies, and source-IP verification (`remoteAddress`).
   - Proves: (a) 50 domains sharing an MX respect ONE site concurrency/rate cap; (b) `tsa` coordinator fires on
     repeated `421 4.7.28` and drops rate across all workers within 1 s, then recovers after TTL; (c) quarantining one
     IP shifts traffic cleanly to remaining pool IPs; (d) a 10k-msg campaign does not starve transactional mail.
2. **Million-message queue benchmark (`bench/queue/million.ts`):**
   - Pre-loads 1,000,000 deferred items into `@haraka/postgres` and `haraka/queue-sqlite`, measures RSS per
     worker (budget: **< 150 MB/worker**), `lease()` p99 latency (**< 10 ms**), `ready()` latency (**< 20 ms**), and
     kill `-9` crash recovery (0 lost/duplicated recipients).
3. **EC2 comparison vs KumoMTA (`bench/ec2/`):**
   - Extend `bench/ec2/` with two bulk-specific rows: (a) multi-domain MX-site shaped delivery (20 domains → 1 MX site,
     capped at 500 msg/s) and (b) 100k-message pre-filled queue drain + memory comparison against KumoMTA.
4. **Security tests (mandatory):**
   - SSRF guard on webhook URLs (private IPs, DNS rebinding, redirect blocking);
   - ReDoS gate (`tools/redos/`) on every shaping and bounce regex;
   - CR/LF injection tests on HTTP inject headers, `X-Haraka-Pool`/`campaign` headers, and template variables;
   - Tenant isolation tests (tenant A cannot suspend/rebind/read tenant B's queue, suppressions, or events; non-trusted
     inbound SMTP cannot spoof `X-Haraka-Pool`).

---

## 9. Work packages & milestones

Designed for parallel execution (≤ 4 agents at once, disjoint directory ownership):

| WP     | Directory ownership                                                          | Scope                                                                                                                                                   | Depends on |
| ------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| **O0** | `packages/kernel/haraka/src/queue/{item,store,outbound}.ts`                       | Interface freeze: `campaign`/`pool`/`site` fields, `QueueFilter` extensions, `rebind`, `select_egress` hook, `EventSink` & `SuppressionStore` contracts | —          |
| **O1** | `packages/kernel/haraka/src/outbound/{site,egress,rate}.ts`                       | MX-site resolver, egress IP pools + warmup + source quarantine, `(source, site)` token-bucket rate limiter, fair `(tenant, campaign)` scheduler         | O0         |
| **O2** | `packages/kernel/haraka/src/outbound/{shaping,tsa,classify}.ts`, `data/`          | Provider shaping data files, `re2js` bounce classifier, in-supervisor / cluster `tsa` shaping coordinator, admin override routes                        | O0, O1     |
| **O3** | `packages/storage/postgres/src/queue/**`                                         | Postgres `SKIP LOCKED` queue store with `haraka/blob-fs`/`blob-s3` bodies, `LISTEN/NOTIFY` wakeups, conformance + crash + 1M-item bench                | O0         |
| **O4** | `packages/kernel/haraka/src/queue-sqlite/**`                                           | Single-node SQLite-indexed queue store (bounded RAM at 1M+ deferred items, optional dedicated queue process)                                            | O0         |
| **O5** | `packages/kernel/haraka/src/bulk-inject/**`                                                     | `POST /api/v1/inject` API, safe `{{var}}` templating, idempotency, batch fan-out, RFC 8058 headers                                                      | O0         |
| **O6** | `packages/kernel/haraka/src/bulk-events/**`                                                     | Disk-WAL event buffer, webhook (SSRF-guarded) / NDJSON / S3 sinks, RFC 5965 ARF FBL parser, per-tenant suppression store                                | O0         |
| **O7** | `packages/kernel/haraka/src/admin.ts`, `packages/kernel/suite/src/admin-ui/**`       | Admin API + UI screens for queue summary by site/campaign, suspend/rebind/bounce, egress pools/warmup, live shaping overrides, suppression list         | O1, O2, O6 |
| **O8** | `conformance/outbound/isp-sink.ts`, `bench/queue/million.ts`, `bench/ec2/`   | Simulated ISP oracle suite, 1M-item memory/latency bench, EC2 bulk comparison vs KumoMTA                                                                | O1–O6      |

### Milestones

- **BO1 (Core bulk routing & shaping — O0 + O1 + O2):** MX-site grouping, egress IP pools, token-bucket rate limits,
  provider shaping rules, and automated `tsa` backoff passing the simulated ISP sink.
- **BO2 (Million-message queue — O3 + O4):** `@haraka/postgres` and `haraka/queue-sqlite` passing the full queue
  conformance + crash kits with < 150 MB worker RSS at 1M deferred messages.
- **BO3 (ESP surface — O5 + O6 + O7):** HTTP injection, buffered webhooks, ARF FBLs, suppression lists, and admin UI.
- **BO4 (Verification — O8):** 1M-item benchmark + EC2 bulk comparison against KumoMTA, full `npm run ci` green.

---

## 10. Build order and design choices

- Build BO1 and BO2 first, then BO3; BO4 verifies.
- Build `haraka/queue-sqlite` first, then `@haraka/postgres`, both behind the pluggable `QueueStore`. The
  database holds only the queue entry (envelope, per-recipient state, destination, next attempt, lease); bodies stay in
  `haraka/blob-fs`/`blob-s3`. NOTIFY is a hint, sent only when a destination goes from empty to non-empty; the
  scheduler keeps a timer on the next due time and polls as a fallback. Cluster docs require synchronous replication
  (Patroni `synchronous_mode_strict`) or state what a failover can lose. The Postgres store uses a separate lease
  table, fillfactor with HOT updates, and batching.
- Each node owns its queue by default (SQLite), with throttles and shaping state shared across the cluster and a
  drain/transfer command. A shared Postgres/YugabyteDB queue is an option for operators who need a dead node's mail to
  keep moving.
- `queue-postgres` SQL also runs on YugabyteDB: Read Committed with `SKIP LOCKED`, the claim index leads with the
  destination, NOTIFY only as a hint, no Postgres-only extensions. The conformance and crash kits run against
  YugabyteDB in a manual workflow before each release.
- The shaping coordinator runs in the supervisor: in memory over IPC on one host; in a cluster each supervisor shares
  state through a pluggable backend (Postgres via `haraka-suite/notify`, or Redis/Valkey; throttles tolerate approximate
  counts).
- Shaping files are YAML/JSON with `re2js` regexes, plus `haraka shaping import kumo shaping.toml` to convert
  KumoMTA's community file (`smol-toml`, used by that command only). Its licence and attribution must be confirmed
  first; without that, ship only our own baseline.
- `packages/kernel/haraka/src/bulk-inject` and `packages/kernel/haraka/src/bulk-events` publish as `haraka/bulk-inject` and `haraka/bulk-events`, in
  `haraka-suite`, not `haraka@4`. The `EventSink` interface lives in `haraka/core`, so third-party sinks (Kafka,
  ClickHouse) need only core. MX-site grouping, IP pools and shaping (BO1) are part of outbound in `haraka@4`.
- Injection templates use a Handlebars-compatible subset in our own interpreter (no compilation to JavaScript):
  variables and nested paths, `{{{raw}}}`, HTML escaping by default, `{{#if}}`/`{{else}}`/`{{#unless}}`, `{{#each}}`
  with `{{this}}` and `@index`; own-property lookups only; limits on output size, iterations and depth. A
  `template_dialect` field (as in KumoMTA) takes `handlebars` (default) or `static`. Amazon SES templates use
  Handlebars, and KumoMTA accepts a Handlebars dialect, so SES templates work unchanged. Tested against SES's
  documented examples and the matching Handlebars spec tests (MIT).

Event export takes its events from `node:diagnostics_channel`, which core publishes to; `haraka/bulk-events` is a
channel subscriber that writes a local WAL and ships batches to sinks with retries and backpressure, marking events sent
only on acknowledgement (at-least-once).
