# @haraka/postgres

The PostgreSQL and YugabyteDB drivers of haraka and haraka-suite, in one package so `pg` is installed only where a
config selects Postgres. haraka and haraka-suite load it when `queue.ini store = postgres`, `store.ini` selects Postgres,
`outbound.ini [shaping] backend = postgres`, `suppression.ini store = postgres` or `auth.ini [directory] backend =
postgres`; without it installed, such a config fails at start with `install @haraka/postgres`. Install it next to haraka
or haraka-suite (`npm install -g haraka @haraka/postgres`): it uses their installed copy (optional peers: it installs neither).

## Queue store (`src/queue`)

A `QueueStore` for `haraka/queue` on PostgreSQL or YugabyteDB: the queue entries in tables, the message bodies in a
blob store. Nothing per item stays in worker memory. Several Haraka hosts can share one queue, so a dead node's mail
keeps moving. The server uses it when `queue.ini [main] store = postgres`; the file queue stays the default.

### What it does

- The database holds only the queue entries: envelope, per-recipient state and last reply, destination, next attempt
  time, lease. The bodies go to `haraka/blob-fs` in `<dir>/bodies`, or to any `BlobStore` passed as `blobs`
  (`haraka/blob-s3` for a shared queue, below).
- A claim is one statement: it locks the destination's first ready items with `FOR UPDATE SKIP LOCKED` in lease order
  (priority, then age) and inserts their `leases` rows. Every process of every host leases from every destination
  without partitioning and without waiting on another's claim. Writers run Read Committed and lock an item row before
  its lease row, so they do not deadlock.
- Leases live in their own table, with a token, an expiry and their holder (`host/pid@process start`). Taking or
  dropping a lease does not rewrite the item. An expired lease ends as one `deferred` for the lost attempt. At open,
  the leases of a process on the same host that is gone are taken back at once instead of after their expiry.
- Durability: a call resolves after its transaction commits; a body is durable in the blob store before its row
  commits. `fsync = false` sets `synchronous_commit = off` and skips body fsyncs.
- Batching: promotion of due items and expiry of leases change at most 5000 rows per transaction; an enqueue writes all
  its items and its body row in one transaction, and an `enqueueMany` all of its requests'.
- `suspend` (a domain, a campaign or a pool), `rebind`, `bounceMatching`, `retryNow`, `list`, `get`, `remove`,
  `quarantine`, `stats` and `summary` for the admin API.

### Hints

The store announces its own changes to its own scheduler (`onReady`) at once. Writers send no `NOTIFY`, because
`LISTEN`/`NOTIFY` serialises every notifying commit on one lock, and YugabyteDB does not support it. Changes by other
processes and hosts are found by:

1. a timer on the next due time in the tables (next attempt, lease expiry, suspension end), which never sleeps more
   than 30 s, so it is also the slow poll;
2. the scheduler's own poll of `ready()` (outbound `poll`, 5 s);
3. `store.hint(target)`, for a hint source such as a change-feed plugin.

`hint(target)` wakes this process's scheduler for one destination: `target` is the destination's `dests.id` (what a
change feed on `items` sees in `dest_id`), its `destKey`, or `'*'` for everything due. A wrong or late hint costs a
query; missing hints cost only latency.

A plugin gets the store from the service registry (`queueStoreRef` from `haraka/queue`). Under a
supervisor (`smtp.ini nodes > 0`) each worker has its own store: `hintQueue(store, target)` (`haraka/queue`) sends the hint to the
supervisor, which passes it to every worker (the IPC message is `QUEUE_HINT`); in a single process it calls
`store.hint` directly. One worker (say `server.worker === 1`) should run the feed, so the install reads it once.

A change feed is the fast path for a busy cluster: a plugin that reads a logical replication slot (pgoutput, a
publication on `items`) and calls `hintQueue` with the `dest_id` of every insert or update whose `state` is 0 (ready).
That covers enqueues, promotions, retries and lease expiries; a `release` also updates its item for this reason. No
change-feed code ships with Haraka.

### Schema

All tables live in one schema (`haraka_queue` by default), created and migrated at open; a newer schema is refused
(`QUEUE_CORRUPT`).

- `items`: `id`, `dest_id`, `state` (0 ready, 1 waiting, 3 quarantined), `next_at`, `priority`, `queued_at`,
  `attempts`, `tenant`, `size`, `body` (blob id) and `data`, the rest of the `QueueItem` as JSON. Fillfactor 80: the
  bookkeeping of a ready item (`attempts`, `data`) changes no indexed column, so those updates are HOT.
- The claim index leads with the destination: `(dest_id, priority DESC, queued_at, id) WHERE state = 0`, so a claim
  reads `limit` rows whatever the backlog. Waiting items have one index by destination and one by due time.
- `leases`: `item_id`, `token`, `expires_at`, `holder`; deleted with the item.
- `dests`: one row per destination key (the whole `Destination` as JSON); never pruned, so every process caches ids.
- `bodies`: one row per body blob, which several items share (the items one enqueue splits per destination, or all
  the items of an `enqueueMany`). After the commit that ends an item, its body row and blob are deleted when no item
  uses them (`items_body`, schema 4), so the items of a batch end without waiting on each other; a row a crash left
  there goes at the next sweep. `refs`, the item count at enqueue, is for processes of earlier versions. Each blob
  starts with 16 random bytes, so no two enqueues share one; `body()` skips them.
- `items.body_at` (schema 3): where the item's body starts in its blob. `enqueueMany` writes the bodies of a batch one
  after another into one blob; a deferred item keeps the whole blob until the last item of its batch is gone.
- `dests.campaign` and `dests.pool` (schema 2): the campaign and pool filters match `dests` rows, as the domain
  filter does. `rebind` and `bounceMatching` move items to another `dests` row.
- `suspended` (per class and domain), `suspended_groups` (per campaign or pool, `suspendKey`), `meta` (the body
  sweep's claim), `schema_version`.

### YugabyteDB

The same SQL runs on YugabyteDB with Read Committed on (`yb_enable_read_committed_isolation=true`): no extensions,
no `NOTIFY`, no advisory locks, and every index a query walks in order names `ASC`/`DESC` on its first column, so
YugabyteDB shards it by range. The manual workflow `.github/workflows/queue-yugabyte.yml` runs the conformance and
crash kits against the `yugabytedb/yugabyte` image.

### Clusters and failover

A queue that several hosts share (`[postgres] shared = true`, store option `shared`) needs bodies every host can read:
`[bodies] store = s3` (any S3-compatible endpoint), or `[bodies] shared = true` for a `dir` every host mounts (NFS,
EFS). With local bodies it refuses to start and names both: another host could lease an item whose body it cannot
read. One host, with any number of processes, keeps its bodies in a local directory.

A queue entry is acknowledged (the client gets its 250) once its commit returns. With asynchronous replication, a
failover loses every commit the new primary had not received: accepted mail disappears, and mail already delivered
can be delivered again because its completion is lost. To lose nothing, run synchronous replication that never falls
back to asynchronous: Patroni `synchronous_mode: true` with `synchronous_mode_strict: true` (or
`synchronous_commit = on` with `synchronous_standby_names` set and no tooling that clears it). YugabyteDB replicates
every write by Raft and loses no acknowledged commit while a majority of each tablet's replicas survives.

Lease expiry compares each host's clock with the expiry written by the holder's host: keep the hosts' clocks in
sync (NTP), and keep the lease time (outbound `lease`) well above the skew.

### Public API

- `createPostgresQueueStore(options)` → `PostgresQueueStore` (a `QueueStore`, with `opened` and `hint`); options
  `url`, `pool` (`pg.Pool` settings such as `max`), `schema`, `dir`, `blobs`, `shared`, `sharedBodies`, `clock`, `log`,
  `fsync` (default true), `onAttemptEnd`.
- `destKey(destination)`, `migrateQueueSchema(client, schema)`, `MIGRATIONS`, `SCHEMA_VERSION`.
- `hintQueue` and `QUEUE_HINT` are `haraka/queue`'s.

### Configuration

`haraka` fills the options from `queue.ini`:

| Key                                                                                                   | Default          | Meaning                                                             |
| ----------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------- |
| `[main] store`                                                                                        | `fs`             | `postgres` selects this store                                       |
| `[main] fsync`                                                                                        | `true`           | `false`: `synchronous_commit = off` and no body fsync               |
| `[postgres] url`                                                                                      | (required)       | `postgres://user:pass@host:port/db`                                 |
| `[postgres] schema`                                                                                   | `haraka_queue`   | the schema of the tables                                            |
| `[postgres] pool`                                                                                     | `10`             | connections per process                                             |
| `[postgres] shared`                                                                                   | `false`          | several hosts lease from this queue (below)                         |
| `[bodies] store`                                                                                      | `fs`             | `fs`: `haraka/blob-fs` in `dir`; `s3`: `haraka/blob-s3`           |
| `[bodies] dir`                                                                                        | `queue-postgres` | the directory of `bodies/`, relative to the install root            |
| `[bodies] shared`                                                                                     | `false`          | `dir` is a filesystem every host mounts (NFS, EFS)                  |
| `[bodies] endpoint`, `bucket`, `region`, `prefix`, `access_key_id`, `secret_access_key`, `path_style` |                  | the S3 bucket (`path_style = true` for most servers other than AWS) |

The role needs `CREATE` on the database for the first open (it creates the schema), then only DML on the schema.

#### Connections

Each process opens up to `[postgres] pool` connections: every worker (`smtp.ini nodes`, `cpus` by default) of every
host that shares the database. Size them so that, with the other pools on the same server (the store's `pool_max`,
suppression, search) and a few for admin sessions, they stay below the server's `max_connections` (100 by default):
`hosts × workers × pool + other pools < max_connections`. Sixteen workers at the default 10 need 160; lower `pool` or
raise `max_connections`.

When the server refuses a connection because every slot is taken (`53300`) or it is starting (`57P03`), the store
waits and asks again for up to 30 s instead of failing the call, and logs a warning at most once a minute. A
refused pool also caps itself at half the connections it holds, down to one, until a minute passes without a
refusal: a busy process never lets a connection go idle, so this is how another process gets a slot. A call
whose transaction committed always resolves: a failure after the commit (the wake-up of the scheduler) is logged.

### Standards

None of its own; the delivery semantics are `haraka/queue`'s.

### Depends on / used by

- Depends on: `haraka/core` (the `BlobStore` type), `haraka/queue`, `haraka/blob-fs`, `pg`.
- Used by: `haraka` (`queue.ini [main] store = postgres`, with `haraka/blob-s3` for `[bodies] store = s3`).

### Tests

```sh
node --test 'packages/storage/postgres/test/queue/**/*.test.ts'        # postgres:17 in Docker
HARAKA_QUEUE_PG_URL=postgres://yugabyte@127.0.0.1:5433/yugabyte node --test packages/storage/postgres/test/queue/conformance.test.ts
QUEUE_CRASH_ITERATIONS=300 node --test packages/storage/postgres/test/queue/crash.test.ts
node bench/queue/million.ts --store postgres     # 1M deferred items: RSS and call latencies
```

The queue conformance kit (`conformance/server/queue/`) runs against it in process, with a peer store, and across
three host processes; `shared.test.ts` has two host processes share a queue with its bodies in S3 (adobe/s3mock); the
crash test kill -9s a host under load and then checks the ledger, the body references and
the blobs.

### Limits and gaps

- `node bench/queue/million.ts --store postgres` (1M deferred items, 1000 destinations, `postgres:17` in OrbStack on
  an M-series Mac): 5 MB RSS beyond the loaded modules, `lease` p99 5 ms, `ready` p99 13 ms, `complete` p99 6 ms,
  `enqueue` p99 16 ms, list of a domain 1 ms, `stats` 230 ms, 1.2 GB in the database and bodies; filling it ran at
  12 000-33 000 items/s.
- `ready()` walks the claim and waiting indexes one destination at a time, so it costs the number of destinations; it
  counts at most 10 000 ready items per destination. `stats()` and `summary()` aggregate every matching item in the
  database (only the page of groups comes back): admin calls, not scheduler ones. A summary's failure categories and a
  `category` filter read the recipients of the matching waiting items.
- Orphaned bodies (a crash between the blob commit and the row commit, or after an item's commit and before its unused
  body is deleted) are swept at open, at most every 6 hours over all processes and hosts, once they are an hour old.
  The sweep holds 8 bytes per live body.
- `dests` keeps every destination key ever queued.
- A v3 queue directory is not read. To switch, put the new install on the listening address and leave the old one
  running outbound-only until its queue is empty.

## Mail store and notifier (`src/store`)

A PostgreSQL `MailStoreDriver` and a LISTEN/NOTIFY `Notifier` for `haraka-suite/store`, for clusters where several nodes
share one store. The server's `store` service selects it with `store.ini [main] driver = postgres` and
`notifier = postgres`.

### What it does

- Implements `haraka-suite/store`'s engine semantics in SQL over `pg`: per-mailbox `SELECT … FOR UPDATE` (ascending ids for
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

### Public API

- `createPostgresDriver(options)` → `PostgresDriver`; options `connectionString`, `pool`, `schema`, `pageSize`,
  `retries`, `now`, `newId`.
- `createPostgresNotifier(options)` → `Notifier`; options `connectionString`, `client`, `channel` (default
  `haraka_store`), `reconnectMs`.
- `postgresGroupwareDriver(pool, options)`, `PostgresGroupwareTables`.
- `migrateSchema`, `MIGRATIONS`, `SCHEMA_VERSION`, `quoteIdent`.

### Configuration

None read by the package. The server's `store` service passes `store.ini [postgres]`: `url`, `schema`
(`haraka_store`), `pool_max` (10) and the notifier's `channel` (`haraka_store`); every node migrates at start.

### Standards

The mail semantics are `haraka-suite/store`'s.

### Depends on / used by

- Depends on: `haraka/core`, `haraka-suite/store`, `haraka-suite/groupware`; `pg` (MIT).
- Used by: `haraka` (the `store` service); the conformance kit tests it.

### Tests

Docker must be running: the tests start short-lived `postgres:17` containers.

```sh
node --test 'packages/storage/postgres/test/store/**/*.test.ts'
CRASH_ITERATIONS=300 node --test packages/storage/postgres/test/store/crash.test.ts
CONCURRENCY_OPS=200 node --test packages/storage/postgres/test/store/concurrency.test.ts
MODEL_RUNS=200 node --test packages/storage/postgres/test/store/contract.test.ts
```

`reference.test.ts` is a differential test against the in-memory driver.

### Limits and gaps

- Text and header search run in JavaScript (no Postgres collation matches its case folding).
- Text columns cannot hold NUL (`STORE_CANNOT`); a lone surrogate becomes U+FFFD.
- An aborted signal stops between statements; a running statement is not cancelled.
- Writes to one account are serialised on the account row.
- Sharing: the account's sharing rows (`gw_sharing`), a sharee's per-user state (`open(…, { perUser })`) and the
  share index (`share_index`) live in the same schema.

## Search index (`src/search`)

A `SearchIndex` driver for `haraka-suite/store` that lives in PostgreSQL: pg_trgm substring candidates plus ranked JMAP
search through `tsvector` or pg_textsearch BM25. It is the cluster default; the server's `store` service
selects it with `store.ini [main] search = postgres`.

### What it does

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

### Public API

- `createPostgresSearchIndex({ connectionString | pool, schema?, ranking? })` → `Promise<PostgresSearchIndex>`
  (migrates before it resolves).
- `MIGRATIONS`, `SCHEMA_VERSION`, `Ranking` (`tsvector` | `bm25`), `BM25_IMAGE` (the image `docker/Dockerfile`
  builds: postgres:17 with pg_textsearch).

### Configuration

None read by the package. The server's `store` service passes `store.ini [search]`: `url` (default `[postgres]
url`), `schema` (`haraka_search`) and `ranking` (`tsvector`; `bm25`).

### Standards

Serves RFC 9051 §6.4.4 SEARCH text keys and RFC 8621 §4.4 `Email/query` text filters through `haraka-suite/store`.

### Depends on / used by

- Depends on: `haraka/core`, `haraka-suite/store`; `pg` (MIT). pg_textsearch (PostgreSQL licence) runs inside the
  database server and is optional.
- Used by: `haraka` (the `store` service).

### Tests

Docker must be running: the tests start their own Postgres containers; the BM25 tests build `BM25_IMAGE` when it is
missing.

```sh
node --test 'packages/storage/postgres/test/search/**/*.test.ts'
node packages/storage/postgres/bench/run.ts --messages 100000 --body 1000-4000 --repeat 20
```

`kit.test.ts` runs the search conformance kit under both rankings.

### Limits and gaps

- One shared table set for every account (no partitioning by account).
- Postgres errors propagate unmapped; the indexer retries from the watermark.
- Measured only at 100k messages and under heavy machine load; 1M was skipped.

## Shaping backend

`createPostgresShapingBackend(options)` → `PostgresShapingBackend`, a `ClusterShapingBackend` of
`haraka/shaping-cluster` for `outbound.ini [shaping] backend = postgres`: options `url`, `pool` (`pg.Pool` settings),
`schema` (`haraka_shaping`), and the cluster options (`pollMs`, `now`, `log`). The Postgres role needs `CREATE` on the
database for the first start (it creates the schema and tables).

- Tables `hits` (one row per match), `counting` (one row per counted key), `overrides` and `warmup` (a source's sends
  per hour and per day) in `schema`, created at the first start (also after a failed one; a newer version adds its
  tables to an existing schema). A report takes a row lock on its key's `counting` row, so counting is exact. Firing
  takes a row lock on the override, a warm-up grant on the source's two count rows.
- No `LISTEN`/`NOTIFY`, which serialises notifying commits and is missing from YugabyteDB.

`shapingStoreConformance` (`conformance/outbound/shaping-kit.ts`) runs against it, and adds a refused report, a refused
warm-up count and tables made after a failed start.

## Suppression list

`postgresSuppressionDb(url, schema)`: the `Db` of `haraka/suppression`'s `SuppressionStore` for `suppression.ini
store = postgres` (or `auto` with `queue.ini store = postgres`), in its own schema (`haraka_suppression`); a schema name
that needs quoting is refused.

## Directory

`@haraka/postgres/directory`: `openPostgresDb({ connectionString, schema, max })`, the `SqlDb` behind `haraka-suite/auth`'s
`SqlDirectory` for `auth.ini [directory] backend = postgres` (schema `haraka_directory`), and the Postgres store of
`lists.ini` and `bulk-inject.ini` (`[store] backend = postgres`). `mapPgError` maps SQLSTATEs to `DirectoryError`s:
unique and foreign-key violations to `DIRECTORY_CONFLICT` and `DIRECTORY_INVALID`, connection and serialization failures
to a temporary `DIRECTORY_UNAVAILABLE`.

## Tests

```sh
node --test 'packages/storage/postgres/test/**/*.test.ts'     # postgres:17 in Docker
```
