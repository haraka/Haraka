# Metrics

`/metrics` on the admin listener answers Prometheus text format (00 §3.2.9). Every metric carries the `haraka_` prefix;
a counter ends in `_total`, a histogram in `_seconds` or `_bytes`. Names, labels and meanings are listed here, and
`packages/kernel/haraka/test/metrics.test.ts` holds each exported line.

Labels stay low-cardinality: no address, domain or user ever becomes a label (a destination is its provider group, a
certificate its name). The registry subscribes to `node:diagnostics_channel` (`DiagnosticChannels` in `haraka/core`
and each package's own channel map); a channel nobody subscribes to costs nothing.

With worker processes (`smtp.ini nodes`), each worker keeps its own registry; the supervisor sums counters, gauges and
histogram buckets per label set at scrape, except a gauge declared `merge: max` (the oldest queue item's age).

## Sessions and transactions

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_sessions_total` | counter | `protocol` | Sessions opened (`smtp`, `lmtp`, `imap`, `pop3`, `managesieve`; `jmap` and `dav` count an authenticated request as a session). |
| `haraka_sessions_active` | gauge | `protocol` | Sessions open now. |
| `haraka_session_duration_seconds` | histogram | `protocol` | Session length, observed at the end. |
| `haraka_transactions_total` | counter | `outcome` | SMTP transactions by outcome: `queued`, `rejected`, `tempfailed`, `reset`, `aborted`. |
| `haraka_decisions_total` | counter | `plugin`, `hook`, `reason`, `code` | A plugin's verdict, counted once with the reply it produced (`reason`: `returned`, `policy`, `timeout`, `error`). |
| `haraka_hook_duration_seconds` | histogram | `plugin`, `hook` | Time of one hook call; a promise's time is its total. |
| `haraka_message_size_bytes` | histogram | `outcome` | Message size at the end of DATA, by the transaction's outcome. |
| `haraka_spool_pauses_total` | counter | | Times an SMTP session stopped reading while its spool caught up. |
| `haraka_commands_total` | counter | `protocol`, `command`, `status` | IMAP commands (`OK`, `NO`, `BAD`, `-` when a handler answered by itself), POP3 commands (`ok`, `err`, `challenge`, `none`), ManageSieve commands (`ok`, `no`, `bye`), JMAP method calls (`ok`, `error`) and DAV requests (the HTTP status). |
| `haraka_command_duration_seconds` | histogram | `protocol`, `command` | Time of one command or request. |

## Authentication and bans

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_auth_attempts_total` | counter | `protocol`, `mechanism`, `result` | Every credential check of the shared authenticator (SMTP AUTH, IMAP LOGIN/AUTHENTICATE, POP3, ManageSieve, web and JMAP HTTP logins). `result` is `ok` or the failure reason: `bad-credentials`, `unknown-user`, `disabled`, `malformed`, `temporary`, `aborted`, `too-many-attempts` (a ban or lock). |
| `haraka_auth_impersonations_total` | counter | `protocol` | Logins as another user (`auth.ini [main] impersonation`, SASL PLAIN authzid); each also counts as an `ok` attempt. |
| `haraka_bans_total` | counter | `scope`, `origin` | Address bans and account locks placed: `scope` is `ip`, `range` or `account`; `origin` is `auto` (the failure count) or `manual` (an operator). |
| `haraka_bans_lifted_total` | counter | `scope` | Bans and locks lifted (an operator, or the admin API). |
| `haraka_ban_hits_total` | counter | `scope` | Connections and logins refused by an active ban (`ip`) or lock (`account`). |

## Mail authentication

Read from the kernel's `haraka:check` channel, so a check skipped by its `when` (a relaying or authenticated session,
`[skip]` in haraka's `src/mailauth`) counts as `skipped` rather than vanishing.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_mail_auth_results_total` | counter | `check`, `result` | Verifications by `spf`, `dkim`, `arc`, `dmarc`: `pass`, `fail`, `softfail`, `neutral`, `none`, `temperror`, `permerror`, `policy`, or `skipped`. |
| `haraka_dkim_signatures_verified_total` | counter | `result` | Each DKIM signature the `dkim` check verified: `pass` or `fail`. |
| `haraka_dkim_signing_total` | counter | `result` | Messages leaving through `queue_outbound`: `signed`, or `no-key` for the sender domain. |
| `haraka_dkim_signatures_added_total` | counter | `algorithm` | DKIM signatures the `dkim_sign` plugin wrote: `rsa-sha256`, `ed25519-sha256`. |

## Delivery

Outbound attempts (`step="outbound"`, from the runner) and the local delivery step (`step="local"`) publish one end
event each; an attempt with mixed outcomes counts under each. `provider` is the destination's provider group
(`google`, `microsoft`, `yahoo`, `apple`, `amazon`, `mimecast`, `proofpoint`, … named from the exchange host, else the
consumer domain; `other`; `local` for the store): never a domain.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_delivery_attempts_total` | counter | `step`, `result`, `provider` | Attempts by final outcome: `delivered`, `deferred`, `bounced`, `delayed` (outbound); `stored`, `forwarded`, `rejected`, `deferred`, `discarded` (local). |
| `haraka_delivery_recipients_total` | counter | `step`, `result`, `provider` | Recipients by that outcome. |
| `haraka_delivery_failures_total` | counter | `result` (`deferred`, `bounced`), `category`, `provider` | Outbound recipients not delivered, by bounce category (`haraka/outbound` README). |
| `haraka_delivery_active` | gauge | `step` | Attempts and deliveries in flight. |
| `haraka_delivery_attempt_duration_seconds` | histogram | `step` | Time of one attempt (connection, TLS, the SMTP session). |
| `haraka_delivery_latency_seconds` | histogram | `provider` | Queued to delivered: the item's age when a recipient was delivered, retries included. |

Traffic shaping (outbound.ini `[shaping] enabled`; labels are never a site or domain):

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_outbound_shaping_delayed_total` | counter | `reason` | Attempts put off by traffic shaping (`connections`, `rate`, `connection_rate`, `suspended`, `warmup`, `disabled`). |
| `haraka_outbound_shaping_matches_total` | counter | `action` | Replies that matched a shaping automation rule. |
| `haraka_outbound_shaping_overrides` | gauge | `action` | Live shaping overrides (`throttle`, `suspend`, `suspend_site`, `suspend_source`). |
| `haraka_outbound_egress_attempts_total` | counter | `source` | Attempts per egress source (shaping on). |


## HTTP

The shared HTTP(S) listener (admin API, JMAP, webmail, autoconfig, DAV): one event per request once answered.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_http_requests_total` | counter | `mount`, `method`, `status` | `mount` is the matched mount's prefix (empty: no mount, a 400 or 404); `status` is the response status or `aborted` (the client left first). |
| `haraka_http_request_duration_seconds` | histogram | `mount` | Request time, the mount's work included. |
| `haraka_admin_actions_total` | counter | `action` | Operator changes through the admin API core (`shaping.override`, `shaping.clear`, `source.quarantine`, `source.restore`, `queue.suspend`, `queue.resume`, `queue.retry`, `queue.rebind`, `queue.bounce`); each also writes an `[admin]` audit line. |
| `haraka_admin_action_items_total` | counter | `action` | Items those changes matched: queue items, overrides or sources. |

## DNS

The default DNS service (`systemResolver`, `node:dns` with the system resolvers); a lookup its caller aborted is not
counted. `error` carries the code (`DNS_ETIMEOUT`, `DNS_ESERVFAIL`, `DNS_UNSUPPORTED`, …).

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_dns_lookups_total` | counter | `type`, `result` | Lookups by record type (`MX`, `A`, `AAAA`, `TXT`, `PTR`, `CNAME`, `NS`, `SRV`, `SOA`, `TLSA`) and result: `ok`, `nxdomain`, `nodata`, `error`. |
| `haraka_dns_lookup_duration_seconds` | histogram | `type` | Lookup time. |

## Store

The SQLite store's client (`store-sqlite`) publishes every request to a store process; a paged read counts one
request per page.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_store_rpc_total` | counter | `method`, `result` | Requests by driver method (`appendRaw`, `mailboxes`, `query`, `gw.put`, `blob.get`, …): `ok`, `error` (the store answered with an error code), or `unavailable` (the process went away or did not come back). |
| `haraka_store_rpc_duration_seconds` | histogram | `method` | Request time, the store process's work included. |

## Retention

`haraka-suite/retention`, with `retention.ini [main] enabled`. Counters only: each process counts what it did (runs in the
scheduling process, held copies where the removal happened).

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_retention_messages_deleted_total` | counter | | Messages retention policies deleted. |
| `haraka_retention_deleted_bytes_total` | counter | | Their bytes. |
| `haraka_retention_messages_archived_total` | counter | | Messages written to the archive store before deletion. |
| `haraka_retention_held_copies_total` | counter | `kind` | Copies a legal hold kept of removed `message`s and calendar or contact `object`s. |
| `haraka_retention_tombstones_trimmed_total` | counter | | Change-log entries trimmed past `[tombstones] max_age`. |
| `haraka_retention_runs_total` | counter | `mode`, `result` | Runs: `run` or `dry-run`; `ok`, or `error` (an account failed, or the run did). Alert when no `ok` run arrives within the interval. |
| `haraka_retention_exports_total` | counter | `result` | Mailbox exports: `done` or `failed`. |

## Event export

`haraka/bulk-events`, with the `bulk-events` service and a sink in bulk-events.ini. Each process counts its own log.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_events_written_total` | counter | `type` | Events written to the log |
| `haraka_events_dropped_total` | counter | `reason` | Events not exported: `full` (past `max_bytes`), `error` (the write failed) |
| `haraka_events_sent_total` | counter | `sink` | Events a sink acknowledged |
| `haraka_event_batches_failed_total` | counter | `sink` | Batches a sink failed to take (each is retried) |
| `haraka_events_backlog_bytes` | gauge | `sink` | Log bytes a sink has not acknowledged |
| `haraka_events_log_bytes` | gauge | | Bytes of the log on disk |

## Suppression

`haraka/suppression`: the `suppression` service and the `fbl` plugin.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_suppression_added_total` | counter | `reason` | Entries added or replaced: `bounce`, `complaint`, `unsubscribe`, `manual` |
| `haraka_suppression_hits_total` | counter | `reason` | Recipients a check found on the list (SMTP RCPT, injection) |
| `haraka_fbl_reports_total` | counter | `type` | Feedback-loop messages: the ARF feedback type (`abuse`, `fraud`, `virus`, `not-spam`, `auth-failure`, `other` for any other), or `invalid` (no ARF report) |
| `haraka_fbl_reports_ignored_total` | counter | `reason` | ARF reports dropped without authority: `unproven` (no unsubscribe token or list bounce address of this server in the reported message, and no listed reporter), `dkim` (a listed reporter without an aligned DKIM pass) |

## Failures

Registered where the failure is handled, not through a channel.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_plugin_errors_total` | counter | `plugin`, `hook`, `failure` | A plugin that threw, rejected, timed out or returned something invalid (`throw`, `reject`, `timeout`, `invalid-return`); each costs the session a 451 unless `on_error=continue`. |
| `haraka_unhandled_rejections_total` | counter | | Promises rejected with no handler: logged at crit, the process goes on. |
| `haraka_outbound_errors_total` | counter | `step` | Outbound scheduler failures (`fill`, `attempt`). |
| `haraka_local_delivery_errors_total` | counter | `step` | Local delivery loop failures. |

## Queue

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_spool_bytes` | gauge | | Plaintext bytes the open spool files hold on disk. |
| `haraka_queue_depth` | gauge | `class`, `state` | Queued items by traffic class (`local`, `remote`, `dsn`, …) and state (`ready`, `deferred`, …). |
| `haraka_queue_bytes` | gauge | | Bytes of the queued messages. |
| `haraka_queue_oldest_queued_seconds` | gauge | | Age of the oldest queued item (merged by max across workers). |

## TLS and connections

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_tls_handshakes_total` | counter | `side`, `version`, `group` | Handshakes completed, inbound and outbound, by protocol version and key-exchange group (`X25519MLKEM768` on OpenSSL 3.5+). |
| `haraka_tls_handshake_failures_total` | counter | `side`, `error` | Handshakes that failed: the error code, `timeout`, or `closed` (the peer left first). |
| `haraka_tls_handshake_duration_seconds` | histogram | `side` | Handshake time. |
| `haraka_listener_refused_total` | counter | `protocol`, `reason` | Connections refused before the greeting: a listener cap (`max_connections`, `max_connections_per_ip`; SMTP, IMAP, POP3 and the HTTP listener) or a ban (`banned`). |
| `haraka_connection_pauses_total` | counter | `side`, `reason` | Times the wire driver paused a socket under backpressure: `buffer` (unparsed input), `write` (queued output), `inflate` (compressed input). |
| `haraka_certificate_expiry_days` | gauge | `store`, `name` | Days until a certificate expires: the store serving it (`tls.ini`, `acme`) and its first name. Alert on a low value; ACME renews by itself `renew_before_days` (onboard.ini, 30) ahead. |
| `haraka_dns_checks` | gauge | `status` | Checks in the latest DNS report of every hosted domain (onboard's scheduled doctor, `[monitor] interval`, 1 h), by `status`: `ok`, `pending` (published, not yet through the DNS caches), `missing`, `wrong`, `warn`, `error`. No domain label; `/api/v1/onboard/dns-status` names the domains. Alert on `missing`, `wrong` or `error` above 0. |

## Node process

Read at scrape (`process-metrics.ts`); the event-loop sampler and the GC observer start at the first scrape.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `haraka_node_memory_rss_bytes` | gauge | | Resident set size. |
| `haraka_node_memory_heap_used_bytes` | gauge | | V8 heap in use. |
| `haraka_node_memory_heap_total_bytes` | gauge | | V8 heap allocated. |
| `haraka_node_memory_external_bytes` | gauge | | Memory outside V8 held by JS objects. |
| `haraka_node_event_loop_lag_seconds` | histogram | | Delay of a one-second timer, one sample a second. |
| `haraka_node_gc_runs_total` | counter | `kind` | Garbage collections (`minor`, `major`, `incremental`, `weakcb`). |
| `haraka_node_gc_pause_seconds` | histogram | `kind` | Pause time of a collection. |
