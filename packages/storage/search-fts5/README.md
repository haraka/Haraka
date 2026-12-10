# @haraka/search-fts5

The default `SearchIndex` driver for `@haraka/store`: SQLite FTS5 with the trigram tokenizer, one index file per
account. The server's `store` service runs it in a separate search process (`store.ini [main] search = fts5`) or in
the server process (`fts5-inline`); IMAP SEARCH and JMAP `Email/query` reach it through the store's search planner.

## What it does

- Indexes the folded text of each message (from `@haraka/message-index`'s `IndexedText`) by EMAILID, with its places
  (mailbox, UID) taken from the change log; `apply` is compare-and-set on the account's watermark.
- Returns candidates exact on folded text for terms of three or more characters (`substring: true`), so the store
  verifies only shorter terms and header names; terms under three characters do not narrow.
- Pages candidates ascending by mailbox, then UID (500 per page).
- `startFts5Process`: one forked process or a sharded pool (`shards > 1`, routed by `searchShardOf(account, shards)`)
  serves accounts under `dir` (no synchronous SQLite on a protocol event loop). Each shard forks lazily on first use
  and restarts on the next call after exit; calls in flight fail with `SEARCH_UNAVAILABLE`.
- `reset` deletes an account's index file; `size` reports its bytes on disk.

## Public API

- `createFts5SearchIndex({ dir })` → `Fts5SearchIndex` (a `SearchIndex` plus `size(account)`).
- `startFts5Process({ dir, shards?, execArgv?, env? })` → `Fts5Process` (a `SearchIndex` plus `pid()` and `pids()`).
- `searchShardOf(account, count)`: deterministic account hash matching `@haraka/store-sqlite`'s `shardOf`.
- `AccountIndex`, `accountFile`, `matchExpression`, `narrows`, `SCHEMA_VERSION`, `TRIGRAM`, `PAGE_SIZE`.

## Configuration

`store.ini`, read by the server's `store` service:

| Key | Default | Meaning |
| --- | --- | --- |
| `[main] search` | `fts5` | `fts5` (search process), `fts5-inline` (this process), `none` (scan stored text) |
| `[search] dir` | `store/search` | index files, relative to the install root |
| `[search] processes` | `0` | supervisor FTS5 indexer shards (`0` matches `[processes] count`) |

## Standards

Serves RFC 9051 §6.4.4 SEARCH text keys and RFC 8621 §4.4 `Email/query` text filters through `@haraka/store`.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/store`.
- Used by: `haraka` (the `store` service).

## Tests

```sh
node --test 'packages/storage/search-fts5/test/**/*.test.ts'
PROPERTY_RUNS=300 node --test packages/storage/search-fts5/test/kit.test.ts
node conformance/search/bench.ts --driver fts5-process --messages 100000 --body 1000-4000
node conformance/search/store-bench.ts --messages 20000 --modes none,fts5,fts5-process
```

`kit.test.ts` runs the search conformance kit (`conformance/search/kit.ts`), including a differential property
against the store without an index.

## Limits and gaps

- Candidates are materialised per query (memory grows with hits).
- No ranking (`ranking: false`) and no semantic search.
- With `smtp.ini nodes > 0` and `notifier = in-process`, the supervisor runs the sharded FTS5 indexer pool for all
  workers; workers fork a lazy reader process only when they answer a search query.
