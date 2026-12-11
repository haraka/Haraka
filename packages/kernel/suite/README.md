# haraka-suite

Haraka with the mailbox suite: `haraka` (the MTA) plus the store, local delivery, Sieve, the account directory, IMAP,
POP3, JMAP, CalDAV/CardDAV, ManageSieve, the webmail, the admin UI, onboarding (DNS, ACME, DKIM keys), MCP and
OpenTelemetry. It is the equivalent of a git checkout and is released in lockstep with `haraka` (docs/plans/publishing.md).
It extends `haraka` through its extension seam; `haraka` imports nothing from here.

## What it does

- `suite` (`HarakaExtension`): the services `store`, `deliver`, `lists`, `bulk-events` and `bulk-inject` and the `@haraka/dav` factory (with the recurrence
  expander), the hook-table entries of IMAP, the store, local delivery and iMIP (`SuiteHooks`), the built-in plugins
  `junk_classify`, `imip` and `rspamd_learn`, the CLI commands below, and the shared store processes a supervisor
  (`smtp.ini nodes` > 0) starts before its workers. Each service and plugin loads its packages when the config names it.
- The `store` service (`store.ini`): mail store, blob store, search index, change notifier, groupware store and the
  sharing service (`sharingServiceRef`, also `haraka`'s `sendRightsRef`) with `store.ini [sharing]`, its share index in
  `sharing.sqlite` on SQLite; Postgres + S3 for a cluster. It publishes `storeDriversExtensionPoint` for plugins
  (`extends: ['haraka']`) adding store drivers. With `nodes` > 0 the supervisor runs the SQLite store processes and the
  hub of the `in-process` notifier once; the workers connect to them (`startSharedStore`). `driver = memory` and
  `[processes] count = 0` are refused with `nodes` > 0.
- The `deliver` service (`deliver.ini`): the local delivery step (`@haraka/deliver`) with Sieve, IMAP Sieve, shared
  folders, ARC sealing of forwards (`arc.ini [seal]`), optional LMTP-in; it provides `haraka/queue`'s
  `recipientCheckRef` and `directDeliverRef` to the SMTP session.
- `createServer(options)`: `haraka`'s with the suite, plus the library-mode `store` option (injected drivers).
- `rspamd_learn`: a move into `\Junk` learns spam, out of it (not to `\Trash`) ham (`haraka/rspamd` `learn`).
- The `bulk-events` service (`bulk-events.ini`, `haraka/bulk-events`): delivery event export to a webhook, S3 or an
  NDJSON file. Each process records its events in `<[main] dir>/<worker>` and ships them, the first process also
  the logs of worker indexes no longer running; without a sink it records nothing.
- The `bulk-inject` service (`bulk-inject.ini`, `haraka/bulk-inject`): `POST /api/v1/inject` with tenant-scoped
  tokens. Each recipient's copy is rendered, signed with the From domain's DKIM key and queued; the suppression list and
  the directory are used when the install has them.
- Retention (`retention.ini [main] enabled`, `@haraka/retention`): the `store` service passes the legal hold to the
  mail and groupware stores, mounts `/api/v1/retention` and, in the first process, schedules the retention job.

## Public API

- `createServer`, `SuiteServerOptions`, `suite`, `SuiteHooks`, `suiteHookTable`, `rspamdLearn`.
- `haraka-suite/cli`: `run()`, the CLI with the suite.
- Bin `haraka-suite`, this CLI: `haraka`'s CLI with the suite (and `haraka`'s `haraka` bin runs it when haraka-suite is installed):

```
haraka mcp [-c <dir>]           MCP operator tools over stdio (HARAKA_TOKEN, or HARAKA_USER/HARAKA_PASSWORD)
haraka auth -c <dir> <command>  users, domains, aliases, passwords (a bad command opens nothing)
haraka blob verify|repair|rebuild <dir>
haraka store verify [--repair] [account...] [-c <dir>]   also reports accounts without a principal
haraka store orphans [--delete [--yes]] [-c <dir>]   those accounts; --delete asks, then deletes (holds kept)
haraka store retention [--dry-run] [-c <dir>]   run the retention policies now
haraka store export <login> [-c <dir>]          export a principal's mailbox to the archive store
haraka quickstart <domain>      write a working suite install (@haraka/bundle)
```

and every command of `haraka`, with the same `-c`, `HARAKA` and exit codes; its usage texts name the command that ran
(`haraka-suite …`). `npm i -g haraka-suite` installs the full
server as the `haraka-suite` command; `haraka` is its dependency, pinned at the same version, and npm links no bin of a
dependency in a global install. Installed globally next to it, `haraka` runs this CLI too: its bin finds a
haraka-suite in the same `node_modules`. In a project, `npx haraka` and `npx haraka-suite` both run it;
`npx haraka-suite quickstart <domain>` works without an install. haraka-suite declares no `haraka` bin: npm refuses to
link a bin that another global package owns (EEXIST), so `npm i -g haraka-suite` would fail next to an installed
`haraka`. `test/npm-install.test.ts` installs the packed tarballs in each of these ways.

## Configuration

| File | Keys (defaults) |
| --- | --- |
| `store.ini [main]` | see `haraka-suite/store`. `driver`: `sqlite`, `postgres`, `memory`; `blob`: `fs`, `pack`, `s3`, `memory`; `search`: `fts5`, `fts5-inline`, `postgres`, `none`; `notifier`: `in-process`, `postgres`; any other name: a driver a plugin registered through `storeDriversExtensionPoint`, given its own `[<name>]` section |
| `store.ini` driver sections | `[sqlite] dir` (`store/accounts`), `fullfsync`; `[fs] dir` (`store/blobs`); `[pack]`; `[search] dir` (`store/search`), `url` (default `[postgres] url`), `schema` (`haraka_search`), `ranking` (`tsvector`; `bm25`); `[postgres] url`, `schema` (`haraka_store`), `pool_max` (10), `channel` (`haraka_store`); `[s3] endpoint`, `bucket`, `region` (`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix`, `force_path_style` (false), `spool_dir` |
| `deliver.ini` | `[main] concurrency` (32), `direct_local` (false), `max_in_memory` (1MB: messages up to it are held in memory and stored in one RPC; larger ones are streamed from the queue file or spool, and Sieve reads them through that stream), `max_expansion` (10000), `[srs] secret`, `[vacation] unverified` (`inherit`\|`drop`\|`send`), optional `[listener:lmtp]` |
| `arc.ini [seal]` | `enabled` (true), `domain` (unset: nothing is sealed), `authserv_id` (`config/me`), `timeout` (`20s`): the deliver service seals every alias, list and Sieve redirect copy with ARC as `domain`, signed with its first DKIM key (`@haraka/mailauth` `createArcSealer`; the `[main]`/`[skip]` keys are the `arc` check's) |
| `dav.ini` | groupware limits and default collection names (see `@haraka/dav`) |
| `bulk-events.ini` | delivery event export (see `haraka/bulk-events`); off unless `bulk-events` is in config/services and a sink is set |
| `bulk-inject.ini` | HTTP injection: limits, `[store]`, `[token:<name>]` sections (see `haraka/bulk-inject`); off unless `bulk-inject` is in config/services |
| `retention.ini` | retention policies, legal holds, archiving, exports, tombstone trimming (see `@haraka/retention`); off by default |

## Depends on / used by

- Depends on: `haraka` and every suite package (`auth`, `bulk-events`, `bulk-inject`, `store`, `store-sqlite`, `blob-pack`,
  `blob-s3`, `search-fts5`, `notify`, `groupware`, `retention`, `deliver`, `sieve`, `imap`, `pop3`,
  `jmap`, `dav`, `managesieve`, `webmail`, `admin-ui`, `autoconfig`, `onboard`, `mcp`, `otel`, `bundle`);
  `@haraka/postgres` when installed (an optional peer, loaded only when `store.ini` selects Postgres).
- Used by: installs of the full server, the tests of the suite packages.

## Tests

```sh
timeout 120 npm run test:file -- packages/kernel/suite/test/*.test.ts
npm run dev:suite                  # run examples/suite
```

## Store: AccountStore and the driver interfaces (`src/store`)

The mail store layer: `AccountStore`/`StoreService` and the four driver interfaces (mail store, blob store, search
index, notifier), the shared store engine, the groupware store service, and in-memory drivers. The server's built-in
`store` service (in `haraka`) creates it in the server process; IMAP, POP3, JMAP, ManageSieve, the deliver step and
DAV reach it through `storeServiceRef` and `groupwareServiceRef`.

### What it does

- `createStoreService` builds `StoreService` (`open`, `ensureAccount`, `deleteAccount`, `verify`, `gc`, `close`) and
  per-account `AccountStore`s over a `MailStoreDriver`, a `BlobStore`, a `Notifier` and a message indexer.
- Builds the message index while APPEND/LMTP bytes stream through `blobWriter()` to the blob store.
- Mailboxes (create, rename, delete, subscriptions, special-use, JMAP role and sort order), flags and keywords, COPY,
  MOVE, EXPUNGE, REPLACE, ACL and METADATA storage, QRESYNC SELECT, `changesSince` over the change log.
- Pages STORE (one MODSEQ per page); publishes a beacon after every commit; fires the store observe hooks
  (`message_appended`, `flags_changed`, `message_moved`, `message_expunged`, `mailbox_changed`) through `onEvent`.
- Resolves IMAP sections to blob ranges and decodes BINARY (base64, quoted-printable).
- SEARCH: driver-side keys, then `SearchIndex` candidates verified against stored text plus a scan above the index
  watermark, so index lag never causes a miss; without an index, text keys scan every message. A background
  `SearchIndexer` feeds the index from the change log after each commit.
- SORT and THREAD (ORDEREDSUBJECT, REFERENCES).
- IMAP4rev1 `\Recent`: `claimRecent` raises a mailbox's mark for every process and node that opens the account
  (driver contract 11; not durable in the engine, a column in store-postgres).
- Thread IDs: hash of account and conversation root, set at store time, with `ThreadAssigner` joining
  replies to a recently stored parent.
- `StoreEngine`: the 08 §6.1 semantics (UID/MODSEQ rules, tombstones, quota counters) once, over synchronous tables;
  in-memory and SQLite drivers implement the tables.
- `verify` (driver and referenced blobs) and `gc` (mark, then `BlobStore.sweep` with a grace period).
- Legal hold (`hold`, a `LegalHold`): before EXPUNGE, REPLACE or a mailbox delete removes messages of a held account,
  and before a groupware object or collection delete, the service hands the messages (with their bytes) or objects to
  the hold; a failed copy fails the removal. A held account cannot be deleted. Without `hold` nothing is asked.
- `purgeOlder` (retention): expunges a mailbox's messages saved before a time (SAVEDATE, else INTERNALDATE), a page
  per commit, with a dry run and a hook per page for archiving.
- Driver-neutral `backupAccount`/`restoreAccount` (`AccountDump`; restored mailboxes get new UIDVALIDITYs).
- Sharing: `createSharingService` checks every call of a `MailView`/`GroupwareView` against the owner's ACLs (the
  owner's own account too), applies account templates, writes ShareEvents and the share index, and keeps a sharee's
  \Seen, subscriptions, `/private` metadata and calendar properties its own (docs/reference/sharing.md).
  `deletePrincipal(principal, account)` deletes a principal's account (mail, search index, Sieve scripts, groupware,
  the shares it granted) and its entries in other accounts' ACLs; a legal hold refuses first; `gc` frees the blobs.
  A null principal deletes an orphan, an account whose principal the directory no longer has.
- Groupware: `GroupwareEngine` and `createGroupwareService` (collections, byte-exact objects, ETags, Schedule-Tag,
  the UID rule, limits, quota, sync tokens, tombstones, index-only queries) over a `GroupwareDriver`.

### Public API

- Refs: `storeServiceRef` (`store.service`, a `StoreService`); `storeDriversExtensionPoint` (`store.drivers`:
  `mailStore`, `blobStore`, `searchIndex`, `notifier` registration by name).
- `createStoreService(options)`: `driver`, `blobs`, `notifier`, `indexer`, `onEvent`, `search`,
  `indexInBackground`, `onSearchError`, `pageSize`, `maxMessageSize`, `defaultMailboxes`, `gcGraceMs`, `hold`.
- In-memory drivers: `createMemoryDriver`, `createMemoryBlobStore`, `createInProcessNotifier`, the memory search
  index, `MemoryTables`, `createMemoryGroupwareDriver`, `MemoryGroupwareTables`.
- Engine: `StoreEngine`, `engineDriver`, `GroupwareEngine`, `engineGroupwareDriver`, `createGroupwareService`.
- Search: `createSearchIndexer`, `searchWithIndex`, `foldText` and the planner helpers.
- Helpers: `UidSet` codecs, flag normal form, mailbox names, the `SearchQuery` evaluator, `orderedSubject`,
  `references`, `threadIdFor`, `ThreadAssigner`, `sectionRange`, `resyncBeacon`/`isResyncBeacon`, `beaconMatches`,
  `backupAccount`, `restoreAccount`, `DEFAULT_MAILBOXES`, `OWNER_RIGHTS`, `purgeOlder`, `PURGE_FIELDS`.
- Legal hold: `LegalHold`, `HeldMessage`, `HeldObject` (`createStoreService` and `createGroupwareService` option
  `hold`).
- Errors: `StoreError` with codes mapped to RFC 5530 response codes (from `haraka/core/blob`).
- Types: `AccountStore`, `StoreService`, `MailStoreDriver`, `AccountDriver`, `BlobStore`, `SearchIndex`,
  `Notifier`, `MailboxSet`, `ChangeBeacon`, `Change`, `ChangesResult`, `StoreHooks`.
- `storeConfigShape`, `StoreConfig`.
- Sharing (docs/reference/sharing.md §3): `sharingServiceRef` (`store.sharing`), `SharingService`, `MailView`,
  `GroupwareView`, `Actor`, `AccountShare`, `ShareEvent`, `PrincipalResolver`, `AccountSharingDriver`,
  `ShareIndexDriver`. `createSharingService({ store, groupware, driver, principals, notifier, config })` implements
  it; `groupwareSharingDriver({ groupware, index, defaults })` keeps the sharing rows in any groupware driver;
  `createMemoryShareIndex`. Per-user state: `StoreService.open(account, signal, { perUser, seen })`. The enforcement
  matrix: `ENFORCEMENT_MATRIX`, `expandMatrix`, `matrixMarkdown`. `GroupwareView.freeBusy` reads the index inside an
  object's index window and expands its recurrence outside it (`expander`, D2's by default), at most
  `FREEBUSY_MAX_INSTANCES` instances per event; past that the event is busy for the whole range.
- Submission: `checkSubmission(sharing, actor, emails, { mailFrom, from, sender })` (SMTP submission and
  JMAP EmailSubmission), `submissionRight`, `ownsAddress`, `primaryAddress`.

### Configuration

`store.ini` (`storeConfigShape`; the server adds driver sections, see `haraka`):

| Key | Default |
| --- | --- |
| `[main] driver` | `sqlite` |
| `[main] blob` | `fs` |
| `[main] search` | `fts5` |
| `[main] notifier` | `in-process` |
| `[main] max_message_size` | `50MB` |
| `[processes] count` | `2` (store-sqlite store processes) |
| `[main] fsync` | `true`; `false`: store-sqlite, blob-fs and blob-pack sync nothing (docs/guide Durability) |
| `[processes] socket_dir` | unset (`<sqlite dir>/../sockets`); each socket path must fit `sun_path` (108 bytes on Linux, 104 on macOS), else the server refuses to start |
| `[limits] page_size` | `500` (driver statements and STORE pages) |
| `[limits] group_commit_window` | `2ms` (store-sqlite) |
| `[defaults] mailboxes` | `INBOX,Sent,Drafts,Trash,Junk,Archive` (special use by name) |
| `[sharing] enabled` | `true` (false: own account only) |
| `[sharing] membership_ttl` | `60s` (group memberships a session trusts) |
| `[sharing] max_grants` | `100` (entries per ACL) |
| `[sharing] users_may_share_with_anyone` | `false` |
| `[sharing] freebusy` | `tenant` (new accounts: `anyone` reads free/busy) or `none` |
| `[sharing] directory_book` | `true` (the company address book) |

The server's `store` service selects drivers by these names (built-in ones and those registered through
`storeDriversExtensionPoint`); see `haraka`.

### Standards

The store side of RFC 9051 and 3501, 7162 (CONDSTORE/QRESYNC), 4315 (UIDPLUS), 6851 (MOVE), 8508 (REPLACE), 5256
(SORT/THREAD), 5464 (METADATA), 4314 (ACL storage), 6154 (special-use), 8474 (OBJECTID), 8514 (SAVEDATE), 5032,
3516 (BINARY), 4469 (CATENATE part resolution) and 5530 (response codes). Groupware: RFC 4791, 6352, 6578, 6638.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/message-index`, `haraka-suite/groupware`.
- Used by: `haraka`, `imap`, `pop3`, `jmap`, `managesieve`, `deliver`, `sieve`, `rspamd`, and the drivers
  `store-sqlite`, `store-postgres`, `blob-pack`, `blob-s3`, `search-fts5`, `search-postgres`, `notify`.

### Tests

```sh
node --test 'packages/kernel/suite/test/store/**/*.test.ts'
PROPERTY_RUNS=200 node --test packages/kernel/suite/test/store/memory-model.test.ts
```

On the 100% coverage list. `conformance/sharing/` (`matrixTests`, `sharingTests`, `shareIndexTests`) and
`conformance/store/per-user-kit.ts` (`perUserTests`) run against every driver. The conformance kit in `conformance/store/` (`contractTests`, `runStoreModel`,
`backupTests`, `upgradeTests`, `holdTests`, `groupwareHoldTests`, `storeCrashTest`, `blobStoreConformance`, `notifierConformance`, `groupwareTests`)
runs against every driver.

### Limits and gaps

- `quota()` reports usage with `limit: null`; limits are the directory's (`@haraka/auth`). `StoreServiceOptions.quota`
  (the directory's STORAGE and MESSAGE limits) is enforced on append, copy and replace (`STORE_OVER_QUOTA`), for every
  caller; JMAP uploads not yet in a message are not counted.
- `AccountStore.myRights` (system opens) returns the owner's rights; protocols get checked rights from the
  sharing views.
- QRESYNC `seqMatch` is ignored.
- Tombstones are trimmed only by `@haraka/retention`'s `[tombstones] max_age`; unset, nothing calls `trimTombstones`.
- Groupware: deleting a very large collection is one commit past the step budget.

## SQLite mail store (`src/store-sqlite`)

The default `MailStoreDriver` for `haraka-suite/store`, on `node:sqlite`: one SQLite file per account, with group commit and
optional store processes. The server's `store` service uses it when `store.ini [main] driver = sqlite`; with
`[processes] count > 0` the driver runs in forked store processes and the server process talks to them over a unix
socket.

### What it does

- One file per account at `<dir>/<2 hex of sha256>/<hex of the name>.sqlite`, created under a temporary name and
  renamed; WAL mode.
- Implements the store engine's tables (`SqliteTables`), so mail semantics are `haraka-suite/store`'s `StoreEngine`.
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
  key. With `pack` configured, each store process `i` also owns an exclusive `haraka-suite/blob-pack` shard at
  `<pack.dir>/shard-<i>/`, `client.blobs` exposes a sharded `BlobStore` routed by account, and `AccountDriver.appendRaw`
  writes the blob, builds `MessageIndex`, and appends in one binary RPC and group-commit round. No worker_threads.
- `verify` runs SQLite `integrity_check` and `foreign_key_check`.
- Each request to a store process publishes `haraka:store:rpc` (the method, `ok`, `error` or `unavailable`, and its
  time) for the metrics (docs/METRICS.md).

### Public API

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

### Configuration

Through `store.ini` (read by the server's `store` service):

| Key | Default | Meaning |
| --- | --- | --- |
| `[main] driver` | `sqlite` | selects this driver |
| `[sqlite] dir` | `store/accounts` | account files, relative to the install root |
| `[sqlite] fullfsync` | `false` | durable past the drive cache (see above) |
| `[processes] count` | `2` | store processes; `0` runs the driver in the server process |
| `[processes] socket_dir` | `store/sockets` | unix sockets of the store processes |

### Standards

The mail semantics are `haraka-suite/store`'s; this package adds none of its own.

### Depends on / used by

- Depends on: `haraka-suite/blob-pack`, `haraka/core`, `haraka-suite/store`, `@haraka/message-index`, `haraka-suite/groupware`.
- Used by: `haraka` (the `store` service).

### Tests

```sh
node --test 'packages/kernel/suite/test/store-sqlite/**/*.test.ts'
CRASH_ITERATIONS=300 node --test packages/kernel/suite/test/store-sqlite/crash.test.ts   # npm run conformance:store-crash
PROPERTY_RUNS=200 node --test packages/kernel/suite/test/store-sqlite/model.test.ts
npm run bench:store
```

The store conformance kit (`conformance/store/`) runs in-process and behind two store processes; the crash test
kill -9s both the host and a store process under load.

### Limits and gaps

- Every opened account file stays open (no LRU); `verify` reads the whole change log.
- Power loss is not tested; Linux throughput is not measured.

## Blob store in pack files (`src/blob-pack`)

A `BlobStore` driver for `haraka-suite/store` that appends blobs to shared segment files with one fsync per batch, indexed
in SQLite. When `store.ini` sets `driver = sqlite`, `blob = pack` and `[processes] count > 0`, each store process `i` owns an
exclusive shard at `<pack.dir>/shard-<i>/` (`exclusive: true`): single writer, zero cross-process SQLite locking, and
local segment fsyncs inside that store process's commit rounds. Deduplication is per store shard rather than global
across shards; cross-account operations copy blobs to the destination shard on append. With `[processes] count = 0` or
another mail driver, one unsharded pack directory runs in the server process.

### What it does

- Appends each blob as a record (52-byte header + bytes) to the process's active segment; a segment is sealed at
  `segmentBytes`. Each process writes its own segment, so several processes share one directory.
- Group commit: one fsync (F_FULLFSYNC on macOS) per batch of up to `batchBytes`, then the batch is indexed (id →
  segment, offset, length) in `index.sqlite`.
- Content-addressed dedup; ranged reads with a bounded 16-handle LRU of read-only segment handles and direct single-read
  path for blobs up to 64 KiB; writers hold `spoolBytes` in memory, then spool to `<dir>/tmp`. A process drops its
  handle of a segment another process retired and unlinked when it next reads (the catalog says whether anything was
  committed elsewhere) and at least once a minute, so the file's blocks are freed.
- Recovery: re-scans dead writers' segment tails and adopts unindexed segment files; owner liveness is pid + boot time.
- GC: `sweep` deletes unreferenced blobs older than `graceMs` (the blob-fs rule), then compacts sealed segments whose
  live bytes are below `compactBelow`, and retires empty ones.
- `verify` (reads every blob back against its id and header), `repair` (repoints damaged rows to intact copies, drops
  rows with none), `rebuild` (moves the index aside and re-indexes from the records).

### Public API

- `createPackBlobStore(options)` → `PackBlobStore` (a `BlobStore` plus `verify`, `repair`, `compact`). Options: `dir`,
  `segmentBytes` (64 MiB), `spoolBytes` (1 MiB), `batchBytes` (16 MiB), `compactBelow` (0.5), `pageSize`, `sync`,
  `checkpoint`, `fsync`, `exclusive` (sole writer; commits synchronously without cross-process lock polling).
- `packConfigShape`, `PackConfig`, `packOptions(cfg, baseDir)`: the `store.ini [pack]` section.
- `packCli(argv)`, `rebuildPackIndex(dir)`; CLI:

```sh
node packages/kernel/suite/src/blob-pack/cli.ts verify|repair|rebuild <dir>   # repair and rebuild need every other user stopped
```

- `fsync: false` (store.ini `[main] fsync = false`): no segment or new-segment directory sync, catalog `synchronous = OFF`; recovery and compaction still sync.

### Configuration

`store.ini`, read by the server's `store` service:

| Key | Default |
| --- | --- |
| `[main] blob` | `fs`; set `pack` to use this driver |
| `[pack] dir` | `blobs-pack` (relative to the install root) |
| `[pack] segment_size` | `64MB` |
| `[pack] spool_size` | `1MB` |
| `[pack] batch_size` | `16MB` |
| `[pack] compact_below` | `0.5` |

### Standards

None; blob ids are SHA-256 hex.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/store`.
- Used by: `haraka` (the `store` service).

### Tests

```sh
node --test 'packages/kernel/suite/test/blob-pack/**/*.test.ts'
CRASH_ITERATIONS=300 node --test packages/kernel/suite/test/blob-pack/crash.test.ts packages/kernel/suite/test/blob-pack/store-crash.test.ts
node conformance/blob/pack-bench.ts --drivers pack,fs --concurrency 1,8,32,128 --seconds 3
```

`conformance.test.ts` runs the blob conformance kit in two configurations; `crash.test.ts` kill -9s writer processes
and a compacting sweeper sharing one directory (`conformance/blob/`).

### Limits and gaps

- Through one store process (F_FULLFSYNC, 128 writers), 1 account reaches 1,617–1,863 new msg/s with the `sync` seam;
  8 accounts stay at 700–754, below the 1,000 target (eight WAL fsyncs per round). Linux is not measured.
- Power loss is not testable on macOS; recovery is tested by editing the index.
- Cross-process races (sweep against a dedup touch, two compactions of one segment) are exercised only by the crash
  kit.

## Search on SQLite FTS5 (`src/search-fts5`)

The default `SearchIndex` driver for `haraka-suite/store`: SQLite FTS5 with the trigram tokenizer, one index file per
account. The server's `store` service runs it in a separate search process (`store.ini [main] search = fts5`) or in
the server process (`fts5-inline`); IMAP SEARCH and JMAP `Email/query` reach it through the store's search planner.

### What it does

- Indexes the folded text of each message (from `@haraka/message-index`'s `IndexedText`) by EMAILID, with its places
  (mailbox, UID) taken from the change log; `apply` is compare-and-set on the account's watermark.
- Returns candidates exact on folded text for terms of three or more characters (`substring: true`), so the store
  verifies only shorter terms and header names; terms under three characters do not narrow.
- Pages candidates ascending by mailbox, then UID (500 per page).
- `startFts5Process`: one forked process or a sharded pool (`shards > 1`, routed by `searchShardOf(account, shards)`)
  serves accounts under `dir` (no synchronous SQLite on a protocol event loop). Each shard forks lazily on first use
  and restarts on the next call after exit; calls in flight fail with `SEARCH_UNAVAILABLE`.
- `reset` deletes an account's index file; `size` reports its bytes on disk.

### Public API

- `createFts5SearchIndex({ dir })` → `Fts5SearchIndex` (a `SearchIndex` plus `size(account)`).
- `startFts5Process({ dir, shards?, execArgv?, env? })` → `Fts5Process` (a `SearchIndex` plus `pid()` and `pids()`).
- `searchShardOf(account, count)`: deterministic account hash matching `haraka-suite/store-sqlite`'s `shardOf`.
- `AccountIndex`, `accountFile`, `matchExpression`, `narrows`, `SCHEMA_VERSION`, `TRIGRAM`, `PAGE_SIZE`.

### Configuration

`store.ini`, read by the server's `store` service:

| Key | Default | Meaning |
| --- | --- | --- |
| `[main] search` | `fts5` | `fts5` (search process), `fts5-inline` (this process), `none` (scan stored text) |
| `[search] dir` | `store/search` | index files, relative to the install root |
| `[search] processes` | `0` | supervisor FTS5 indexer shards (`0` matches `[processes] count`) |

### Standards

Serves RFC 9051 §6.4.4 SEARCH text keys and RFC 8621 §4.4 `Email/query` text filters through `haraka-suite/store`.

### Depends on / used by

- Depends on: `haraka/core`, `haraka-suite/store`.
- Used by: `haraka` (the `store` service).

### Tests

```sh
node --test 'packages/kernel/suite/test/search-fts5/**/*.test.ts'
PROPERTY_RUNS=300 node --test packages/kernel/suite/test/search-fts5/kit.test.ts
node conformance/search/bench.ts --driver fts5-process --messages 100000 --body 1000-4000
node conformance/search/store-bench.ts --messages 20000 --modes none,fts5,fts5-process
```

`kit.test.ts` runs the search conformance kit (`conformance/search/kit.ts`), including a differential property
against the store without an index.

### Limits and gaps

- Candidates are materialised per query (memory grows with hits).
- No ranking (`ranking: false`) and no semantic search.
- With `smtp.ini nodes > 0` and `notifier = in-process`, the supervisor runs the sharded FTS5 indexer pool for all
  workers; workers fork a lazy reader process only when they answer a search query.

## Notifiers (`src/notify`)

`Notifier` drivers for `haraka-suite/store`. Beacons only ("account X changed up to MODSEQ m"); subscribers pull details
with `changesSince`. IMAP and JMAP sessions subscribe through `AccountStore.watch`. The
server's `store` service selects `in-process` or `postgres` (store-postgres's LISTEN/NOTIFY notifier); the IPC and
Redis drivers here are for embedders and multi-process setups; with `smtp.ini nodes > 0` the server's supervisor runs
the IPC hub and each worker's `in-process` notifier is an IPC client.

### What it does

| Driver | Use |
| --- | --- |
| `createInProcessNotifier()` | single process (re-exported from `haraka-suite/store`) |
| `createIpcNotifierHub({ socketPath })` + `createIpcNotifier({ socketPath })` | one node: one process runs the hub, each process a client |
| `createRedisNotifier({ url })` | a cluster: Redis or Valkey pub/sub, one channel per account |

- IPC wire format: newline-delimited JSON over a unix socket; `modseq` is a decimal string. Clients subscribe per
  account, so the hub forwards only relevant beacons; clients filter by `MailboxSet` with `beaconMatches`.
- Redis: `haraka/redis`'s RESP2 over `node:net`, one connection for PUBLISH and one for SUBSCRIBE. A URL other than
  `redis://` (such as `rediss://`, TLS) is refused.
- Both reconnect with exponential backoff and resubscribe. `publish` never throws; while disconnected, frames wait in a
  bounded queue (`queueLimit`, default 10 000, oldest dropped). The Redis notifier's frames also wait on a new
  connection until Redis answers its AUTH (or PING without a password).

#### Resync beacons

When the hub or Redis confirms an account's subscription (on the first subscription of that account in a process,
and again after every reconnect) each listener of that account gets a resync beacon:
`{ account, mailbox: null, modseq: 0n, types: [] }` (`isResyncBeacon`). Beacons may have been missed before it, so
the listener must pull `changesSince` from its last known MODSEQ.

A frame written into a connection just before it breaks is lost. When the subscriber's connection broke too, its
resync covers it; a publisher-only break (the hub or Redis stays up) can lose that one beacon.

### Public API

- `createInProcessNotifier()` (re-exported from `haraka-suite/store`).
- `createIpcNotifierHub({ socketPath })` → `IpcNotifierHub`; a live socket path is refused, a stale one replaced.
- `createIpcNotifier({ socketPath, queueLimit?, minDelayMs?, maxDelayMs? })`.
- `createRedisNotifier({ url | host, port, username?, password?, channelPrefix?, queueLimit?, onError?, minDelayMs?,
  maxDelayMs?, pingMs? })`; channel = `channelPrefix` (default `haraka:beacon:`) + account id. Each connection sends
  PING every `pingMs` (default 10 000); one that left the last PING unanswered is dropped and reconnected, so a
  connection a proxy or NAT dropped without closing it resubscribes.
- `resyncBeacon`, `isResyncBeacon` (re-exported from `haraka-suite/store`).
- Reconnect backoff (`RetryOptions`): `minDelayMs` 50, doubling to `maxDelayMs` 5000, with jitter.

### Configuration

None read by the package. `store.ini [main] notifier` does not select `redis` or `ipc`; a plugin can register them
through `storeDriversExtensionPoint`.

### Standards

- Redis RESP2 (PUBLISH, SUBSCRIBE, AUTH); works with Valkey.

### Depends on / used by

- Depends on: `haraka/core`, `haraka/redis`, `haraka-suite/store`.
- Used by: no workspace package.

### Tests

```sh
node --test 'packages/kernel/suite/test/notify/**/*.test.ts'   # Redis tests start and remove a valkey/valkey container (Docker)
node --test test/conformance/notifier-kit.test.ts
```

`notifierConformance` (`conformance/store/notifier-kit.ts`) runs against the in-process, IPC and Redis drivers.

### Limits and gaps

- No backpressure on slow hub clients.
- No `rediss://` (TLS), Redis Cluster or Sentinel.
- The drivers do not log; Redis errors go to `onError`.
- `redis` and `ipc` are not built-in `store.ini` choices.

## Calendars and contacts store (`src/groupware`)

Calendars and contacts: the `GroupwareStore`/`GroupwareService` contract, the JSCalendar and JSContact types, the
iCalendar and vCard codecs, iTIP/iMIP and JMAP Calendars types. The store implementation lives in `haraka-suite/store` and
its drivers; CalDAV/CardDAV (`@haraka/dav`) and JMAP (`@haraka/jmap`) use this package's contract and codecs in the
server process.

### What it does

- Defines `GroupwareStore` (per account: collections, byte-exact objects with ETags, put with preconditions and the UID
  rule, move, query over the index, `changesSince` sync tokens, beacons) and `GroupwareService` (open, deleteAccount,
  verify), provided as `groupwareServiceRef`. The first open of an account creates its default calendar, address book
  and scheduling inbox.
- iCalendar (RFC 5545 with VTIMEZONE, VTODO, VJOURNAL, VALARM, VFREEBUSY) and vCard 3.0/4.0 parse to jCal/jCard and
  serialise back: unfolding, folding at 75 octets without splitting UTF-8, TEXT escaping, RFC 6868 carets, unknown
  properties kept raw; vCard 3.0 ⇄ 4.0 including Apple forms.
- iCalendar ⇄ JSCalendar per draft-ietf-calext-jscalendar-icalendar, lossless through the `iCalendar` property
  (participants, alerts, locations, links, recurrence rules, RDATE/EXDATE, overrides as patches, time zones with
  generated VTIMEZONEs).
- vCard ⇄ JSContact per RFC 9555 (as updated by RFC 9982), lossless through `vCardProps`.
- Indexes: `CalendarIndex` (time spans, free-busy type, recurrence summary, alarms, organizer and attendees, text)
  within a window of two years either side of now, and `CardIndex`. Outside an object's window, time ranges, free-busy
  and VALARM triggers are answered by expanding its recurrence (`instancesOf`, `busyInstances`, `alarmTriggers`).
- `GroupwareParser`: validates an object for its collection (one UID, no METHOD, one component type, vCard 3.0 or 4.0)
  and parses iTIP messages. Content lines with control characters other than HTAB are refused (RFC 5545 §3.1,
  RFC 6350 §3.3).
- Types for iMIP scheduling (`ImipService`, `imipServiceRef`, `ImipHooks`) and JMAP Calendars
  (`JMAP_CALENDARS_CAPABILITIES`, `JMAP_CALENDARS_METHODS`).

### Public API

- `groupwareServiceRef` (`groupware.service`), `imipServiceRef` (`groupware.imip`); types `GroupwareStore`,
  `GroupwareService`, `Collection`, `StoredObject`, `GroupwareQuery`, `GroupwareBeacon`, `SyncToken`, `ImipHooks`.
- Codecs: `createICalendarCodec`, `icalendarCodec`, `vcardCodec`, `createGroupwareParser`, `groupwareParser`,
  `parseICalendar`, `serializeICalendar`, `parseVCard`, `serializeVCard`, `toJSCalendar`, `fromJSCalendar`,
  `toJSContact`, `fromJSContact`, `calendarIndex`, `cardIndex`, `vtimezone`, `intlTimeZones`, `ianaZoneFor`,
  `isIanaZone`, `indexWindow`, `DEFAULT_PRODID`.
- Interfaces `ICalendarCodec`, `VCardCodec`, `GroupwareParser`, `RecurrenceExpander`, `TimeZoneSource`.
- Free-busy beyond the index window: `busyInstances` (the index inside an object's window, the expander outside it;
  `GW_LIMIT` past the caller's limit), `instancesOf`, `fbTypeOf`, `zoneOffset`, `alarmTriggers`, `alarmReach`, and
  `FREEBUSY_MAX_INSTANCES` (10,000), the cap of the sharing view's free-busy.
- Errors: `GroupwareError` (`GW_*` codes), `UidConflictError`; ids helpers; JSCalendar and JSContact types,
  `isExclusion`.
- `GW_NO_PERMISSION`: a sharee lacks the right on a collection it knows (docs/reference/sharing.md §3).

### Configuration

None of its own. Limits and default names come from `dav.ini` (see `@haraka/dav`), read by the server's `store`
service.

### Standards

RFC 5545, 7986, 9073, 9074, 9253 (iCalendar), 2426, 6350, 9554 (vCard), 7265 (jCal), 7095 (jCard), 6868, 7809, 8984
and draft-ietf-calext-jscalendar-icalendar (JSCalendar), 9553, 9555 and 9982 (JSContact), 5546 and 6047 (iTIP/iMIP
types), RFC 4791 §4.1 and RFC 6352 §5.1 object rules, draft-ietf-jmap-calendars-35 (types).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/email-address`.
- Used by: `store`, `store-sqlite`, `store-postgres`, `dav`, `jmap`, `haraka`.

### Tests

```sh
node --test 'packages/kernel/suite/test/groupware/**/*.test.ts'
```

On the 100% coverage list. `codec-oracle.test.ts` cross-checks against `node-ical` and `ical-generator` (dev
dependencies); the RFC examples are in `test/fixtures/rfc-corpus.json`.

### Limits and gaps

- No recurrence expander: `RecurrenceExpander` is an interface only, so the index holds the first instance, RDATEs
  and overrides; non-IANA VTIMEZONEs are not evaluated (such times index as floating).
- `ImipService` has no implementation; `imipServiceRef` is unprovided.
- LANGUAGE/ALTID alternatives do not become JSContact `localizations`; vCard GEO/TZ stay in `vCardProps`;
  VCALENDAR-level properties have no JSON form; vCard 2.1 quoted-printable is not decoded.
- No rolling re-index when an object's index window has passed: such rows match time ranges as candidates and are
  answered by expansion (free-busy past `FREEBUSY_MAX_INSTANCES` instances in the range counts the event busy for all
  of it).
- No JMAP Tasks, RFC 9670 sharing or RFC 8607 managed attachments.
