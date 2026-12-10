# @haraka/store-sqlite

The default `MailStoreDriver` for `@haraka/store`, on `node:sqlite`: one SQLite file per account, with group commit and
optional store processes. The server's `store` service uses it when `store.ini [main] driver = sqlite`; with
`[processes] count > 0` the driver runs in forked store processes and the server process talks to them over a unix
socket.

## What it does

- One file per account at `<dir>/<2 hex of sha256>/<hex of the name>.sqlite`, created under a temporary name and
  renamed; WAL mode.
- Implements the store engine's tables (`SqliteTables`), so mail semantics are `@haraka/store`'s `StoreEngine`.
- Group commit (`GroupCommit`): one writer per file, write calls run in savepoints of one transaction and resolve after
  COMMIT; a group stays open up to the window while requests keep arriving. Idle read-only calls bypass `GroupCommit`
  and run directly on WAL without opening a write transaction; reads arriving while a write group is open or awaiting
  fsync wait for that commit to become durable.
- Durability: default `synchronous=FULL`. With `fullfsync`, commits run `synchronous=NORMAL` and each WAL is fsynced
  off the event loop (F_FULLFSYNC on macOS) in rounds shared by every account file (`CommitRounds`); `syncFile` puts
  a blob-pack segment fsync into the same round.
- Versioned migrations (`MIGRATIONS`, schema v1 → v4) with a frozen v1 fixture; v3 adds the groupware tables, v4
  sharing: a sharee's own \Seen, subscriptions and `/private` metadata (`open(account, signal, { perUser })`) and the
  account's sharing rows (`gw_sharing`).
- The share index (`createSqliteShareIndex`): `sharing.sqlite` beside the account files, opened by every process.
- Calendars and contacts (`SqliteGroupwareTables`) in the same account file, committed in the same groups as mail.
- Store processes: `startStoreProcesses` forks N processes, shards accounts by hash, restarts a dead one on the same
  socket; `createStoreClient` is the protocol-process driver (length-prefixed binary-framed RPC, multiplexed,
  pull-based paging, reconnect, `STORE_UNAVAILABLE` for calls in flight); a per-user open travels as its own account
  key. With `pack` configured, each store process `i` also owns an exclusive `@haraka/blob-pack` shard at
  `<pack.dir>/shard-<i>/`, `client.blobs` exposes a sharded `BlobStore` routed by account, and `AccountDriver.appendRaw`
  writes the blob, builds `MessageIndex`, and appends in one binary RPC and group-commit round. No worker_threads.
- `verify` runs SQLite `integrity_check` and `foreign_key_check`.
- Each request to a store process publishes `haraka:store:rpc` (the method, `ok`, `error` or `unavailable`, and its
  time) for the metrics (docs/METRICS.md).

## Public API

- `createSqliteDriver(options)` → `SqliteDriver` (`stats()`, `syncFile(file)`, `groupware`); options `dir`,
  `pageSize`, `groupCommitMs`, `fullfsync`, `owns`.
- `startStoreProcesses(options)` → `StoreProcesses` (`sockets`, `children()`, `client()`, `ready()`, `close()`);
  options `dir`, `socketDir`, `count`, `groupCommitMs`, `pageSize`, `fullfsync`, `fsync`, `pack`, `maxMessageSize`,
  `restart`. An RPC frame may carry 128 MiB, or `maxMessageSize` plus 1 MiB when that is larger (one `appendRaw`
  frame holds a whole message).
- `createStoreClient`, `serveDriver`, `shardOf`, `runStoreProcess`, `parseStoreProcessArgs`; `storeSockets(socketDir,
  count)`, the shard sockets a client in another process (a worker of the server's supervisor) connects to.
- `SqliteTables`, `SqliteGroupwareTables`, `GroupCommit`, `CommitRounds`, `SQLITE_CAPABILITIES`, `accountHash`,
  `accountFile`, `migrateDb`, `MIGRATIONS`, `SCHEMA_VERSION`, and the RPC codec (`encode`, `decode`, `toWire`,
  `fromWire`, `LineReader`).

- `fsync: false` (store.ini `[main] fsync = false`): account files run `synchronous = OFF`, `fullfsync` is ignored, `syncFile` returns at once; a power loss can lose recent commits, a process crash cannot.

## Configuration

Through `store.ini` (read by the server's `store` service):

| Key | Default | Meaning |
| --- | --- | --- |
| `[main] driver` | `sqlite` | selects this driver |
| `[sqlite] dir` | `store/accounts` | account files, relative to the install root |
| `[sqlite] fullfsync` | `false` | durable past the drive cache (see above) |
| `[processes] count` | `2` | store processes; `0` runs the driver in the server process |
| `[processes] socket_dir` | `store/sockets` | unix sockets of the store processes |

## Standards

The mail semantics are `@haraka/store`'s; this package adds none of its own.

## Depends on / used by

- Depends on: `@haraka/blob-pack`, `@haraka/core`, `@haraka/store`, `@haraka/message-index`, `@haraka/groupware`.
- Used by: `haraka` (the `store` service).

## Tests

```sh
node --test 'packages/storage/store-sqlite/test/**/*.test.ts'
CRASH_ITERATIONS=300 node --test packages/storage/store-sqlite/test/crash.test.ts   # npm run conformance:store-crash
PROPERTY_RUNS=200 node --test packages/storage/store-sqlite/test/model.test.ts
npm run bench:store
```

The store conformance kit (`conformance/store/`) runs in-process and behind two store processes; the crash test
kill -9s both the host and a store process under load.

## Limits and gaps

- Every opened account file stays open (no LRU); `verify` reads the whole change log.
- Power loss is not tested; Linux throughput is not measured.
