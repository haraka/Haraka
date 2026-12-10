# @haraka/outbound

Outbound mail delivery: MX routing, connection pools, retries, DSNs, TLS policy (MTA-STS, DANE, REQUIRETLS, TLS-RPT)
and DKIM signing. The built-in `outbound` service (`config/services` line `outbound`) runs in the server process and
delivers the queue's `remote`, `dsn` and `report` items over the SMTP client engine.

## What it does

- MX: preference order with random ties, implicit MX, Null MX (556 5.1.10), NXDOMAIN bounces, every other DNS error
  defers; address literals; IPv4/IPv6 order (`address_preference`); unless `local_mx_ok`, an MX on
  this host (a loopback, link-local or interface address) ends the list: MX hosts not preferred over it are skipped
  (RFC 5321 §5.1).
- SMTP client over `@haraka/smtp` and `@haraka/wire`: EHLO with HELO fallback, LHLO, pipelined MAIL/RCPT/DATA,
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
- DSNs: RFC 3464 multipart/report (its text us-ascii, or quoted-printable UTF-8; `BODY=8BITMIME` when it returns 8-bit content), RET FULL/HDRS, ENVID, ORCPT, NOTIFY; one delay DSN per recipient after
  `delay_notice`; `relayed` DSNs; null-sender mail never bounced; DSNs queued as class `dsn` (class `local` for a
  sender with a mailbox here) and DKIM-signed from the key store (`dkimKeyStoreRef`, e.g. the `@haraka/onboard/dkim`
  service, else the files in dkim_sign.ini `keys_dir`, as `dkim_sign` reads them; no key: unsigned), with the keys of `main.me`, else of its
  nearest parent domain with keys (relaxed DMARC alignment); TLS reports too. Before signing, the `beforeQueue` option
  runs on each (haraka runs v3 plugins' `pre_send_trans_email` there, so haraka-plugin-dkim signs them as in v3). The same builder reports the delivery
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
- `dkim_sign` plugin (`queue_outbound`): DKIM-signs relayed mail for the From domain (else the envelope
  sender's) with every key of that domain: RSA-SHA256 and Ed25519-SHA256, simple/relaxed, oversigning, `x=`; keys from
  `dkimKeyStoreRef` or `config/dkim/<domain>/<selector>.pem`.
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

## Public API

- Service: `outboundService(options?)` → `ServiceFactory` (options `transports`, `dialer`, `stsFetch`, `ca`,
  `hostname`, `configDir` for dkim_sign.ini `keys_dir`, `beforeQueue` for generated mail). Needs `queueStoreRef` and `dnsServiceRef`; uses `kvServiceRef`, `clockServiceRef`,
  `metricsServiceRef`, `directoryServiceRef` and `dkimKeyStoreRef` when present; `shaping` gives a supervised worker
  its `ShapingBackend` (`ipcShapingBackend`) and the worker count. Provides `tlsReportsServiceRef`,
  `dsnReporterRef` (DSNs for the delivery step's final outcomes) and `egressAdminRef` (`EgressAdmin`: the shaping view,
  operator overrides and source quarantine, for the admin API). `main.me` defaults to the server's name (config/me).
- `dkimSignPlugin(options?)`, `dkimKeyStoreRef`, `dkimSignConfigShape`, `fileKeyStore`, `memoryKeyStore`,
  `signMessage`, `signHeaders`, `BodyHasher`.
- `queueDsn`, `notifies`, `dsnReporter`, `dsnReporterRef`, `DsnReporter`.
- Building blocks: `OutboundRunner`, `SmtpTransport`, `ConnectionPool`, `StsResolver`, `httpsStsFetch`,
  `TlsReportCollector`, `sendTlsReports`, `stubResolver`, `matchTlsa`, the MX resolver, the DSN builder,
  `retryClass` and `planRetry`, `outboundHookTable`, `deliveryContext`.
- Traffic shaping: `TrafficShaper`, `SiteResolver`, `compileShaping`, `validateLayer`, `mergeLayers`,
  `MemoryShapingCoordinator`, `ShapingBackend`, `ipcShapingBackend`, `shapingHub`, `overrideId`, `fireOverride`,
  `forgotten`, `warmupGrant`, `warmupPeriods` (the coordinator's rules, for cluster backends), `parseOverrideRequest`,
  `manualOverride`, `egressAdmin`, `TokenBucket`, `parseRate`.
- Bounce classification: `classifyReply`, `shippedBounceRules`, `loadBounceRules`, `compileBouncePack`,
  `validateBouncePack`, `parseReplyText` (the categories: `BounceCategory` and `BOUNCE_CATEGORIES` in `@haraka/core`).
- `outboundConfigShape`, `toSettings`, `hostPort`.

## Configuration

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
| `[tls]` | `mode` (`opportunistic`; `none`, `required`: STARTTLS with any certificate, else the next MX; `verify`), `verify_domains`, `no_tls_domains` (recipient domains), `verify_hosts`, `no_tls_hosts` (MX names, addresses, CIDRs), `key`, `cert` (client certificate PEM files in config/, read at start, sent when an MX asks), `mta_sts` (true), `dane` (false), `dane_resolver`, `min_version` (`TLSv1.2`), `ca` |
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
`@haraka/deliver`), it sends no `delivered`/`relayed` report, sends `failed`/`delayed` reports only with
`[dsn] unverified = send` and then headers only, and otherwise logs `… DSN for … not sent: sender not verified …`
with the item's `queue_id`. `DsnReporter.unverified` gives the setting to the vacation and SRS paths.

`dkim_sign.ini [main]`: `canonicalization` (`relaxed/relaxed`), `headers`, `oversign`, `expire` (0 = no `x=`),
`keys_dir` (`dkim`, relative to the config directory). Add `dkim_sign` to `config/plugins` to sign.

## Traffic shaping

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
  `suspend_source` (the source everywhere: its IP is blocklisted). A rule fires once per episode: matches while its
  override is live, or from attempts that started before it, do not count. A repeat within one duration after the
  override ended doubles the duration, up to 8 times. The coordinator runs in the supervisor and reaches every worker over IPC (in the process
  itself without a supervisor); `ShapingBackend` is the interface a cluster backend implements. With `[shaping] backend
  = postgres` the coordinator keeps its state in Postgres or YugabyteDB, with `redis` in Redis or Valkey
  (`@haraka/shaping-cluster`), shared by every host that names the same `url` and `schema` (or `prefix`); each host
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

## Bounce classification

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
channels and so on exported events (`@haraka/bulk-events`), `failures` by category on `haraka:delivery:end` (metric
`haraka_delivery_failures_total{result,category,provider}`), shaping automation rules (`category:`), and
`@haraka/suppression`, which counts a 5xx reply of `[bounce] categories` (default `invalid_recipient`) as a hard
bounce. A recipient past `max_age` keeps the category of its last deferral.

## Standards

RFC 5321, 1870, 2033, 2034, 2920, 3207, 3461 and 3464 (DSN), 3463, 3834, 4954, 6152, 6376 (DKIM), 6522, 6531, 6533,
7505 (Null MX), 7672 (DANE for SMTP), 8301, 8314, 8460 (TLS-RPT), 8461 (MTA-STS), 8463 (Ed25519 DKIM), 8689
(REQUIRETLS).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/queue` (sender verdict),
  `@haraka/smtp`, `@haraka/wire`, `@haraka/sasl`, `haraka` (service types), `re2js` and `yaml` (shaping rules, bounce rule packs), `libqp` (DSN text).
- Used by: `haraka` (built-in `outbound` service and `dkim_sign` plugin), `onboard` (DKIM keys), `plugin-bundled`.

## Tests

```sh
node --test 'packages/services/outbound/test/**/*.test.ts'
node conformance/outbound/postfix.ts      # black-box delivery to Postfix in a container (Docker)
node bench/outbound/run.ts --messages 2000
```

The tests deliver to a v4-engine SMTP sink over TCP (`conformance/outbound`), with a fake DNS zone and a test CA.

## Limits and gaps

- The crash count for quarantine is in memory; a restart resets it.
- After a mid-DATA failure the next MX is tried on the next attempt.
- An expired lease from a crashed process becomes a deferral in the store; outbound fires no `deferred` hook for it.
- DANE needs a DNSSEC-validating resolver on a trusted path (`dane_resolver`).
- Shaping: the site of an item is known before leasing, its pool only after (it may depend on a header), so with
  several pools a leased item can find its own pool full and is put off; limits are per host (shared by workers), not
  per cluster; the `route` and `get_mx` hooks do not change the site an attempt was counted against.
