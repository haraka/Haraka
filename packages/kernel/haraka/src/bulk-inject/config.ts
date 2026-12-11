import { schema } from '@haraka/config/schema'

/** bulk-inject.ini. Tokens are `[token:<name>]` sections, read raw (`parseTokens`): their names are the install's. */
export const bulkInjectSchema = schema({
  main: {
    /** Recipients one request may list. */
    max_recipients: { type: 'int', default: 1000, min: 1, max: 100_000 },
    /** The request body (JSON, attachments in base64 included). */
    max_body: 'bytes=10MiB',
    /** One recipient's rendered message, as queued. */
    max_message_size: 'bytes=10MiB',
    /** Recipients per minute per token, unless the token sets `rate`. */
    rate: { type: 'int', default: 10_000, min: 1 },
    /** How long an idempotency key answers with its first response. */
    idempotency_window: 'duration=24h',
    /** The header outbound picks the egress pool by: shaping `pool_selection.header`. Unset: requests name no pool. */
    pool_header: 'string?',
    /** `#each` turns one render may take, over every loop. */
    template_iterations: { type: 'int', default: 10_000, min: 1 },
    /** Block nesting a template may use. */
    template_depth: { type: 'int', default: 32, min: 1, max: 256 },
  },
  /** Idempotency keys and rate counters, shared by every worker; the server's `kvServiceRef` wins when it has one. */
  store: {
    /** Where idempotency keys and rate counters live. */
    backend: 'enum:sqlite|postgres=sqlite',
    /** A relative path is relative to the install root. */
    path: 'path=data/bulk-inject.sqlite',
    /** Postgres connection string (`backend = postgres`). */
    url: 'secret?',
    /** Postgres schema of the tables. */
    schema: 'string=haraka_bulk_inject',
  },
})
