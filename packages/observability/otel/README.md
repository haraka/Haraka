# @haraka/otel

OpenTelemetry traces for Haraka v4: one trace per session, following a message from the connection through its
transaction, the hooks and the checks, into the queue and out to every delivery attempt. Opt-in: the service runs only
when `config/services` lists `otel`, and nothing is built otherwise (the diagnostics channels it subscribes to
are free without a subscriber). Install it beside `haraka` or `haraka-suite` (`npm i -g haraka @haraka/otel`): `haraka`
is its optional peer, so it uses the installed one, and only an install that wants traces gets the OpenTelemetry SDK.

## What it does

- A span per connection (`<protocol> session`, SERVER) whose trace id is the session's trace id, the one log lines
  carry as `trace_id`: the SMTP session's uuid as 32 hex, else a hash of the session id. So a log search and a trace
  agree on the id.
- A `transaction` span under it (one per MAIL…DATA), one span per hook call (`mail`, `rcpt`, `data_post`, …) and per
  command of the line protocols (`FETCH`, `RETR`, `NOOP`, a JMAP method, a DAV request), with the time the kernel
  measured. Decisions, authentication results, check findings (SPF, DKIM, DMARC) and plugin crashes are events on
  the transaction or session span.
- A `delivery attempt` span per queue attempt, a `local delivery` span per delivery to the store, under the
  transaction the message came from; a message delivered by another process continues the trace through
  `QueueItem.traceId`. Recipients by outcome and the provider group are attributes; a bounced recipient marks the
  span as an error.
- Export over OTLP/HTTP with the OpenTelemetry environment variables: `OTEL_EXPORTER_OTLP_ENDPOINT` (unset: the
  service stays off and says so in its health and a warning), `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_TIMEOUT`,
  `OTEL_SERVICE_NAME` (else `haraka`). Exported in batches, flushed at drain.
- While it runs, text log lines carry `trace_id=` (the JSON and logfmt sinks always did).
- `otel.ini [main] sample_ratio` (1): the share of root traces kept. A span under a trace that is already being
  recorded follows it; a delivery of a trace sampled away is sampled again by the ratio.

## Public API

- `service`: the `ServiceFactory` of the `otel` service (`config/services`).
- `otelService({ endpoint?, exporter?, serviceName? })`: the factory with an exporter injected (tests) or an
  explicit endpoint.
- `subscribeTraces({ tracer, log, me? })`: the diagnostics-channel subscribers over any `Tracer`; returns the
  unsubscribe, which ends what is still open.
- `tracesSampler(ratio)`, `traceIdOf(id, traceId?)`, `otelConfigShape`.

## Dependencies

`@opentelemetry/api`, `core`, `resources`, `sdk-trace` 3.x and `exporter-trace-otlp-http` (Apache-2.0; the licence
gate records them in `licences.record.json`).

## Tests

```sh
npm run test:file -- 'packages/observability/otel/test/*.test.ts' packages/kernel/haraka/test/otel-service.test.ts
```

`tracing.test.ts` publishes the channel messages and reads the spans back from an in-memory exporter;
`service.test.ts` runs the service over a recording exporter; `otel-service.test.ts` composes it from
`config/services` through `createServer`, against a local OTLP collector.
