# @haraka/queue-postgres

A `QueueStore` for `@haraka/queue` on PostgreSQL or YugabyteDB: the queue entries in tables, the message bodies in a
blob store. Nothing per item stays in worker memory. Several Haraka hosts can share one queue, so a dead node's mail
keeps moving. The server uses it when `queue.ini [main] store = postgres`; the file queue stays the default.

## What it does

- The database holds only the queue entries: envelope, per-recipient state and last reply, destination, next attempt
  time, lease. The bodies go to `@haraka/blob-fs` in `<dir>/bodies`, or to any `BlobStore` passed as `blobs`
  (`@haraka/blob-s3` for a shared queue, below).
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

## Hints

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

A plugin gets the store from the service registry (`queueStoreRef` from `@haraka/queue`). Under a
supervisor (`smtp.ini nodes > 0`) each worker has its own store: `hintQueue(store, target)` (`@haraka/queue`) sends the hint to the
supervisor, which passes it to every worker (the IPC message is `QUEUE_HINT`); in a single process it calls
`store.hint` directly. One worker (say `server.worker === 1`) should run the feed, so the install reads it once.

A change feed is the fast path for a busy cluster: a plugin that reads a logical replication slot (pgoutput, a
publication on `items`) and calls `hintQueue` with the `dest_id` of every insert or update whose `state` is 0 (ready).
That covers enqueues, promotions, retries and lease expiries; a `release` also updates its item for this reason. No
change-feed code ships with Haraka.

## Schema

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

## YugabyteDB

The same SQL runs on YugabyteDB with Read Committed on (`yb_enable_read_committed_isolation=true`): no extensions,
no `NOTIFY`, no advisory locks, and every index a query walks in order names `ASC`/`DESC` on its first column, so
YugabyteDB shards it by range. The manual workflow `.github/workflows/queue-yugabyte.yml` runs the conformance and
crash kits against the `yugabytedb/yugabyte` image.

## Clusters and failover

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

## Public API

- `createPostgresQueueStore(options)` → `PostgresQueueStore` (a `QueueStore`, with `opened` and `hint`); options
  `url`, `pool` (`pg.Pool` settings such as `max`), `schema`, `dir`, `blobs`, `shared`, `sharedBodies`, `clock`, `log`,
  `fsync` (default true), `onAttemptEnd`.
- `destKey(destination)`, `migrateQueueSchema(client, schema)`, `MIGRATIONS`, `SCHEMA_VERSION`.
- `hintQueue` and `QUEUE_HINT` are `@haraka/queue`'s.

## Configuration

`haraka` fills the options from `queue.ini`:

| Key                                                                                                   | Default          | Meaning                                                             |
| ----------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------- |
| `[main] store`                                                                                        | `fs`             | `postgres` selects this store                                       |
| `[main] fsync`                                                                                        | `true`           | `false`: `synchronous_commit = off` and no body fsync               |
| `[postgres] url`                                                                                      | (required)       | `postgres://user:pass@host:port/db`                                 |
| `[postgres] schema`                                                                                   | `haraka_queue`   | the schema of the tables                                            |
| `[postgres] pool`                                                                                     | `10`             | connections per process                                             |
| `[postgres] shared`                                                                                   | `false`          | several hosts lease from this queue (below)                         |
| `[bodies] store`                                                                                      | `fs`             | `fs`: `@haraka/blob-fs` in `dir`; `s3`: `@haraka/blob-s3`           |
| `[bodies] dir`                                                                                        | `queue-postgres` | the directory of `bodies/`, relative to the install root            |
| `[bodies] shared`                                                                                     | `false`          | `dir` is a filesystem every host mounts (NFS, EFS)                  |
| `[bodies] endpoint`, `bucket`, `region`, `prefix`, `access_key_id`, `secret_access_key`, `path_style` |                  | the S3 bucket (`path_style = true` for most servers other than AWS) |

The role needs `CREATE` on the database for the first open (it creates the schema), then only DML on the schema.

### Connections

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

## Standards

None of its own; the delivery semantics are `@haraka/queue`'s.

## Depends on / used by

- Depends on: `@haraka/core` (the `BlobStore` type), `@haraka/queue`, `@haraka/blob-fs`, `pg`.
- Used by: `haraka` (`queue.ini [main] store = postgres`, with `@haraka/blob-s3` for `[bodies] store = s3`).

## Tests

```sh
node --test 'packages/storage/queue-postgres/test/**/*.test.ts'        # postgres:17 in Docker
HARAKA_QUEUE_PG_URL=postgres://yugabyte@127.0.0.1:5433/yugabyte node --test packages/storage/queue-postgres/test/conformance.test.ts
QUEUE_CRASH_ITERATIONS=300 node --test packages/storage/queue-postgres/test/crash.test.ts
node bench/queue/million.ts --store postgres     # 1M deferred items: RSS and call latencies
```

The queue conformance kit (`conformance/server/queue/`) runs against it in process, with a peer store, and across
three host processes; `shared.test.ts` has two host processes share a queue with its bodies in S3 (adobe/s3mock); the
crash test kill -9s a host under load and then checks the ledger, the body references and
the blobs.

## Limits and gaps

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
