# @haraka/search-postgres

A `SearchIndex` driver for `@haraka/store` that lives in PostgreSQL: pg_trgm substring candidates plus ranked JMAP
search through `tsvector` or pg_textsearch BM25. It is the cluster default; the server's `store` service
selects it with `store.ini [main] search = postgres`.

## What it does

- Tables in one schema (default `haraka_search`): `docs` (account, EMAILID, the folded text columns), `places`
  (account, mailbox, UID → EMAILID) and `watermark`; text columns use `COLLATE "C"`.
- Numbered migrations in one transaction under a database-wide advisory lock; extensions go in `public`.
- Substring candidates: one pg_trgm GIN index per folded column, `LIKE '%…%'` with escaping; exact on folded text
  (`substring: true`). Terms with NUL or a lone surrogate do not narrow.
- `apply`: one transaction, compare-and-set on the watermark row, placements in order, then the docs of placed ids.
- `candidates`: a `REPEATABLE READ` cursor over places ⋈ docs ordered by mailbox, UID, 500 rows per fetch.
- `ranked` (JMAP `Email/query` with text): `websearch_to_tsquery('simple', …)` over the subject and the first 100,000
  body characters, ranked by `ts_rank` (`ranking: 'tsvector'`) or pg_textsearch BM25 (`ranking: 'bm25'`).
- `sizes()` per table and index; `analyze()` refreshes planner statistics after a bulk load.

## Public API

- `createPostgresSearchIndex({ connectionString | pool, schema?, ranking? })` → `Promise<PostgresSearchIndex>`
  (migrates before it resolves).
- `MIGRATIONS`, `SCHEMA_VERSION`, `Ranking` (`tsvector` | `bm25`), `BM25_IMAGE` (the image `docker/Dockerfile`
  builds: postgres:17 with pg_textsearch).

## Configuration

None read by the package. The server's `store` service passes `store.ini [search]`: `url` (default `[postgres]
url`), `schema` (`haraka_search`) and `ranking` (`tsvector`; `bm25`).

## Standards

Serves RFC 9051 §6.4.4 SEARCH text keys and RFC 8621 §4.4 `Email/query` text filters through `@haraka/store`.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/store`; `pg` (MIT). pg_textsearch (PostgreSQL licence) runs inside the
  database server and is optional.
- Used by: `haraka` (the `store` service).

## Tests

Docker must be running: the tests start their own Postgres containers; the BM25 tests build `BM25_IMAGE` when it is
missing.

```sh
node --test 'packages/storage/search-postgres/test/**/*.test.ts'
node packages/storage/search-postgres/bench/run.ts --messages 100000 --body 1000-4000 --repeat 20
```

`kit.test.ts` runs the search conformance kit under both rankings.

## Limits and gaps

- One shared table set for every account (no partitioning by account).
- Postgres errors propagate unmapped; the indexer retries from the watermark.
- Measured only at 100k messages and under heavy machine load; 1M was skipped.
