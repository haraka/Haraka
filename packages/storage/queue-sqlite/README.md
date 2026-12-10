# @haraka/queue-sqlite

A `QueueStore` for `@haraka/queue` on `node:sqlite`: the queue entries in one WAL file, the message bodies in a blob
store. Nothing per item stays in worker memory, so a queue of a million deferred messages costs disk, not RAM. The
server uses it when `queue.ini [main] store = sqlite`; the file queue stays the default.

## What it does

- `<dir>/queue.sqlite` holds the entries: envelope, per-recipient state and last reply, destination, next attempt
  time, lease. The bodies go to `@haraka/blob-fs` in `<dir>/bodies` (or any `BlobStore` passed as `blobs`).
- Every process of the server (`smtp.ini nodes > 0`) opens the same file. A lease is one `UPDATE … RETURNING` in a
  write transaction, which SQLite serialises across processes: every worker leases from every destination, with no
  partitioning and no file watch.
- A process waits for the file's write lock on a timer (1 to 16 ms, up to 30 s), never in SQLite's busy handler,
  which blocks the event loop (on macOS a second per try). The writes the process queues meanwhile (enqueues, leases,
  outcomes) run as one transaction once it has the lock, each in a savepoint, so one that fails undoes only itself.
- Leases carry a token, an expiry and their holder (`pid@process start`). An expired lease ends as one `deferred` for
  the lost attempt; at open, the leases of a process that is gone (a crashed worker, an earlier run of a container's
  pid 1) are taken back at once instead of after their expiry. `lease` looks for expired leases when one of the
  process's own is due and otherwise at most once a second, so another process's expired lease may wait up to a
  second for it (the timers and `ready()` take it back when due).
- `onReady` fires for enqueues, releases, retries, resumes, and items that become due. No polling: each process arms
  one timer on the next due time in the file (next attempt, lease expiry, suspension end). Changes another process
  makes are seen at its next wake or at the next `ready()`, which the schedulers call on their poll. A destination
  that gets ready items after none (new mail, a retry come due) is also passed to `notify`, which the server sends to
  every worker (`hintQueue`); `hint(destId)` fires `onReady` for it.
- Durability: `synchronous = NORMAL`, and the WAL is fsynced off the event loop before `enqueue`, `complete`, `defer`
  and the other outcome calls resolve; concurrent callers share one fsync (group commit). A body is durable in the
  blob store before its row commits.
- `suspend` (a domain, a campaign or a pool), `rebind`, `bounceMatching`, `retryNow`, `list`, `get`, `remove`,
  `quarantine`, `stats` and `summary` for the admin API. `ready()`, `stats()` and `summary()` read per-destination
  counters that triggers keep, so they cost the number of destinations, not of items; a summary's failure categories
  and a `category` filter read the recipients of the matching waiting items.

## Schema

- `items`: `id`, `dest_id`, `state` (0 ready, 1 waiting, 2 leased, 3 quarantined), `next_at`, `priority`,
  `queued_at`, `attempts`, the lease columns, `tenant`, `size`, `body` (blob id) and `data`, the rest of the
  `QueueItem` as JSON. Partial indexes serve the lease order (priority, then age, ready items only), the due times
  of waiting items, and lease expiry; `list` pages by age overall, per destination (a domain filter matches its
  `dests` rows) and per tenant.
- `dests`: one row per destination with items: its `key`, `class`, `domain`, the whole `Destination` as JSON in
  `data`, and per-state counters with the earliest waiting `next_at`. A new destination field (a recipient lane, an
  egress pool) is part of the key without a code change (`destKey`), and becomes a column when something selects on
  it; the items are not rewritten.
- A waiting item becomes ready (state 1 → 0) when its time comes; the lease index then holds only ready items, so a
  lease reads `limit` rows whatever the backlog.
- `bodies`: how many items share a body blob (the items one enqueue splits per destination, or all the items of an
  `enqueueMany`). The blob is deleted after the last of them is gone and that deletion is durable. Each blob starts
  with 16 random bytes, so no two enqueues share one (blob ids are content hashes); `body()` skips them.
- `items.body_at` (schema 3): where the item's body starts in its blob. `enqueueMany` writes the bodies of a batch one
  after another into one blob and commits all its items in one transaction with one WAL fsync; a deferred item keeps
  the whole blob on disk until the last item of its batch is gone.
- `dests.campaign` and `dests.pool` (schema 2): the campaign and pool filters match `dests` rows, as the domain
  filter does. `rebind` and `bounceMatching` move items to another `dests` row.
- `suspended`: per class and domain; `suspended_groups`: per campaign or pool (`suspendKey`). Both are read by every
  process.
- Schema versions are `PRAGMA user_version`; a newer file is refused (`QUEUE_CORRUPT`).

## Public API

- `createSqliteQueueStore(options)` → `SqliteQueueStore` (a `QueueStore`, with `opened`); options `dir`, `blobs`,
  `clock`, `log`, `fsync` (default true), `onAttemptEnd`, `notify`. `hint(destId)` wakes this process's scheduler
  for a destination another process's `notify` named.
- `destKey(destination)`, `openQueueDb(file, fsync)`, `MIGRATIONS`, `SCHEMA_VERSION`.

## Configuration

`haraka` fills the options from `queue.ini`:

| Key            | Default | Meaning                                                                             |
| -------------- | ------- | ----------------------------------------------------------------------------------- |
| `[main] store` | `fs`    | `sqlite` selects this store                                                         |
| `[main] dir`   | `queue` | the directory of `queue.sqlite` and `bodies/`, relative to the install root         |
| `[main] fsync` | `true`  | `false`: `synchronous = OFF` and no body fsync; a power loss can lose accepted mail |

A v3 queue directory is not read. To switch, put the new install on the listening address and leave the old one
running outbound-only until its queue is empty.

## Standards

None of its own; the delivery semantics are `@haraka/queue`'s.

## Depends on / used by

- Depends on: `@haraka/core` (the `BlobStore` type), `@haraka/queue`, `@haraka/blob-fs`.
- Used by: `haraka` (`queue.ini [main] store = sqlite`).

## Tests

```sh
node --test 'packages/storage/queue-sqlite/test/**/*.test.ts'
QUEUE_CRASH_ITERATIONS=300 node --test packages/storage/queue-sqlite/test/crash.test.ts
node bench/queue/million.ts            # 1M deferred items: RSS and call latencies
```

The queue conformance kit (`conformance/server/queue/`) runs against it in process, with a peer store, and across
three host processes; the crash test kill -9s a host under load and then checks the ledger, `integrity_check`, the
trigger-kept counters and the body references.

## Limits and gaps

- The SQLite calls are synchronous: each blocks the event loop for its duration (microseconds for a lease or an
  outcome; `retryNow` or `list` with a filter over a million items take longer). A PASSIVE WAL checkpoint runs after
  a WAL fsync once 200 commits piled up, on the loop of that process (SQLite's automatic checkpoint is off: it ran
  inside whichever commit crossed its threshold, often a lease).
- The WAL file stays near 16 MB with any number of processes: past that size, the checkpoint after a sync is followed
  by a TRUNCATE checkpoint, which empties the file once it gets the write lock with no reader on an older snapshot. A
  PASSIVE checkpoint alone never starts the WAL over while other processes keep committing, and a WAL of tens of GB
  makes every read and every open after a crash slow.
- Memory: the SQLite page cache (8 MB) is the only part that grows with the queue. `node bench/queue/million.ts`
  (1M deferred items, 1000 destinations, M-series Mac under load): 32 MB RSS beyond the loaded modules, `lease` p99
  1.2 ms, `ready` p99 1.3 ms, `complete` p99 10 ms (WAL fsync), list of a domain 1 ms, 871 MB on disk.
- A promotion or expiry pass changes at most 5000 rows per transaction and continues on the next tick.
- Orphaned bodies (a crash between the blob commit and the row commit) are swept at open, at most every 6 hours over
  all processes, once they are an hour old. A start whose first write fails (a full disk, a write lock held past the
  wait) skips the sweep and logs why.
- Postgres/YugabyteDB, for a queue shared between hosts, is a separate store (`@haraka/queue-postgres`, not built).
