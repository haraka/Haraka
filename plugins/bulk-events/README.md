# @haraka/bulk-events

Delivery event export for bulk and transactional senders: every queued, delivered, deferred, bounced and expired
recipient and every DSN becomes one versioned JSON event, written to a local durable log and shipped in batches to a
webhook, S3 or an NDJSON file. Part of `haraka-suite` (the `bulk-events` service). Off unless `bulk-events` is in
config/services and bulk-events.ini sets a sink; an install without it runs exactly as before.

## What it does

- Subscribes to the `node:diagnostics_channel` channels core publishes: `haraka:queue:queued` (every queue store, once
  the items are durable), `haraka:delivery:delivered`, `:deferred`, `:bounced`, `:expired` (the outbound runner, once
  the queue recorded the outcome), `haraka:delivery:local` (the delivery step of `@haraka/deliver`: queue, `direct_local`
  and LMTP-in), `haraka:dsn:queued` (every DSN) and `haraka:fbl:report` (every feedback-loop report
  the `fbl` plugin of `@haraka/suppression` takes). Without this service nobody subscribes, and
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

## Event schema (version 1)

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
| `lane`               | string \| null | The recipient lane                                                                                                                                                                                                                                          |
| `campaign`           | string \| null | The sending campaign (bulk-inject's `campaign`); null without one, and for `fbl`                                                                                                                                                                            |
| `pool`               | string \| null | The egress pool: the one the attempt sent from (traffic shaping), else the pool the item is bound to; null without either, and for `fbl`                                                                                                                    |
| `reply`              | object \| null | `{ code, enhanced, text }`: the reply that decided the outcome (text at most 4096 characters); null for `queued` and `dsn`                                                                                                                                  |
| `nextAttempt`        | string         | `deferred` only: when the next attempt is due                                                                                                                                                                                                               |
| `category`           | string         | `deferred`, `bounced`, `expired`: why, read from `reply` by `@haraka/outbound`'s bounce rule packs (`invalid_recipient`, `mailbox_full`, `spam`, `reputation`, `policy`, `rate_limit`, `dns`, `auth`, `greylist`, `transient`, `content`, `virus`, `other`) |
| `local`              | object         | Local delivery only: `{ account, mailbox }`, where a `delivered` copy was stored; both null for a forwarded or discarded copy and for failures                                                                                                              |
| `dsn`                | object         | `dsn` only: `{ action, queueId }`, the notification's action (`failed`, `delayed`, `delivered`, `relayed`) and its own queue item                                                                                                                           |
| `fbl`                | object         | `fbl` only: `{ feedbackType, userAgent, arrivalDate, reportingMta, sourceIp }` from the RFC 5965 report. `recipient` is `""` when the reporter redacted it, `sender` is the report's `Original-Mail-From`                                                   |

## Sinks

- **Webhook** (`[webhook] url`): `POST` of the batch as `application/x-ndjson`, with `X-Haraka-Event-Count` and, with
  a `secret`, `X-Haraka-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">` (check the time to refuse
  replays). With `gzip` the body goes gzipped with `Content-Encoding: gzip`; the signature still covers the NDJSON
  text. Any 2xx acknowledges. The URL must be `https`. The request goes through `@haraka/core/public-net`: it
  reaches only public addresses, checked on the address connected to (so DNS rebinding cannot pass), and a redirect
  is a failure; `allow` opens CIDRs for a collector on the LAN. Batches share a kept-alive connection; an answer
  body past 64 KiB is dropped with its connection.
- **S3** (`[s3] bucket`): one object per batch, `<prefix><yyyy>/<mm>/<dd>/<first event id>-<count>.ndjson.gz`,
  gzipped with `Content-Encoding: gzip` (`gzip = false`: `.ndjson`, plain). The key is made from the batch, so a batch
  sent again overwrites its own object.
- **File** (`[file] path`): appended and fsynced before the acknowledgement; renamed to `<path>.<epoch ms>` at
  `rotate_bytes`, and with `gzip` compressed to `<path>.<epoch ms>.gz`. For Vector, Fluent Bit or `tail -F`.
- **Third-party** (`[main] modules`): an npm module exporting `createSink({ config, log, root })` that returns an
  `EventSink` (`@haraka/core`): `send(batch, signal)` resolves once the receiver holds the batch durably. Kafka or
  ClickHouse sinks need only `@haraka/core`.

## Public API

- `startEventExporter(options)` → `EventExporter` (`backlog(sink)`, `close(deadlineMs)`, `wal`).
- `EventWal` (the log: `append`, `read`, `ack`, `backlog`, `wait`, `close`).
- Sinks: `webhookSink`, `webhookSignature`, `s3Sink`, `fileSink`.
- Events: `queuedEvents`, `endedEvents`, `dsnEvents`, `fblEvents`, `eventId`.
- Config: `bulkEventsShape`, `bulkEventsSchema`, `sinksFromConfig`, `exporterSettings`, `EVENT_TYPES`.

## Configuration

`bulk-events.ini`; the `bulk-events` service of haraka-suite reads it.

| Section     | Keys (defaults)                                                                                                                                                                                                                                                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`    | `types` (all seven), `dir` (`queue/events`, relative to the install root), `max_bytes` (`1GiB`), `segment_bytes` (`16MiB`), `fsync` (true), `fsync_interval` (`1s`), `batch_max` (500), `batch_bytes` (`1MiB`), `batch_wait` (`1s`), `retry_min` (`1s`), `retry_max` (`5m`), `modules` |
| `[webhook]` | `url` (unset: no webhook), `secret`, `timeout` (`30s`), `allow` (CIDRs), `gzip` (false)                                                                                                                                                                                                   |
| `[s3]`      | `bucket` (unset: no S3), `endpoint`, `region` (`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix` (`events/`), `force_path_style` (false), `gzip` (true)                                                                                                       |
| `[file]`    | `path` (unset: no file), `rotate_bytes` (`100MiB`), `gzip` (false)                                                                                                                                                                                                                        |

## Metrics

`haraka_events_written_total{type}`, `haraka_events_dropped_total{reason}`, `haraka_events_sent_total{sink}`,
`haraka_event_batches_failed_total{sink}`, `haraka_events_backlog_bytes{sink}`, `haraka_events_log_bytes`
(docs/METRICS.md).

## Depends on / used by

- Depends on: `@haraka/core` (`EventSink`, public-net), `@haraka/queue`, `@haraka/outbound` and `@haraka/suppression` (channel types),
  `@haraka/blob-s3` (the S3 client), `@haraka/config`.
- Used by: `haraka-suite` (`bulk-events` service).

## Tests

```sh
timeout 120 npm run test:file -- plugins/bulk-events/test/*.test.ts packages/kernel/suite/test/bulk-events.test.ts
node bench/outbound/run.ts --only v4 --events   # the drain with export on; without --events: off
```

`crash.test.ts` kills an exporting process while a batch is in flight and checks that a restart ships every event,
repeats keeping their ids.

## Limits and gaps

- A crash while a rotated file is compressed leaves it uncompressed (and possibly a `.gz.tmp`); it is not retried.
