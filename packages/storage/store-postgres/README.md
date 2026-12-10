# @haraka/store-postgres

A PostgreSQL `MailStoreDriver` and a LISTEN/NOTIFY `Notifier` for `@haraka/store`, for clusters where several nodes
share one store. The server's `store` service selects it with `store.ini [main] driver = postgres` and
`notifier = postgres`.

## What it does

- Implements `@haraka/store`'s engine semantics in SQL over `pg`: per-mailbox `SELECT … FOR UPDATE` (ascending ids for
  COPY/MOVE), then the account row's `UPDATE … RETURNING modseq` held to COMMIT, so MODSEQ order is commit order.
- Retries serialization failures and deadlocks (40001/40P01).
- Pages statements (`pageSize`) to keep each step under the 5 ms budget.
- Compiles the non-text search keys to SQL (`compileQuery`, `SQL_QUERY_KEYS`); text and header keys are evaluated in
  JavaScript.
- Keeps the change log as `jsonb`.
- Versioned migrations (schema v1 → v4; v3 adds the sharing tables, v4 `mailboxes.recent_uid` for `claimRecent`) under an advisory lock, in a configurable schema, with a frozen v1 fixture.
- Calendars and contacts (`PostgresGroupwareTables`, `postgresGroupwareDriver`).
- Notifier: `pg_notify` on one channel for every account; one LISTEN connection fans out with `beaconMatches` and sends
  each subscriber a resync beacon on every (re)connect.

## Public API

- `createPostgresDriver(options)` → `PostgresDriver`; options `connectionString`, `pool`, `schema`, `pageSize`,
  `retries`, `now`, `newId`.
- `createPostgresNotifier(options)` → `Notifier`; options `connectionString`, `client`, `channel` (default
  `haraka_store`), `reconnectMs`.
- `postgresGroupwareDriver(pool, options)`, `PostgresGroupwareTables`.
- `migrateSchema`, `MIGRATIONS`, `SCHEMA_VERSION`, `quoteIdent`.

## Configuration

None read by the package. The server's `store` service passes `store.ini [postgres]`: `url`, `schema`
(`haraka_store`), `pool_max` (10) and the notifier's `channel` (`haraka_store`); every node migrates at start.

## Standards

The mail semantics are `@haraka/store`'s.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/store`, `@haraka/groupware`; `pg` (MIT).
- Used by: `haraka` (the `store` service); the conformance kit tests it.

## Tests

Docker must be running: the tests start short-lived `postgres:17` containers.

```sh
node --test 'packages/storage/store-postgres/test/**/*.test.ts'
CRASH_ITERATIONS=300 node --test packages/storage/store-postgres/test/crash.test.ts
CONCURRENCY_OPS=200 node --test packages/storage/store-postgres/test/concurrency.test.ts
MODEL_RUNS=200 node --test packages/storage/store-postgres/test/contract.test.ts
```

`reference.test.ts` is a differential test against the in-memory driver.

## Limits and gaps

- Text and header search run in JavaScript (no Postgres collation matches its case folding).
- Text columns cannot hold NUL (`STORE_CANNOT`); a lone surrogate becomes U+FFFD.
- An aborted signal stops between statements; a running statement is not cancelled.
- Writes to one account are serialised on the account row.
- Sharing: the account's sharing rows (`gw_sharing`), a sharee's per-user state (`open(…, { perUser })`) and the
  share index (`share_index`) live in the same schema.
