# haraka-suite

Haraka with the mailbox suite: `haraka` (the MTA) plus the store, local delivery, Sieve, the account directory, IMAP,
POP3, JMAP, CalDAV/CardDAV, ManageSieve, the webmail, the admin UI, onboarding (DNS, ACME, DKIM keys), MCP and
OpenTelemetry. It is the equivalent of a git checkout and is released in lockstep with `haraka` (docs/plans/publishing.md).
It extends `haraka` through its extension seam; `haraka` imports nothing from here.

## What it does

- `suite` (`HarakaExtension`): the services `store`, `deliver`, `lists`, `bulk-events` and `bulk-inject` and the `haraka-suite/dav` factory (with the recurrence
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
| `dav.ini` | groupware limits and default collection names (see `haraka-suite/dav`) |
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
its drivers; CalDAV/CardDAV (`haraka-suite/dav`) and JMAP (`haraka-suite/jmap`) use this package's contract and codecs in the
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

None of its own. Limits and default names come from `dav.ini` (see `haraka-suite/dav`), read by the server's `store`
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

## IMAP (`src/imap`)

The IMAP server: a sans-IO engine (framer, parser, encoder), the session over `haraka-suite/store`, and the `imap` service.
The service (`config/services` line `haraka-suite/imap`) runs in the server process with two listeners: `imap` (143,
STARTTLS) and `imaps` (993, implicit TLS); sockets come from `haraka/wire`.

### What it does

- Framer: literals `{n}`, `{n+}`, `~{n}`, accept/reject decisions, LITERAL-, streaming of large APPEND literals,
  IDLE and AUTHENTICATE modes, the 08 §7 limits; it stops after each command so mode changes and STARTTLS are safe.
- Parser: recursive descent, one grammar module per extension, never throws; strict modified UTF-7 and UTF-8 under
  UTF8=ACCEPT/IMAP4rev2. Unknown verbs reach the session as `X-UNKNOWN`. A one-digit day is taken bare, space-padded
  or two digits in APPEND's date-time and in SEARCH dates (RFC 9051 allows each form in only one of them).
- Encoder: every response type; atom, quoted, literal or literal8 as needed; body sections streamed from the blob
  store.
- Session: the RFC 9051 state machine over `AccountStore`; a selected view fed from the change log (EXISTS, EXPUNGE,
  VANISHED, FETCH FLAGS, held during FETCH/STORE/SEARCH/SORT/THREAD); IDLE through the store notifier; rev1 `\Recent`. A
  logged-in session re-checks its login (`SaslService.holds`) on each credential change of its principal and every
  60 s, and ends with `* BYE [EXPIRED]` (RFC 5530) once the password changed, its app password or token was revoked
  or the account was disabled.
- Commands: CAPABILITY NOOP LOGOUT ID STARTTLS LOGIN AUTHENTICATE (SASL-IR) ENABLE COMPRESS NAMESPACE SELECT EXAMINE
  CREATE DELETE RENAME SUBSCRIBE UNSUBSCRIBE LIST (LIST-EXTENDED, LIST-STATUS, SPECIAL-USE, MYRIGHTS, METADATA) LSUB
  STATUS APPEND (MULTIAPPEND, CATENATE, literal8) IDLE CLOSE UNSELECT EXPUNGE / UID EXPUNGE SEARCH (ESEARCH, SEARCHRES,
  PARTIAL, CONTEXT=SEARCH, MODSEQ, WITHIN, SAVEDATE, OBJECTID) FETCH (BINARY, PARTIAL, CHANGEDSINCE, VANISHED) STORE
  (UNCHANGEDSINCE) COPY MOVE SORT (SORT=DISPLAY, ESORT, CONTEXT=SORT) THREAD (ORDEREDSUBJECT, REFERENCES) GETQUOTA
  GETQUOTAROOT (limits from the directory) ACL commands GETMETADATA SETMETADATA REPLACE GETJMAPACCESS UIDBATCHES
  CANCELUPDATE, NOTIFY, MULTISEARCH, URLAUTH (off by default).
- Sharing (docs/reference/sharing.md §5.1): every account, the own one too, opens through `SharingService`
  (`sharingServiceRef`), which checks every right. Other users' mailboxes are `Other Users/<login>/...`, shared
  accounts' `Shared Folders/<name>/...` (NAMESPACE, LIST placeholders); SELECT/EXAMINE/STATUS/APPEND/COPY/MOVE across
  accounts (COPY/MOVE keep the blob); RFC 4314 ACL commands with logins, `$group` and `anyone` as identifiers;
  READ-ONLY and PERMANENTFLAGS from the rights; per-user \Seen, subscriptions and /private metadata; a revoked
  selected mailbox answers `NO [NOPERM]`; IDLE, NOTIFY and MULTISEARCH reach shared mailboxes; quota roots of the owner.
- Limits: line, literal, literals per command, nesting, ranges, SEARCH keys, APPENDLIMIT, sessions per IP and per
  account, three auth failures per connection, LOGINDISABLED and no `AUTH=` before TLS.
- A banned IP gets `* BYE` at connect; SASL records failures.
- Hooks through the kernel: `imap_connect`, `imap_auth`, `imap_capabilities`, `imap_command` (may `reply` to an
  `X-UNKNOWN` command), `imap_append`, `imap_disconnect`.
- RFC 6785 IMAP Sieve (`imapsieve`): when an `ImapSieveRunner` is wired (`imapSieveRef` / `imapSieve` option) and
  `metadata` is enabled, advertises `IMAPSIEVE=<url>` in `CAPABILITY` and triggers scripts on `APPEND`, `COPY`,
  `MOVE`, `REPLACE`, and `STORE` with accurate `imap.changedflags` and post-sieve `APPENDUID`/`COPYUID` reporting.
  `/shared/imapsieve/*` metadata is read-only to clients; sharees cannot set `/private/imapsieve/*` or trigger the
  owner's private scripts on shared mailboxes.
- Every log line carries `conn_id`; commands rebind it to `cmd_id = <session>.<n>`.
- Publishes each session and each command with its status and time on `haraka:session:*` and `haraka:command`, and a
  connection refused by the per-IP cap or a ban on `haraka:listener:refused` (docs/METRICS.md).

### Public API

- Service: `service` / `createImapService` (the `ServiceFactory`). Needs `storeServiceRef` and `saslServiceRef`;
  uses `directoryServiceRef` (quota limits) and `banServiceRef` when present; with a directory it uses the store's
  `sharingServiceRef`, without one `soloSharing`.
- `soloSharing(store)`: the sharing service of a setup without a directory (each principal is the account of its id;
  nothing is shared). `createImapHandler` uses it when given no `sharing`. Health: `imap` with the session count.
- `createImapHandler`, `settingsFromConfig`, `listenSpec`, `ImapSession`, `ImapShared`, `defaultSettings`.
- Engine: `createImapEngine`, `createFramer`, `defaultFramerLimits`, `createParser`, `grammarModules`, `REV2_BASE`,
  `createEncoder`, `imapDateTime`, `verbOf`.
- URLAUTH: `generateUrlauth`, `fetchUrlauth`, `parseUrlauth`, `resetUrlauthKeys`.
- Types: the command AST (`Command`, `SearchKey`, `FetchItem`, `SequenceSet`, ...), `Response`, `ImapHooks`,
  `ImapCapability`, `MailboxView`, `CommandHandler`.
- `imapConfigShape`, `ImapConfig`.
- IMAP Sieve (`haraka-suite/imap/imapsieve`): `imapSieveRef`, `ImapSieveRunner`, `ImapSieveEvent`, `ImapSieveOutcome`,
  `ImapSieveCause`.
- Shared namespaces (`namespace.ts`, docs/reference/sharing.md §5.1): `DEFAULT_NAMESPACES`,
  `placeOf`, `nameOf`, `namespaceResponse`.

### Configuration

`imap.ini` (re-read for new sessions):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `rev2` (true), `login_requires_tls` (true), `greeting` (`Haraka IMAP ready`), `jmap_url` (unset hides JMAPACCESS), `sieve_url` (unset defaults to `sieve://<hostname>` when `imapsieve` is active) |
| `[listener]` | `imap` (`[::]:143`), `imaps` (`[::]:993`); `[100.64.0.1,fd7a::1]:993` binds each address |
| `[namespace]` | `other` (`Other Users`), `shared` (`Shared Folders`): RFC 2342 prefixes of other users' and shared accounts |
| `[limits]` | `max_line` (64KB; 8KB–1MB), `max_non_sync_literal` (4096, at most 4096; applies with `LITERAL+` disabled), `append_limit` (50MB), `max_literals` (64; 1–1000), `max_nesting` (32; 1–256), `max_sequence_ranges` (10000; 1–100000), `max_search_keys` (1000; 1–10000), `sessions_per_account` (50), `sessions_per_ip` (20), `step_budget` (5ms; 1ms–1s: a FETCH yields after this or a page), `stream_threshold` (256KB; 4KB–16MB) |
| `[timeouts]` | `pre_auth` (60s), `auth_idle` (30m, never below 30 minutes), `idle` (30m, 30m–24h: an IDLE command running this long ends with BYE) |
| `[extensions]` | `compress`, `condstore`, `qresync`, `sort`, `thread`, `acl`, `metadata`, `notify`, `catenate`, `multisearch`, `uidbatches` (all true); `urlauth` (false), `uidonly` (false); `disabled` (list of capabilities to hide; `LITERAL+` offers LITERAL- instead) |

### Standards

RFC 9051 (IMAP4rev2) and 3501 (rev1), 2177 (IDLE), 2342 (NAMESPACE, with other users' and shared namespaces), 2971 (ID), 3502 (MULTIAPPEND), 3516 (BINARY),
4314 (ACL), 4315 (UIDPLUS), 4466, 4467 (URLAUTH), 4469 (CATENATE), 4731 (ESEARCH), 4959 (SASL-IR), 4978 (COMPRESS),
5032 (WITHIN), 5161 (ENABLE), 5182 (SEARCHRES), 5256 (SORT/THREAD), 5258 (LIST-EXTENDED), 5267 (CONTEXT), 5465
(NOTIFY), 5464 (METADATA), 5819 (LIST-STATUS), 5957 (SORT=DISPLAY), 6154 (SPECIAL-USE), 6785 (IMAPSIEVE), 6851 (MOVE), 7162
(CONDSTORE/QRESYNC), 7377 (MULTISEARCH), 7888 (LITERAL-), 8438 (STATUS=SIZE), 8474 (OBJECTID), 8508 (REPLACE), 8514
(SAVEDATE), 9208 (QUOTA), 9394 (PARTIAL), 9586 (UIDONLY), 9698 (JMAPACCESS), 9755 (UTF8=ACCEPT), 10022 (UIDBATCHES), 5530 (response codes; a
hook crash is a tagged `NO [UNAVAILABLE]`), 5092 (IMAP URLs).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `haraka-suite/store`, `@haraka/message-index`,
  `@haraka/auth`, `haraka/ban`, `haraka` (service types).
- Used by: `haraka` (the `ImapHooks` in `HarakaHooks`; loaded through `config/services`).

### Tests

```sh
node --test 'packages/kernel/suite/test/imap/**/*.test.ts'
npm run conformance:imaptest      # dovecot/imaptest container
npm run conformance:diff          # differential replay against Dovecot (Docker)
npm run conformance:crash         # kill -9 under load
npm run conformance:imap-fuzz
npm run conformance:imap-accept   # parser acceptance against Dovecot
```

`sharing-matrix.test.ts` runs every IMAP case of the sharing enforcement matrix (`expandMatrix`) through createServer;
`sharing-session.test.ts` covers namespaces, ACL commands and the sharing invariants. The framer, parser and encoder are
on the 100% coverage list. `rfc-corpus.test.ts` checks the examples harvested from
the RFCs.

### Limits and gaps

- Before authentication a literal may be at most 8 KiB (`PRE_AUTH_LITERAL_MAX`, `NO [LIMIT]`).
- imaptest: base protocol 0 failures; 7 extension failures, all `uidbatches`, where imaptest disagrees with RFC 10022.
- SORT and `STORE 1:*` load every UID of the mailbox.
- Not done: XAPPLEPUSHSERVICE, URLAUTH=BINARY, UIDONLY's UIDFETCH. NOTIFY sends EXISTS/STATUS only for MessageNew and
  has no AnnotationChange.
- SETQUOTA answers NO; session caps are per process. The `\Recent` mark lives in the store (`claimRecent`), so it
  holds across workers and cluster nodes.
- The real-client matrix (08 §8) is not run.

## POP3 (`src/pop3`)

The POP3 server: a sans-IO engine, the session over `haraka-suite/store` and the `pop3` service. The service
(`config/services` line `haraka-suite/pop3`) runs in the server process with two listeners: `pop3` (110, STLS) and `pop3s`
(995, implicit TLS).

### What it does

- Commands: USER, PASS, AUTH (bare, `<mech>`, `<mech> <initial>`, `=`), CAPA, STLS, STAT, LIST, UIDL, RETR, TOP, DELE,
  NOOP, RSET, QUIT. APOP and LAST are refused.
- CAPA: `TOP`, `UIDL`, `RESP-CODES`, `AUTH-RESP-CODE`, `PIPELINING`, `IMPLEMENTATION`; in AUTHORIZATION also `USER`,
  `SASL <mechs>`, `STLS`. Response codes `[AUTH]`, `[SYS/TEMP]`, `[SYS/PERM]`, `[IN-USE]`.
- The engine answers one line at a time; pipelined lines wait in the buffer. STLS drops everything buffered after the
  STLS line.
- Before TLS (default): USER/PASS are refused and no SASL mechanism is offered.
- The maildrop is a snapshot of INBOX at login; message numbers never shift; UIDL is `<uidvalidity>.<uid>`. The first
  login creates a missing account with the default mailboxes, as IMAP and JMAP do.
- DELE marks in memory; QUIT in TRANSACTION sets `\Deleted` on exactly those UIDs and expunges them. A dropped
  connection changes nothing.
- RETR sets `\Seen` (configurable); TOP does not. Messages stream from the blob store with dot-stuffing.
- Optional exclusive lock per account (`-ERR [IN-USE]`); per-IP session limit; a banned IP gets `-ERR [SYS/TEMP]` at
  connect.
- Every log line carries `conn_id`; commands rebind `cmd_id`.
- Publishes each session and each command with its status and time on `haraka:session:*` and `haraka:command`, and a
  connection refused by the per-IP cap or a ban on `haraka:listener:refused` (docs/METRICS.md).

### Public API

- Service: `service` / `createPop3Service` (the `ServiceFactory`). Needs `storeServiceRef` and `saslServiceRef`; uses
  `banServiceRef` when present.
- `createPop3Handler`, `Pop3Session`, `createPop3Shared`, `Pop3Engine`, `parseCommand`, `replyLine`, `encodeReply`,
  `encodeMultiline`, `encodeChallenge`, `dotStuff`, `topLines`, `listenSpec`.
- `pop3ConfigShape`, `Pop3Config`, `MIN_AUTOLOGOUT_MS`; types `Pop3Command`, `Pop3Reply`, `Pop3ResponseCode`.

### Configuration

`pop3.ini`:

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `greeting` (`Haraka POP3 ready`), `implementation` (`Haraka`; empty hides it), `hostname` (OS host name), `login_requires_tls` (true), `stls` (true), `retr_sets_seen` (true), `exclusive` (false) |
| `[listener]` | `pop3` (`[::]:110`), `pop3s` (`[::]:995`); `[100.64.0.1,fd7a::1]:995` binds each address |
| `[limits]` | `max_line` (1KB), `max_auth_line` (16KB), `max_bad_commands` (10), `max_auth_failures` (3), `sessions_per_ip` (20; 0 = unlimited) |
| `[timeouts]` | `pre_auth` (60s), `autologout` (10m; lower values are raised to 10 minutes) |

### Standards

RFC 1939 (POP3), 2449 (CAPA, RESP-CODES, PIPELINING), 2595 (STLS), 3206 (`SYS`, `AUTH` codes), 5034 (SASL), 8314
(implicit TLS).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `haraka-suite/store`, `@haraka/auth`, `haraka/ban`,
  `haraka` (service types).
- Used by: `bundle` (quickstart config); loaded by `haraka` through `config/services`.

### Tests

```sh
node --test 'packages/kernel/suite/test/pop3/**/*.test.ts'   # needs openssl on PATH for the TLS tests
```

### Limits and gaps

- No POP3 hooks (`pop3_connect`, `pop3_auth`, ...).
- No `LOGIN-DELAY` or `EXPIRE`.
- `exclusive` is per process, not cluster-wide.
- A RETR to a client slower than the driver's idle timeout can be cut.
- If the expunge after QUIT fails, the messages keep `\Deleted` and QUIT answers `-ERR [SYS/TEMP]`.

## JMAP (`src/jmap`)

The JMAP server: core, mail, submission, push, blobs, quotas, Sieve, contacts and calendars. The `jmap` service
(`config/services` line `haraka-suite/jmap`) mounts its endpoints on the server's shared HTTP listener in the server
process; the webmail is its main client.

### What it does

- Core (RFC 8620): the session object at `/.well-known/jmap` and `/jmap/session`, method dispatch at `/jmap/api`,
  result references, creation ids across calls, implicit calls, method and set errors, problem details, every core
  limit, CORS, `Core/echo`.
- Mail (RFC 8621): Mailbox, Email (get with every property and `header:` form, query with every filter and sort,
  collapseThreads, set, import, parse, copy), Thread, SearchSnippet, Identity, EmailSubmission (into the queue through
  `queueStoreRef`, Bcc stripped), VacationResponse. State strings are the store's change-log MODSEQ.
- Delayed send and Undo Send: RFC 4865 `HOLDFOR`/`HOLDUNTIL` on the queue's `holdUntil`, up to 30 days.
- MDN/send and MDN/parse (RFC 9007).
- Push: EventSource at `/jmap/eventsource` (types, closeafter, ping), WebSocket at `/jmap/ws` (RFC 8887, with push
  enable/disable), PushSubscription with Web Push (RFC 8030), message encryption (RFC 8291) and VAPID (RFC 8292),
  all on `node:crypto`. An open EventSource or WebSocket re-authenticates its request when `@haraka/auth` reports a
  credential change of its principal and every `recheckMs` (60 s); when that fails the stream ends (WebSocket close
  1008).
- Blobs: `/jmap/upload`, `/jmap/download` with per-account access checks; Blob/upload, Blob/get, Blob/lookup
  (RFC 9404).
- Quota/get, /changes, /query (RFC 9425).
- SieveScript get/set/query/validate (RFC 9661) from `@haraka/sieve`.
- Contacts (RFC 9610): AddressBook and ContactCard on the groupware store (vCard 4.0 objects, shared with CardDAV).
- Calendars (draft-ietf-jmap-calendars-35, `[calendars] enabled`): Calendar, CalendarEvent (get, changes, set, copy,
  query, queryChanges, parse), ParticipantIdentity, CalendarEventNotification; events are stored as iCalendar, shared
  with CalDAV.
- Authentication: `@haraka/auth`'s web session verifier (cookie, Bearer, OIDC, Basic with app passwords) when
  present, else directory Basic and Bearer. `Authenticator(request, signal, client)` gets the HTTP peer (`ip`,
  `secure`) for auto-ban and the TLS rule.
- Sharing (docs/reference/sharing.md §5.2): every account, the user's own included, opens through
  `SharingService` views, so every right is checked by the store. The session lists the own account and each shared
  account with a subscribed object (`isPersonal: false`, `isReadOnly`, per-account capabilities, never vacation or
  Sieve; RFC 9670 §1.4); unsubscribed shares answer too and are found through Principal/get. Principal/get, /query,
  /changes, /queryChanges, /set (forbidden), Principal/getAvailability; ShareNotification/get, /changes, /query,
  /queryChanges, /set (destroy); `shareWith` and `myRights.mayShare` on Mailbox, Calendar and AddressBook; the vendor
  `Delegation/get|set` (`https://harakamail.com/jmap/delegation`) for account shares and send rights; send-as and
  on-behalf in EmailSubmission (`Sender:` added; a client-written Sender must be an address the user may send as;
  MDN/send checks its identity the same way at send time); per-user \Seen, calendar colours, event alerts and keywords; push
  (EventSource, WebSocket, Web Push, CalendarAlert) of shared accounts to every user who sees them; the company
  directory as a read-only `directory` address book (`store.ini [sharing] directory_book`).
- Metrics (docs/METRICS.md): an authenticated HTTP request counts as a `jmap` session (`haraka:session:*`) and each
  method call as a command (`haraka:command`, `ok` or `error`).

### Public API

- Service: `service` / `jmapService`, `jmapServiceFactory({ authenticators?, route? })`. Needs `storeServiceRef`;
  uses `sharingServiceRef`, `queueStoreRef`, `directoryServiceRef`, `webAuthRef` (`auth.web`), `sieveScriptStoreRef` and
  `groupwareServiceRef` when present. HTTP mounts (`user` auth): `PATHS.wellKnown`, `session`, `api`, `upload`,
  `download`, `eventSource`, `ws` (WebSocket upgrade). Health: `jmap` with server stats. Provides `jmapServerRef`
  (`jmap.server`).
- `createJmapServer(options)` → `JmapServer`, `PATHS`, `serveJmap`, `toRequest`, `writeResponse` (node:http adapter).
  `JmapServer.call(principal, request)` runs a Request object in process with the same methods, limits and checks as
  `POST /jmap/api`, and `JmapServer.session(principal)` returns the session object (the MCP tools use both).
  Options `sharing` (the `SharingService`; required with `groupware`, else a standalone one over the authenticated
  users), `principals` (the directory for Principal/*; required with `sharing`), `shareWithAnyone`, `directoryBook`.
- `usersDirectory`, `principalIdOf`, `jmapUserOf`: the standalone directory of authenticated users and id helpers.
- Authenticators: `anyOf`, `directoryAuthenticator(directory, log)` (Basic through `@haraka/auth`'s `directoryBasic`),
  `tokenAuthenticator`, `webAuthenticator`,
  `principalFromDirectory`.
- Submission routing: `defaultRoute`, `directoryRoute`.
- `jmapConfigShape`, `JmapConfig`, `VACATION_DEFAULT`, `METADATA_ROOT`, and the protocol and error types.
- Sharing surface (`sharing.ts`, docs/reference/sharing.md §5.2): `JMAP_SHARING_CAPABILITIES`,
  `JMAP_SHARING_METHODS`, `PrincipalObject`, `ShareNotificationObject`, `MailboxRights`, `AddressBookRights`,
  `jmapPrincipalId`, `granteeOfJmapId`, `principalType`.

### Configuration

`jmap.ini`:

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `public_url` (the session's URLs for a Host that is not one of the server's names; empty: from each request), `hostname` (`localhost`, for generated Message-IDs), `allow_insecure` (false) |
| `[limits]` | `max_size_upload` (50MB), `max_concurrent_upload` (4), `max_size_request` (10MB), `max_concurrent_requests` (4), `max_calls_in_request` (32), `max_objects_in_get` (500), `max_objects_in_set` (500), `account_idle` (10m) |
| `[calendars]` | `enabled` (true; needs the groupware service) |
| `[push]` | `max_ping` (300 s), `max_subscription_age` (7d), `vapid_public_key`, `vapid_private_key` (empty: a new pair at every start), `vapid_subject` (`mailto:postmaster@localhost`), `allow_http_push` (false), `allow` (CIDRs a push endpoint may resolve to although not public; empty: public addresses only) |

### Standards

RFC 8620 (JMAP core), 8621 (mail), 9670 (sharing), draft-ietf-jmap-mail-sharing-03, 8887 (WebSocket), 9404 (blobs), 9425 (quotas), 9007 (MDN), 9661 (Sieve), 9610
(contacts), 9553 (JSContact), draft-ietf-jmap-calendars-35, RFC 8030, 8291, 8292 and 9749 (Web Push and VAPID),
4865 (FUTURERELEASE parameters), 7807 (problem details).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/store`, `@haraka/message-index`, `haraka/queue`,
  `@haraka/sieve`, `haraka-suite/groupware`, `@haraka/auth`, `haraka` (service types); `@haraka/email-address`.
- Used by: loaded by `haraka` through `config/services`; `webmail` talks to it over HTTP.

### Tests

```sh
node --test 'packages/kernel/suite/test/jmap/**/*.test.ts'
node conformance/jmap/run.ts   # JMAP-TestSuite (see conformance/jmap/README.md)
```

`client.test.ts` drives the server with `jmap-client-ts`; `calendars/calendars.test.ts` checks the draft-35 figures;
`sharing-matrix.test.ts` runs every `jmap` case of the sharing enforcement matrix against `createServer`.

### Limits and gaps

- JMAP-TestSuite: 159 of 173 files pass.
- After a restart, Thread/changes can answer `cannotCalculateChanges` for a thread this process never saw.
- Web Push subscriptions are capped at 20 per account (`WebPushOptions.maxSubscriptions`, returning `overQuota`), validate P-256 curve membership on `p256dh`, refuse HTTP redirects, and enforce a 10 s HTTP timeout; subscriptions re-arm when their account is next used after a restart; without configured VAPID keys,
  subscriptions made before a restart stop verifying.
- Sharing: per-occurrence per-user overrides are not read or written; `Principal/getAvailability` never shows event
  details; the directory book's changes are not in `/changes`.
- Calendars: no recurrence expander is wired, so `expandRecurrences` over a rule answers `cannotCalculateOccurrences`
  and time-range filters of recurring events are approximate; `sendSchedulingMessages` to other participants is
  refused; per-occurrence per-user alerts of shared events are not read.

## CalDAV and CardDAV (`src/dav`)

CalDAV and CardDAV: WebDAV over the groupware store, mounted at `/dav/` on the server's shared HTTP listener. The `dav`
service (`config/services` line `haraka-suite/dav`) runs in the server process; the `store` service provides the groupware
store it reads.

### What it does

- WebDAV (RFC 4918): PROPFIND Depth 0/1 (propname, allprop, include), PROPPATCH (atomic; dead properties on
  collections), MKCOL and extended MKCOL, GET/HEAD/PUT/DELETE with strong ETags, If-Match/If-None-Match, COPY/MOVE
  within the home, OPTIONS with the DAV header. No locking (class 2).
- Principals and ACL reporting: `current-user-principal`, `current-user-privilege-set`, `supported-privilege-set`,
  `owner`, `principal-collection-set`.
- `sync-collection` REPORT over the store's sync tokens and tombstones, with a limit and 507 truncation.
- RFC 6764 well-known redirects: `/.well-known/caldav` and `/.well-known/carddav` → `/dav/` (301).
- CardDAV: `addressbook-home-set`, `supported-address-data`, `max-resource-size`, `addressbook-query` (prop-filter,
  param-filter, text-match with three collations, is-not-defined, anyof/allof, limit), `addressbook-multiget`,
  `address-data` with vCard 3.0/4.0 conversion and property selection, GET content negotiation, `no-uid-conflict`.
- CalDAV: calendar homes, calendar collections and the scheduling inbox/outbox paths; calendar objects through
  PUT/GET/DELETE and `sync-collection`.
- `imip` plugin (`delivered_local`, haraka-suite): applies the iTIP part of a mail stored for a local recipient to
  the recipient's calendars; a failure is logged and never affects the delivery.
- Sharing (docs/reference/sharing.md §5.3): every account, the user's own included, is opened through the
  `SharingService` (`sharingServiceRef`) as a `GroupwareView`, so other users' homes answer with the user's rights and
  unknown objects are 404. Shared collections the user subscribed are mounted in its own home as
  `shared-<owner login>-<name>`. POST `DAV:share-resource` (draft-pot-webdav-resource-sharing-04) or Apple `CS:share`
  shares a calendar or address book instantly; `DAV:invite`, `CS:invite`, `DAV:acl` (read-only) and
  `DAV:share-access` show it. Sharees keep their own VALARMs and TRANSP, and their own calendar properties (dead ones included). Delegation through Apple's
  `calendar-proxy-read`/`-write` group principals (PROPPATCH `group-member-set`), `calendar-proxy-*-for`, and the
  expand-property and principal-property-search REPORTs; a delegate schedules for the owner with SENT-BY. Free/busy of other users needs their `0`
  right. A read-only `directory` address book lists the user's tenant. A notification collection shows sharing changes
  as CalendarServer invite notifications; `CS:invite-reply` subscribes or unsubscribes.
- Groupware quota: the directory's STORAGE limit less mail usage (507 `DAV:quota-not-exceeded`); other users'
  principals are readable through the directory.
- Authentication through `@haraka/auth`'s web verifier (Basic with app passwords, Bearer, the webmail cookie), else
  Basic against the directory. Basic over plain HTTP is refused unless `allow_insecure`.
- Metrics (docs/METRICS.md): an authenticated request counts as a `dav` session (`haraka:session:*`) and as a
  command (`haraka:command`, the HTTP method and status).

### Public API

- `haraka-suite/dav/config`: `davConfigShape` alone (no runtime imports), for the store service reading `dav.ini`.
- Service: `service` (`davService()`), `davService(options?)` (seams `parser`, `expander`, `imip`, `now`). Needs
  `sharingServiceRef` and `groupwareServiceRef` (the scheduler delivers as the system); uses `webAuthServiceRef` or
  `directoryServiceRef` (also for grantee names, the directory book and delegates' Sender addresses). HTTP mounts: `/dav` (`user`), the
  well-known paths (`none`). Health: `dav`.
- `createDavHandler`, `wellKnownMounts`, `davPrincipal`, `directoryDavAuthenticator(directory, allowInsecure, log)` (Basic through `directoryBasic`), `DAV_COMPLIANCE`, `DAV_PREFIX`,
  `WELL_KNOWN_PATHS`, path parsing, privileges, properties, the XML parser and writer, vCard selection helpers.
- `davConfigShape`, `DavConfig`.
- `createDavHandler({ sharing, … })`: the handler over a `SharingService`; options `directory` (the directory book) and
  `directoryPrincipal` (grantee names).
- `sharedPrivileges(resource, rights)`: a non-owner's DAV:current-user-privilege-set from its rights letters
  (docs/reference/sharing.md §1).
- Sharing helpers: `shareResource`, `perUserOverlay`, `directoryOverlay`, `mountName`, `proxyLevel`.

### Configuration

`dav.ini` (also read by the server's `store` service for the groupware limits and names):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `allow_insecure` (false) |
| `[limits]` | `max_resource_size` (10MB), `max_collections` (100), `max_objects_per_collection` (100000), `max_results` (5000), `max_instances` (10000) |
| `[index]` | `past` (730d), `future` (730d): the instance index window around now. A time range outside an object's window (free-busy, a VALARM time-range, the scheduling outbox) is answered by expanding its recurrence over the range, at most `max_instances` instances per event (403 `CALDAV:max-instances` past it); another user's free-busy comes from the sharing view, which stops at 10,000 and counts the event busy for the whole range |
| `[calendar]` | `default_name` (`Calendar`), `default_timezone` (empty = UTC) |
| `[addressbook]` | `default_name` (`Contacts`) |
| `[scheduling]` | `imip` (true), `inbound` (`updates`; `off`, `all`), `require_aligned` (true: the first Authentication-Results, read per RFC 8601 resinfo, has `dmarc=pass header.from=<From domain>` or `dkim=pass header.d=<From domain>`) |

`store.ini [sharing] directory_book` (true) switches the directory address book; the other `[sharing]`
keys are the store's.

### Standards

RFC 4918 (WebDAV), 5689 (extended MKCOL), 5397, 3744 (ACL properties), 6578 (sync), 6764 (discovery), 6352
(CardDAV), 7617 (Basic), 3253 §3.8 (expand-property), 5545 §3.2.18 (SENT-BY), 5322 §3.6.2 (Sender),
draft-pot-webdav-resource-sharing-04, Apple CalendarServer caldav-sharing and caldav-proxy (documents), and its `X-CALENDARSERVER-MASK-UID` in outbox free/busy requests (the event being scheduled counts as free). CalDAV (RFC 4791) and scheduling (RFC 6638) only in part; see the gaps.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/groupware`, `@haraka/auth`, `haraka` (service types).
- Used by: `haraka` (its `store` service reads `davConfigShape`), `bundle` (quickstart).

### Tests

```sh
node --test 'packages/kernel/suite/test/dav/**/*.test.ts' packages/kernel/haraka/test/dav.test.ts
node --test packages/kernel/suite/test/dav/sharing-matrix.test.ts   # the DAV rows of the sharing enforcement matrix, end to end
npm run conformance:caldavtester    # CalDAVTester CardDAV suites in a container (Docker)
node conformance/dav/caldavtester.ts --suite sharing   # its sharing, proxy and ACL-report suites
npm run conformance:radicale        # black-box differential against Radicale (Docker; --start-radicale)
node conformance/dav/server.ts --port 40080   # a DAV server for manual clients
```

`tsdav.test.ts` runs the tsdav client (discovery, list, create/update with If-Match, sync, delete). CalDAVTester
differences are listed in `conformance/dav/expected.json`, Radicale differences in
`conformance/dav/radicale-expected.json`.

### Limits and gaps

- No CalDAV REPORTs (`calendar-query`, `calendar-multiget`, `free-busy-query`) and no MKCALENDAR; no implicit
  scheduling (no iMIP service is provided).
- expand-property only on principals and proxy groups.
- Sharing: mount URL names are fixed; home-wide REPORTs skip mounts.
- The codec accepts control characters and repeated UIDs that CalDAVTester expects refused.

## ManageSieve (`src/managesieve`)

The ManageSieve server (RFC 5804): a sans-IO engine, the session and the `managesieve` service, for uploading and
activating Sieve scripts. The service (`config/services` line `haraka-suite/managesieve`) runs in the server process on one
listener, default `127.0.0.1:4190` with STARTTLS.

### What it does

- Engine: CRLF lines (bare LF accepted), atoms, 32-bit numbers, quoted strings and literals (`{n+}`, `{n}`); pairs each
  final response with the oldest unanswered command, so STARTTLS, AUTHENTICATE, UNAUTHENTICATE and LOGOUT change mode at
  the right point; STARTTLS discards pipelined bytes.
- Commands: CAPABILITY, LOGOUT, NOOP, STARTTLS, AUTHENTICATE (initial response, `*` abort, final `(SASL "…")`),
  HAVESPACE, PUTSCRIPT, LISTSCRIPTS, SETACTIVE (`""` deactivates), GETSCRIPT, DELETESCRIPT, RENAMESCRIPT, CHECKSCRIPT,
  UNAUTHENTICATE.
- Capabilities: IMPLEMENTATION, SASL (the SASL service's mechanisms for the current TLS state), SIEVE, STARTTLS,
  MAXREDIRECTS, NOTIFY `mailto`, OWNER, VERSION `1.0`, UNAUTHENTICATE.
- Script errors carry the RFC 5804 codes (NONEXISTENT, ALREADYEXISTS, ACTIVE, QUOTA/MAXSCRIPTS, QUOTA/MAXSIZE,
  BADNAME); compile errors are `NO "line N: …"`; any other failure is `NO (TRYLATER)`.
- Provides `sieveScriptStoreRef` over the mail store's METADATA when no other service has.
- `drain()` sends `BYE (TRYLATER)`; every line is logged with the connection ID.
- Publishes each session and each command with its status and time on `haraka:session:*` and `haraka:command`
  (docs/METRICS.md).

### Public API

- Service: `service` / `managesieveService` (the `ServiceFactory`). Needs `saslServiceRef`; uses
  `sieveScriptStoreRef`, else `storeServiceRef` (then provides `sieveScriptStoreRef`). Health: `managesieve` with the
  session count. `DEFAULT_LISTEN`.
- `createManageSieveHandler`, `ManageSieveSession`, `ManageSieveEngine`, `DEFAULT_ENGINE_OPTIONS`, `AUTH_IDLE_TIMER`,
  `encodeString`, `encodeLine`, `encodeResponse`.
- `managesieveConfigShape`, `ManagesieveConfig`.

### Configuration

`managesieve.ini` (applied at start):

| Key | Default |
| --- | --- |
| `[listener:managesieve]` | `host`, `port`, `tls`, `proxy_trusted`, `max_connections` (2000), `max_connections_per_ip` (100; over it `BYE (TRYLATER)`) (read by the server); default `127.0.0.1:4190`, `starttls` |
| `[main] implementation` | `Haraka` |
| `[main] max_line` | `8KB` |
| `[main] max_auth_failures` | `3` |
| `[main] auth_idle` | `30m` |
| `[main] max_pipelined` | `64` |
| `[main] max_redirects` | `4` (keep equal to the delivery runner's limit) |
| `[main] extensions` | empty = every extension `@haraka/sieve` implements |
| `[scripts] max_size` / `max_scripts` / `max_name` | `256KB` / `64` / `512` (only when this service creates the script store) |

### Standards

RFC 5804 (ManageSieve), RFC 4422 (SASL), RFC 5228 for script checks through `@haraka/sieve`.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `@haraka/sieve`, `haraka-suite/store`, `@haraka/auth`,
  `haraka` (service types).
- Used by: loaded by `haraka` through `config/services`.

### Tests

```sh
node --test 'packages/kernel/suite/test/managesieve/**/*.test.ts'
```

`suite.test.ts` boots `examples/suite`'s config, uploads a script over ManageSieve and checks delivery, vacation and
SRS redirects end to end.

### Limits and gaps

- An unauthenticated session ends 60 s after the greeting (`pre-auth`, not extended by commands).
- All literals of one command share one budget: a script's worth once authenticated, 8 KiB before
  (`PRE_AUTH_LITERAL_MAX`).
- No SASL security layers; SCRAM-SHA-1 (the RFC 5804 MUST) is offered only if `@haraka/auth` registers it.
- STARTTLS is advertised from the listener setting without checking that a certificate loads.
- No WARNINGS, REFERRAL or LANGUAGE; `max_redirects` must match the delivery runner by hand.

## MCP server (`src/mcp`)

The Model Context Protocol server: AI assistants read and organise a user's mail, calendars, contacts
and Sieve filters, and operators run the server, through MCP tools. The `mcp` service (`config/services` line
`haraka-suite/mcp`) mounts Streamable HTTP at `/mcp` on the shared listener.

### What it does

- Streamable HTTP at `/mcp`, dual-era: MCP 2026-07-28 (stateless: per-request `_meta`, `server/discover`, mirrored
  `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` headers checked against the body, Multi Round-Trip Requests) and the
  `initialize`-based revisions 2025-11-25, 2025-06-18 and 2025-03-26, served statelessly (no session ids). POST only;
  Origin checked; JSON responses.
- OAuth 2.1 resource server: 401 with `WWW-Authenticate: Bearer resource_metadata=…, scope=…`; RFC 9728 metadata at
  `/.well-known/oauth-protected-resource` and `…/mcp`; tokens from `@haraka/auth`'s authorization server, bound to
  the `/mcp` resource (RFC 8707); a tool outside the token's scopes answers 403 `insufficient_scope` naming the scope.
- User tools over the in-process JMAP method layer (`JmapServer.call`), so JMAP's access checks, quotas, state and
  push apply:

  | Scope | Tools |
  | --- | --- |
  | `mail:read` | `mail_list_accounts`, `mail_search`, `mail_get_email`, `mail_get_thread`, `mail_list_mailboxes` |
  | `mail:write` | `mail_save_draft`, `mail_update` (move, archive, read, flag), `mail_trash` |
  | `mail:send` | `mail_send` (a draft or new content; asks the user to confirm recipients and subject by elicitation when the client supports it) |
  | `calendar:read` | `calendar_list_calendars`, `calendar_list_events` (recurrences expanded), `calendar_free_busy` |
  | `calendar:write` | `calendar_create_event`, `calendar_update_event`, `calendar_delete_event` |
  | `contacts:read` / `contacts:write` | `contacts_search` / `contacts_create`, `contacts_update` |
  | `filters:write` | `filters_get`, `filters_update` (validated, then activated; a script that can send mail (`redirect`, `vacation`, mailto `notify`, `reject`, `ereject`, also in included personal scripts) also needs `mail:send`) |

  `x:write` implies `x:read`. `mail:send` is separate and unticked on the consent page.
- Sharing: the mail, calendar and contacts tools take an optional `account` (an id from
  `mail_list_accounts`: the user's own account and the shared or delegated ones in its JMAP session); JMAP's sharing
  views decide what the user sees and may do there. `mail_save_draft`/`mail_send` accept any `from`: sending as
  another account's address needs `mail:send` and a send right for it (`forbiddenFrom` otherwise).
- Operator tools (`admin` scope, granted only to principals with the operator role) over the admin HTTP API, so the
  API's own role checks and audit lines apply: `queue_stats`, `queue_list`, `queue_inspect`, `queue_retry`,
  `queue_discard`, `server_health` (readiness and key counters), `dns_doctor`, `account_list`, `account_create`,
  `account_disable`, `account_app_password`, `delivery_results` (by queue or transaction id). In process they run
  through `httpDispatchRef` with a bearer session of the caller, created and revoked per call.
- `haraka mcp`: the operator tools over stdio (newline-delimited JSON-RPC) against the running server; credentials
  from the environment (`HARAKA_TOKEN`, or `HARAKA_USER` and `HARAKA_PASSWORD` of an operator; `HARAKA_URL`
  overrides the http.ini address, which is https with http.ini `tls=true`, as the other CLI commands reach it). Audit
  lines go to stderr.
- Safety: truthful tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`); mail,
  event and contact content is returned with `contentTrust: "untrusted"` in `structuredContent` and wrapped in
  `<untrusted-data>` in the text; no tool reads mail content and sends; per-token rate limit; one audit line per call
  (`mcp call tool=… scope=… account=… client=… outcome=… ms=…`, under a `mcp-<hex>` connection id).
- Users and operators disconnect clients through `@haraka/auth`'s grants API (`/api/v1/me/oauth/grants`).

### Public API

- Service: `service` / `mcpService`, `mcpServiceFactory({ tools? })`. Uses `oauthServiceRef` (registers the `/mcp`
  resource at start), `jmapServerRef`, `httpDispatchRef` and `webAuthServiceRef`. HTTP mounts (`auth: none`; the mount checks tokens): `/mcp`,
  `/.well-known/oauth-protected-resource`. Health: `mcp`.
- `createMcpServer(options)` → `McpServer` (`handle(message, caller)`, `toolsFor(caller)`): the transport-free core.
- `createMcpHttp(options)` → `McpHttp` (`handle`, `metadata`), `decodeHeaderValue`, `MCP_PATH`,
  `RESOURCE_METADATA_PATH`.
- Tools: `mailTools(jmap, { confirmSend })`, `calendarTools`, `contactTools`, `filterTools`, `operatorTools(admin)`
  (`AdminFetch`), `summariseMetrics`; `runMcpStdio(options)`; `Tool`, `ToolContext`,
  `ToolResult`, `ToolError`, `complete`, `untrusted`, `SCOPES`, `expandScopes`, `allowScope`.
- Protocol: `MODERN_VERSIONS`, `LEGACY_VERSIONS`, `SUPPORTED_VERSIONS`, `ErrorCode`, `McpError`, `ScopeError`,
  `RateLimitError`, `parseMessage`; `validate` (the JSON Schema subset tool inputs use).
- `mcpConfigShape`, `McpConfig`, `VERSION`.

### Configuration

`mcp.ini` (restart to apply):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `enabled` (false; quickstart and the suite set true), `public_url` (the resource for a Host that is not one of the server's names; empty = each request's origin), `scopes` (all), `default_scopes` (`mail:read,mail:write,calendar:read,contacts:read`), `origins` (browser origins allowed besides the server's own), `state_secret` (empty = a new key per start) |
| `[limits]` | `calls_per_minute` (60, per token; 0 = off), `max_results` (50), `max_body_chars` (20000), `max_request` (1MB) |
| `[send]` | `confirm` (true) |

OAuth settings (issuer, token lifetimes, registration) are in `auth.ini [oauth]`.

### Standards

MCP 2026-07-28 and 2025-11-25 (Streamable HTTP, tools, elicitation, Multi Round-Trip Requests, authorization),
JSON-RPC 2.0, RFC 9728, 6750, 8707; JMAP RFC 8620, 8621, 9404, 9610, 9661, draft-ietf-jmap-calendars.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/auth`, `haraka-suite/jmap`, `@haraka/sieve` (the send check),
  `haraka` (service types), `@haraka/email-address`.
  Dev: `@modelcontextprotocol/sdk` (MIT), the reference client in the protocol tests.
- Used by: `haraka` (composed from `config/services`).

### Tests

```sh
node --test 'packages/kernel/suite/test/mcp/**/*.test.ts'
```

`server.test.ts` boots `createServer` with auth, the store, JMAP and MCP and drives it with the official SDK client:
discovery, the OAuth code flow with PKCE, tools per scope, refusals, audit lines, 2026-07-28 requests and send
confirmation. `operator.test.ts` runs the operator tools over `/mcp` (with onboard and an FS queue) and `haraka mcp`
over stdio.

### Limits and gaps

- No `subscriptions/listen`, resources or prompts; tools only.
- Legacy-era clients (2025-xx) get no send confirmation: Haraka does not send server-to-client requests on SSE
  streams; `mail:send` and the tool annotations are the guard there.
- Rate limits and redeemed confirmation state live in process memory (per server process). A process holds at most
  10,000 confirmations redeemed in the last 10 minutes; past that, a confirmation gets 429 until the oldest expires.

Details: [docs/guide/ai-assistants.md](../../../docs/guide/ai-assistants.md),
[docs/reference/mcp-threat-model.md](../../../docs/reference/mcp-threat-model.md).
