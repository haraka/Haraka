# haraka-suite

Haraka with the mailbox suite: `haraka` (the MTA) plus the store, local delivery, Sieve, the account directory, IMAP,
POP3, JMAP, CalDAV/CardDAV, ManageSieve, the webmail, the admin UI, onboarding (DNS, ACME, DKIM keys), MCP and
OpenTelemetry. It is the equivalent of a git checkout and is always released with `haraka`, at its version (docs/dev/publishing.md).
It extends `haraka` through its extension seam; `haraka` imports nothing from here.

Its parts are modules of this package, each in `src/<module>/` with a section below: the store and its drivers
(`store`, `store-sqlite`, `blob-pack`, `search-fts5`, `notify`, `groupware`), the protocols (`imap`, `pop3`, `jmap`,
`dav`, `managesieve`, `mcp`), local delivery (`deliver`), the directory and web sign-in (`auth`), onboarding
(`onboard`), client autoconfiguration (`autoconfig`), mailing lists (`lists`), retention (`retention`), the browser
apps (`webmail`, `admin-ui`, their sources in `ui/<app>/`, built into `ui-dist/<app>/`) and quickstart with the Docker
image (`bundle`).

## What it does

- `suite` (`PackageExtension`): the services `store`, `deliver`, `lists`, `bulk-events` and `bulk-inject` and the `haraka-suite/dav` factory (with the recurrence
  expander), the hook-table entries of IMAP, the store, local delivery and iMIP (`SuiteHooks`), the built-in plugins
  `junk_classify`, `imip` and `rspamd_learn`, the CLI commands below, and the shared store processes a supervisor
  (`smtp.ini nodes` > 0) starts before its workers. Each service and plugin loads its packages when the config names it.
- The `store` service (`store.ini`): mail store, blob store, search index, change notifier, groupware store and the
  sharing service (`sharingServiceRef`, also `haraka`'s `sendRightsRef`) with `store.ini [sharing]`, the file store (`filesServiceRef`, `files.ini`; see `haraka-suite/files`), its share index in
  `sharing.sqlite` on SQLite; Postgres + S3 for a cluster. It publishes `storeDriversExtensionPoint` for plugins
  (`extends: ['haraka']`) adding store drivers. With `nodes` > 0 the supervisor runs the SQLite store processes and the
  hub of the `in-process` notifier once; the workers connect to them (`startSharedStore`). `driver = memory` and
  `[processes] count = 0` are refused with `nodes` > 0.
- The `deliver` service (`deliver.ini`): the local delivery step (`haraka-suite/deliver`) with Sieve, IMAP Sieve, shared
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
- Retention (`retention.ini [main] enabled`, `haraka-suite/retention`): the `store` service passes the legal hold to the
  mail and groupware stores, mounts `/api/v1/retention` and, in the first process, schedules the retention job.

## Public API

- `createServer`, `SuiteServerOptions`, `suite`, `SuiteHooks`, `suiteHookTable`, `rspamdLearn`.
- Subpaths for the packages built on this one (`@haraka/sieve`, `@haraka/postgres`): `haraka-suite/store`,
  `haraka-suite/auth`, `haraka-suite/deliver`, `haraka-suite/groupware`, `haraka-suite/files`; `haraka-suite/config`, the shapes of the
  suite's config files (`i18nConfigShape`: `i18n.ini [main] language`, `en` or `fr-CA`). In this README `haraka-suite/<module>` names the module in `src/<module>/`; a module not listed
  here is internal.
- The `config/services` names of its services: `store`, `deliver`, `lists`, `bulk-events`, `bulk-inject`, `auth`,
  `dkim-keys`, `onboard`, `autoconfig`, `imap`, `pop3`, `jmap`, `managesieve`, `mcp`, `dav`, `webmail`, `admin-ui`.
- `haraka-suite/cli`: `run()`, the CLI with the suite.
- Bin `haraka-suite`, this CLI: `haraka`'s CLI with the suite (and `haraka`'s `haraka` bin runs it when haraka-suite is installed):

```
haraka mcp [-c <dir>] [--user <login> --password-file <file>]   MCP operator tools over stdio
haraka auth -c <dir> <command>  users, domains, aliases, passwords (a bad command opens nothing)
haraka roles ensure [-c <dir>]  the postmaster@ and abuse@ a local domain lacks
haraka blob verify|repair|rebuild <dir>
haraka store verify [--repair] [account...] [-c <dir>]   also reports accounts without a principal
haraka store orphans [--delete [--yes]] [-c <dir>]   those accounts; --delete asks, then deletes (holds kept)
haraka store retention [--dry-run] [-c <dir>]   run the retention policies now
haraka store export <login> [-c <dir>]          export a principal's mailbox to the archive store
haraka quickstart <domain>      write a working suite install (haraka-suite/bundle)
```

and every command of `haraka`, with the same `-c`, `HARAKA` and exit codes; its usage texts name the command that ran
(`haraka-suite …`). `npm i -g haraka-suite` installs the full
server as the `haraka-suite` command; `haraka` is its dependency, pinned at the same version, and npm links no bin of a
dependency in a global install. Installed globally next to it, `haraka` runs this CLI too: its bin finds a
haraka-suite in the same `node_modules`. In a project, `npx haraka` and `npx haraka-suite` both run it;
`npx haraka-suite quickstart <domain>` works without an install. haraka-suite declares no `haraka` bin: npm refuses to
link a bin that another global package owns (EEXIST), so `npm i -g haraka-suite` would fail next to an installed
`haraka`. `test/upgrade/npm-install.upgrade.ts` installs the packed tarballs in each of these ways.

## Configuration

| File                        | Keys (defaults)                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.ini [main]`          | see `haraka-suite/store`. `driver`: `sqlite`, `postgres`, `memory`; `blob`: `fs`, `pack`, `s3`, `memory`; `search`: `fts5`, `fts5-inline`, `postgres`, `none`; `notifier`: `in-process`, `postgres`; any other name: a driver a plugin registered through `storeDriversExtensionPoint`, given its own `[<name>]` section                                                                                                                                                   |
| `store.ini` driver sections | `[sqlite] dir` (`store/accounts`), `fullfsync`; `[fs] dir` (`store/blobs`); `[pack]`; `[search] dir` (`store/search`), `url` (default `[postgres] url`), `schema` (`haraka_search`), `ranking` (`tsvector`; `bm25`); `[postgres] url`, `schema` (`haraka_store`), `pool_max` (10), `channel` (`haraka_store`); `[s3] endpoint`, `bucket`, `region` (`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix`, `force_path_style` (false), `spool_dir` |
| `deliver.ini`               | `[main] concurrency` (32), `direct_local` (false), `max_in_memory` (1MB: messages up to it are held in memory and stored in one RPC; larger ones are streamed from the queue file or spool, and Sieve reads them through that stream), `max_expansion` (10000), `[srs] secret`, `[vacation] unverified` (`inherit`\|`drop`\|`send`), optional `[listener:lmtp]`                                                                                                            |
| `arc.ini [seal]`            | `enabled` (true), `domain` (unset: nothing is sealed), `authserv_id` (`config/me`), `timeout` (`20s`): the deliver service seals every alias, list and Sieve redirect copy with ARC as `domain`, signed with its first DKIM key (`haraka/mailauth` `createArcSealer`; the `[main]`/`[skip]` keys are the `arc` check's)                                                                                                                                                    |
| `files.ini`                 | file storage: `[main] enabled` (true), `[limits] max_file_size` (`2GiB`), `max_nodes` (1000000), `[trash] keep` (`30d`), `sweep_interval` (`1h`); see `haraka-suite/files`                                                                                                                                                                                                                                                                                                  |
| `i18n.ini`                  | `[main] language` (`en`; `fr-CA`): the language of pages and mail for a person who chose none and whose domain has none; read live (see `docs/guide/languages.md`) |
| `dav.ini`                   | groupware limits and default collection names (see `haraka-suite/dav`)                                                                                                                                                                                                                                                                                                                                                                                                     |
| `bulk-events.ini`           | delivery event export (see `haraka/bulk-events`); off unless `bulk-events` is in config/services and a sink is set                                                                                                                                                                                                                                                                                                                                                         |
| `bulk-inject.ini`           | HTTP injection: limits, `[store]`, `[token:<name>]` sections (see `haraka/bulk-inject`); off unless `bulk-inject` is in config/services                                                                                                                                                                                                                                                                                                                                    |
| `retention.ini`             | retention policies, legal holds, archiving, exports, tombstone trimming (see `haraka-suite/retention`); off by default                                                                                                                                                                                                                                                                                                                                                     |

## Depends on / used by

- Depends on: `haraka` (at its own version), `@haraka/sieve`, `@haraka/otel`, `haraka/mailauth`, `@haraka/smtp`,
  `@haraka/message-index`; `@haraka/postgres` when installed (an optional peer, loaded only when a config selects
  Postgres).
- Used by: installs of the full server; `@haraka/sieve` and `@haraka/postgres` import its store, auth and deliver
  modules.

## Tests

```sh
timeout 600 npm run test:file -- 'packages/kernel/suite/test/**/*.test.ts'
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
  matrix lives in the test kit (`conformance/sharing/matrix.ts`). `GroupwareView.freeBusy` reads the index inside an
  object's index window and expands its recurrence outside it (`expander`, D2's by default), at most
  `FREEBUSY_MAX_INSTANCES` instances per event; past that the event is busy for the whole range.
- Submission: `checkSubmission(sharing, actor, emails, { mailFrom, from, sender })` (SMTP submission and
  JMAP EmailSubmission), `submissionRight`, `ownsAddress`, `primaryAddress`.

### Configuration

`store.ini` (`storeConfigShape`; the server adds driver sections, see `haraka`):

| Key                                     | Default                                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main] driver`                         | `sqlite`                                                                                                                                     |
| `[main] blob`                           | `fs`                                                                                                                                         |
| `[main] search`                         | `fts5`                                                                                                                                       |
| `[main] notifier`                       | `in-process`                                                                                                                                 |
| `[main] max_message_size`               | `50MB`                                                                                                                                       |
| `[processes] count`                     | `2` (store-sqlite store processes)                                                                                                           |
| `[main] fsync`                          | `true`; `false`: store-sqlite, blob-fs and blob-pack sync nothing (docs/guide Durability)                                                    |
| `[processes] socket_dir`                | unset (`<sqlite dir>/../sockets`); each socket path must fit `sun_path` (108 bytes on Linux, 104 on macOS), else the server refuses to start |
| `[limits] page_size`                    | `500` (driver statements and STORE pages)                                                                                                    |
| `[limits] group_commit_window`          | `2ms` (store-sqlite)                                                                                                                         |
| `[defaults] mailboxes`                  | `INBOX,Sent,Drafts,Trash,Junk,Archive` (special use by name)                                                                                 |
| `[sharing] enabled`                     | `true` (false: own account only)                                                                                                             |
| `[sharing] membership_ttl`              | `60s` (group memberships a session trusts)                                                                                                   |
| `[sharing] max_grants`                  | `100` (entries per ACL)                                                                                                                      |
| `[sharing] users_may_share_with_anyone` | `false`                                                                                                                                      |
| `[sharing] freebusy`                    | `tenant` (new accounts: `anyone` reads free/busy) or `none`                                                                                  |
| `[sharing] directory_book`              | `true` (the company address book)                                                                                                            |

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

- `quota()` reports usage with `limit: null`; limits are the directory's (`haraka-suite/auth`). `StoreServiceOptions.quota`
  (the directory's STORAGE and MESSAGE limits) is enforced on append, copy and replace (`STORE_OVER_QUOTA`), for every
  caller; JMAP uploads not yet in a message are not counted.
- `AccountStore.myRights` (system opens) returns the owner's rights; protocols get checked rights from the
  sharing views.
- QRESYNC `seqMatch` is ignored.
- Tombstones are trimmed only by `haraka-suite/retention`'s `[tombstones] max_age`; unset, nothing calls `trimTombstones`.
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

| Key                      | Default          | Meaning                                                    |
| ------------------------ | ---------------- | ---------------------------------------------------------- |
| `[main] driver`          | `sqlite`         | selects this driver                                        |
| `[sqlite] dir`           | `store/accounts` | account files, relative to the install root                |
| `[sqlite] fullfsync`     | `false`          | durable past the drive cache (see above)                   |
| `[processes] count`      | `2`              | store processes; `0` runs the driver in the server process |
| `[processes] socket_dir` | `store/sockets`  | unix sockets of the store processes                        |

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

| Key                    | Default                                     |
| ---------------------- | ------------------------------------------- |
| `[main] blob`          | `fs`; set `pack` to use this driver         |
| `[pack] dir`           | `blobs-pack` (relative to the install root) |
| `[pack] segment_size`  | `64MB`                                      |
| `[pack] spool_size`    | `1MB`                                       |
| `[pack] batch_size`    | `16MB`                                      |
| `[pack] compact_below` | `0.5`                                       |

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

| Key                  | Default        | Meaning                                                                          |
| -------------------- | -------------- | -------------------------------------------------------------------------------- |
| `[main] search`      | `fts5`         | `fts5` (search process), `fts5-inline` (this process), `none` (scan stored text) |
| `[search] dir`       | `store/search` | index files, relative to the install root                                        |
| `[search] processes` | `0`            | supervisor FTS5 indexer shards (`0` matches `[processes] count`)                 |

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

| Driver                                                                       | Use                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `createInProcessNotifier()`                                                  | single process (re-exported from `haraka-suite/store`)      |
| `createIpcNotifierHub({ socketPath })` + `createIpcNotifier({ socketPath })` | one node: one process runs the hub, each process a client   |
| `createRedisNotifier({ url })`                                               | a cluster: Redis or Valkey pub/sub, one channel per account |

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

## Files (`src/files`, `src/store/files`)

Per-account folders and files. The `FileStore` contract, the name, ETag and HTTP rules every protocol shares, and the
engine behind them. The WebDAV mount is in `haraka-suite/dav`, the FileNode methods in `haraka-suite/jmap`, the Files
view in `haraka-suite/webmail`; none of them touches the tables. Guide: `docs/guide/files.md`. Reference:
`docs/reference/files.md`.

### What it does

- `FileStore` (per account: `get`, `list`, `query`, `resolve`, `walk`, `read`, `apply` of `FileOp` batches, `put`,
  locks, `changesSince`, `watch`, `usage`, `quota`) and `FilesService` (open, deleteAccount, sweep, close), provided as
  `filesServiceRef` (`files.service`). Every write is one commit with one token.
- `FilesEngine` over `FilesTables`: the tree, name uniqueness on the end state of a batch, Trash and restore, copy and
  move, depth, path and count limits, exclusive write locks, the change log. `createMemoryFilesDriver` runs it in memory; a
  persistent driver implements `FilesTables`.
- `FilesView` (`openFiles(actor, account)` of the sharing service): the same interface under the actor's rights.
  Rights on a folder are the union of the entries on it and on every folder above it, computed per call.
- `#files/http.ts`: `parseRange`, `ifRangeAllows`, `evaluateConditions`, `downloadHeaders` (the one place that sets
  `Content-Disposition: attachment`, the sandbox CSP and `nosniff` on a download).
- `#files/names.ts`: `validateName`, `validatePath`, `normalizeName` (NFC), `foldName`, `isTransientName`,
  `numberedName`.
- Blob bytes go through the blob store: a file row names a blob by its SHA-256, so copies share bytes. A write is
  refused before the commit when a digest does not match.
- `FilesService.sweep` purges Trash tops older than `files.ini [trash] keep`, then the rows waiting for purge, in
  batches of `PURGE_BATCH`.

### Public API

- `haraka-suite/files` (`#files`): the types `FileNode`, `VisibleNode`, `FileOp`, `ApplyResult`, `FileStore`,
  `FilesService`, `FilesQuota`, `FileQuery`, `FilesError` (`FILES_*` codes); the constants of `limits.ts`;
  `filesConfigShape`.
- `haraka-suite/store`: `createFilesService`, `createMemoryFilesDriver`, `FilesEngine`, `FilesTables` and its row types.
- `SharingService.openFiles` and `sharedFolders`; `FilesView`.

### Configuration

`files.ini`: `[main] enabled`, `[limits] max_file_size` and `max_nodes`, `[trash] keep` and `sweep_interval` (see
`docs/reference/generated/config.md`). The protocols have their own switches: `dav.ini [files] enabled` and
`jmap.ini [files] enabled`. A domain's **Files** switch is in the directory (`DomainInfo.files`).

### Standards

RFC 4918 and 4331 (what WebDAV needs of it), RFC 4314 rights letters, RFC 9110 (ranges and conditions),
draft-ietf-jmap-filenode-22 (rules and rights).

### Depends on / used by

- Depends on: `haraka/core`, the blob store, `store` (sharing, notifiers).
- Used by: `dav`, `jmap`, `webmail`, `mcp`, `store`.

### Tests

```sh
node --test 'packages/kernel/suite/test/files/**/*.test.ts' 'packages/kernel/suite/test/store/files-*.test.ts'
```

The contract kits `filesTablesTests`, `filesTests` and `filesViewTests` (`conformance/files`, `conformance/sharing`)
hold every driver to the same behaviour. `names.ts`, `limits.ts`, `etag.ts` and `http.ts` are on the 100% coverage
list.

### Limits and gaps

- No file versions, no dead properties, no public links, no sharing of a single file, no symbolic links.
- A legal hold keeps removed files as hidden rows; there is no export or listing of held files.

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

| Section        | Keys (defaults)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`       | `rev2` (true), `login_requires_tls` (true), `greeting` (`Haraka IMAP ready`), `jmap_url` (unset hides JMAPACCESS), `sieve_url` (unset defaults to `sieve://<hostname>` when `imapsieve` is active)                                                                                                                                                                                                                                |
| `[listener]`   | `imap` (`[::]:143`), `imaps` (`[::]:993`); `[100.64.0.1,fd7a::1]:993` binds each address; empty (`imap=`) turns it off                                                                                                                                                                                                                                                                                                                                          |
| `[namespace]`  | `other` (`Other Users`), `shared` (`Shared Folders`): RFC 2342 prefixes of other users' and shared accounts                                                                                                                                                                                                                                                                                                                       |
| `[limits]`     | `max_line` (64KB; 8KB–1MB), `max_non_sync_literal` (4096, at most 4096; applies with `LITERAL+` disabled), `append_limit` (50MB), `max_literals` (64; 1–1000), `max_nesting` (32; 1–256), `max_sequence_ranges` (10000; 1–100000), `max_search_keys` (1000; 1–10000), `max_auth_failures` (3), `sessions_per_account` (50), `sessions_per_ip` (20), `step_budget` (5ms; 1ms–1s: a FETCH yields after this or a page), `stream_threshold` (256KB; 4KB–16MB) |
| `[timeouts]`   | `pre_auth` (60s), `auth_idle` (30m, never below 30 minutes), `idle` (30m, 30m–24h: an IDLE command running this long ends with BYE)                                                                                                                                                                                                                                                                                               |
| `[extensions]` | `compress`, `condstore`, `qresync`, `sort`, `thread`, `acl`, `metadata`, `notify`, `catenate`, `multisearch`, `uidbatches` (all true); `urlauth` (false), `uidonly` (false); `disabled` (list of capabilities to hide; `LITERAL+` offers LITERAL- instead)                                                                                                                                                                        |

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
  `haraka-suite/auth`, `haraka/ban`, `haraka` (service types).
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

| Section      | Keys (defaults)                                                                                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`     | `greeting` (`Haraka POP3 ready`), `implementation` (`Haraka`; empty hides it), `hostname` (OS host name), `login_requires_tls` (true), `stls` (true), `retr_sets_seen` (true), `exclusive` (false) |
| `[listener]` | `pop3` (`[::]:110`), `pop3s` (`[::]:995`); `[100.64.0.1,fd7a::1]:995` binds each address; empty (`pop3=`) turns it off                                                                                                           |
| `[limits]`   | `max_line` (1KB), `max_auth_line` (16KB), `max_bad_commands` (10), `max_auth_failures` (3), `sessions_per_ip` (20; 0 = unlimited)                                                                  |
| `[timeouts]` | `pre_auth` (60s), `autologout` (10m; lower values are raised to 10 minutes)                                                                                                                        |

### Standards

RFC 1939 (POP3), 2449 (CAPA, RESP-CODES, PIPELINING), 2595 (STLS), 3206 (`SYS`, `AUTH` codes), 5034 (SASL), 8314
(implicit TLS).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `haraka-suite/store`, `haraka-suite/auth`, `haraka/ban`,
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
  `queueStoreRef`, Bcc stripped, after the MTA's body filters through `submissionFilterRef`: the `footer` plugin; the
  copy in Sent stays as stored), VacationResponse. State strings are the store's change-log MODSEQ.
- Part headers come from the message index, which keeps a bounded set per message (`@haraka/message-index`, header
  budget). A field it left out of a non-root part reads as absent: missing from EmailBodyPart `headers`, null in
  `header:*`. Nothing in the response marks it; the full header is in the email blob (`blobId`, `/jmap/download`).
- Delayed send and Undo Send: RFC 4865 `HOLDFOR`/`HOLDUNTIL` on the queue's `holdUntil`, up to 30 days.
- MDN/send and MDN/parse (RFC 9007).
- Push: EventSource at `/jmap/eventsource` (types, closeafter, ping), WebSocket at `/jmap/ws` (RFC 8887, with push
  enable/disable), PushSubscription with Web Push (RFC 8030), message encryption (RFC 8291) and VAPID (RFC 8292),
  all on `node:crypto`. An open EventSource or WebSocket re-authenticates its request when `haraka-suite/auth` reports a
  credential change of its principal and every `recheckMs` (60 s); when that fails the stream ends (WebSocket close
  1008). A push endpoint gets one StateChange per change: a new PushSubscription replaces the account's one with the
  same `url`, subscriptions sharing a `url` are sent the union of their types, and a gone endpoint drops them all.
  EmailDelivery (RFC 8621 §1.5) moves only for mail delivered to the Inbox; mail filed elsewhere (Sieve `fileinto`,
  Junk) moves Email alone.
- Blobs: `/jmap/upload`, `/jmap/download` with per-account access checks; Blob/upload, Blob/get, Blob/lookup
  (RFC 9404).
- Quota/get, /changes, /query (RFC 9425).
- SieveScript get/set/query/validate (RFC 9661) from `@haraka/sieve`.
- Contacts (RFC 9610): AddressBook and ContactCard on the groupware store (vCard 4.0 objects, shared with CardDAV).
- Calendars (draft-ietf-jmap-calendars-35, `[calendars] enabled`): Calendar, CalendarEvent (get, changes, set, copy,
  query, queryChanges, parse), ParticipantIdentity, CalendarEventNotification; events are stored as iCalendar, shared
  with CalDAV. A participant's `scheduleStatus` (SCHEDULE-STATUS) is server-set: a client's is ignored.
- Authentication: `haraka-suite/auth`'s web session verifier (cookie, Bearer, OIDC, Basic with app passwords) when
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
- Webmail (vendor `https://harakamail.com/jmap/webmail`, own account): the `WebmailSettings` singleton
  (`remoteImages` `ask`|`always`|`known`, `remoteImageSenders`, `language` `''` for automatic, `en` or `fr-CA`), get/set/changes and pushed like VacationResponse;
  `ImageProxy/sign {urls}` answers each URL's path on the webmail's image proxy (`serverUnavailable` without
  `haraka-suite/webmail`; `rateLimited` with `retryAfter` past 600 URLs a minute per user). The session capability
  lists `authservIds`: whose topmost Authentication-Results field the webmail trusts; and `defaultLanguage`: the user's
  domain language, else `i18n.ini [main] language`, which the webmail uses after the browser's own languages.
- EmailSubmission (RFC 8601 §5, as SMTP submission): in the queued copy any Authentication-Results field claiming
  this server's authserv-id becomes Original-Authentication-Results, and this server's own goes on top,
  `<id>; auth=pass`.
- DKIM: EmailSubmission (webmail, MCP `mail_send`, delayed send), MDN/send and the Sieve vacation responses and
  notifications are signed with every `dkimKeyStoreRef` key of the From domain (the `dkim-keys` service), after the
  body filters and the Authentication-Results field, as `dkim_sign` signs SMTP submission. A From domain without a key
  goes unsigned (logged at debug); a message carrying a signature for that domain is not signed again. Sieve redirects
  keep the author's signatures and are sealed (`arc.ini [seal]`).
- Writes into another user's account (IMAP APPEND and COPY, Email/import, /set create and /copy into a shared mailbox;
  not Sieve delivery) rename the Authentication-Results fields claiming this server's authserv-id to
  Original-Authentication-Results (`SharingServiceOptions.othersWrite`); one's own account keeps them.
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
  users), `principals` (the directory for Principal/\*; required with `sharing`), `shareWithAnyone`, `directoryBook`.
- `usersDirectory`, `principalIdOf`, `jmapUserOf`: the standalone directory of authenticated users and id helpers.
- Authenticators: `anyOf`, `directoryAuthenticator(directory, log)` (Basic through `haraka-suite/auth`'s `directoryBasic`),
  `tokenAuthenticator`, `webAuthenticator`,
  `principalFromDirectory`.
- Submission routing: `defaultRoute`, `directoryRoute`.
- `jmapConfigShape`, `JmapConfig`, `VACATION_DEFAULT`, `METADATA_ROOT`, and the protocol and error types.
- Sharing surface (`sharing.ts`, docs/reference/sharing.md §5.2): `JMAP_SHARING_CAPABILITIES`,
  `JMAP_SHARING_METHODS`, `PrincipalObject`, `ShareNotificationObject`, `MailboxRights`, `AddressBookRights`,
  `jmapPrincipalId`, `granteeOfJmapId`, `principalType`.

### Configuration

`jmap.ini`:

| Section       | Keys (defaults)                                                                                                                                                                                                                                                                                           |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`      | `public_url` (the session's URLs for a Host that is not one of the server's names; empty: from each request), `hostname` (`localhost`, for generated Message-IDs), `allow_insecure` (false)                                                                                                               |
| `[limits]`    | `max_size_upload` (50MB), `max_concurrent_upload` (4), `max_size_request` (10MB), `max_concurrent_requests` (4), `max_calls_in_request` (32), `max_objects_in_get` (500), `max_objects_in_set` (500), `account_idle` (10m)                                                                                |
| `[calendars]` | `enabled` (true; needs the groupware service)                                                                                                                                                                                                                                                             |
| `[push]`      | `max_ping` (300 s), `max_subscription_age` (7d), `vapid_public_key`, `vapid_private_key` (empty: the pair in the install's `data/vapid.json`, made at first start), `vapid_subject` (empty: `mailto:postmaster@<me>`; Apple's push service refuses a localhost contact), `allow_http_push` (false), `allow` (CIDRs a push endpoint may resolve to although not public; empty: public addresses only) |

### Standards

RFC 8620 (JMAP core), 8621 (mail), 9670 (sharing), draft-ietf-jmap-mail-sharing-03, 8887 (WebSocket), 9404 (blobs), 9425 (quotas), 9007 (MDN), 9661 (Sieve), 9610
(contacts), 9553 (JSContact), draft-ietf-jmap-calendars-35, RFC 8030, 8291, 8292 and 9749 (Web Push and VAPID),
4865 (FUTURERELEASE parameters), 7807 (problem details).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/store`, `@haraka/message-index`, `haraka/queue`,
  `@haraka/sieve`, `haraka-suite/groupware`, `haraka-suite/auth`, `haraka` (service types); `@haraka/email-address`.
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
- Authentication through `haraka-suite/auth`'s web verifier (Basic with app passwords, Bearer, the webmail cookie), else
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

| Section         | Keys (defaults)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`        | `allow_insecure` (false)                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `[limits]`      | `max_resource_size` (10MB), `max_collections` (100), `max_objects_per_collection` (100000), `max_results` (5000), `max_instances` (10000)                                                                                                                                                                                                                                                                                                 |
| `[index]`       | `past` (730d), `future` (730d): the instance index window around now. A time range outside an object's window (free-busy, a VALARM time-range, the scheduling outbox) is answered by expanding its recurrence over the range, at most `max_instances` instances per event (403 `CALDAV:max-instances` past it); another user's free-busy comes from the sharing view, which stops at 10,000 and counts the event busy for the whole range |
| `[calendar]`    | `default_name` (`Calendar`), `default_timezone` (empty = UTC)                                                                                                                                                                                                                                                                                                                                                                             |
| `[addressbook]` | `default_name` (`Contacts`)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `[scheduling]`  | `imip` (true), `inbound` (`updates`; `off`, `all`), `require_aligned` (true: the first Authentication-Results, written by this server or the lists.ini `trusted_authserv_id` front MTA and read per RFC 8601 resinfo, has `dmarc=pass header.from=<From domain>` or `dkim=pass header.d=<From domain>`)                                                                                                                                                                                                               |

`store.ini [sharing] directory_book` (true) switches the directory address book; the other `[sharing]`
keys are the store's.

### Standards

RFC 4918 (WebDAV), 5689 (extended MKCOL), 5397, 3744 (ACL properties), 6578 (sync), 6764 (discovery), 6352
(CardDAV), 7617 (Basic), 3253 §3.8 (expand-property), 5545 §3.2.18 (SENT-BY), 5322 §3.6.2 (Sender),
draft-pot-webdav-resource-sharing-04, Apple CalendarServer caldav-sharing and caldav-proxy (documents), and its `X-CALENDARSERVER-MASK-UID` in outbox free/busy requests (the event being scheduled counts as free). CalDAV (RFC 4791) and scheduling (RFC 6638) only in part; see the gaps.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/groupware`, `haraka-suite/auth`, `haraka` (service types).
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

| Key                                               | Default                                                                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[listener:managesieve]`                          | `host`, `port`, `tls`, `proxy_trusted`, `max_connections` (2000), `max_connections_per_ip` (100; over it `BYE (TRYLATER)`) (read by the server); default `127.0.0.1:4190`, `starttls` |
| `[main] implementation`                           | `Haraka`                                                                                                                                                                              |
| `[main] max_line`                                 | `8KB`                                                                                                                                                                                 |
| `[main] max_auth_failures`                        | `3`                                                                                                                                                                                   |
| `[main] max_bad_commands`                         | `10`                                                                                                                                                                                  |
| `[main] pre_auth`                                 | `60s`                                                                                                                                                                                 |
| `[main] auth_idle`                                | `30m`                                                                                                                                                                                 |
| `[main] max_pipelined`                            | `64`                                                                                                                                                                                  |
| `[main] max_redirects`                            | `4` (keep equal to the delivery runner's limit)                                                                                                                                       |
| `[main] extensions`                               | empty = every extension `@haraka/sieve` implements                                                                                                                                    |
| `[scripts] max_size` / `max_scripts` / `max_name` | `256KB` / `64` / `512` (only when this service creates the script store)                                                                                                              |

### Standards

RFC 5804 (ManageSieve), RFC 4422 (SASL), RFC 5228 for script checks through `@haraka/sieve`.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `@haraka/sieve`, `haraka-suite/store`, `haraka-suite/auth`,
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
- No SASL security layers; SCRAM-SHA-1 (the RFC 5804 MUST) is offered only if `haraka-suite/auth` registers it.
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
  `/.well-known/oauth-protected-resource` and `…/mcp`; tokens from `haraka-suite/auth`'s authorization server, bound to
  the `/mcp` resource (RFC 8707); a tool outside the token's scopes answers 403 `insufficient_scope` naming the scope.
  The metadata's `resource_name` and the OAuth consent page name the server `<host> mail` on one of its own host
  names (config/me, a certificate's, a local mail domain), else `Haraka MCP`; `resource` and `authorization_servers`
  stay as they were (the request's own origin, else `public_url`).
- User tools over the in-process JMAP method layer (`JmapServer.call`), so JMAP's access checks, quotas, state and
  push apply:

  | Scope                              | Tools                                                                                                                                                                                                             |
  | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `mail:read`                        | `mail_list_accounts`, `mail_search`, `mail_get_email`, `mail_get_thread`, `mail_list_mailboxes`                                                                                                                   |
  | `mail:write`                       | `mail_save_draft`, `mail_update` (move, archive, read, flag), `mail_trash`                                                                                                                                        |
  | `mail:send`                        | `mail_send` (a draft or new content; asks the user to confirm recipients and subject by elicitation when the client supports it)                                                                                  |
  | `calendar:read`                    | `calendar_list_calendars`, `calendar_list_events` (recurrences expanded), `calendar_free_busy`                                                                                                                    |
  | `calendar:write`                   | `calendar_create_event`, `calendar_update_event`, `calendar_delete_event`                                                                                                                                         |
  | `contacts:read` / `contacts:write` | `contacts_search` / `contacts_create`, `contacts_update`                                                                                                                                                          |
  | `files:read`                       | `files_list`, `files_get` (details and path), `files_read` (UTF-8 text up to `max_body_chars`; a binary file answers `contentOmitted: "binary"`)                                                                  |
  | `files:write`                      | `files_write` (a text file; `overwrite` moves the old one to Trash first), `files_trash` (a sharee's goes to the owner's Trash)                                                                                  |
  | `filters:write`                    | `filters_get`, `filters_update` (validated, then activated; a script that can send mail (`redirect`, `vacation`, mailto `notify`, `reject`, `ereject`, also in included personal scripts) also needs `mail:send`) |

  `x:write` implies `x:read`. `mail:send`, `files:read` and `files:write` are unticked on the consent page. File tools
  offer no sharing, rename, move, permanent delete or binary download. File names and text are returned as untrusted.

- Sharing: the mail, calendar, contacts and files tools take an optional `account` (an id from
  `mail_list_accounts`: the user's own account and the shared or delegated ones in its JMAP session); JMAP's sharing
  views decide what the user sees and may do there. `mail_save_draft`/`mail_send` accept any `from`: sending as
  another account's address needs `mail:send` and a send right for it (`forbiddenFrom` otherwise).
- Operator tools (`admin` scope, granted only to principals with the operator role) over the admin HTTP API, so the
  API's own role checks and audit lines apply: `queue_stats`, `queue_list`, `queue_inspect`, `queue_retry`,
  `queue_discard`, `server_health` (readiness and key counters), `dns_doctor`, `account_list`, `account_create`,
  `account_disable`, `account_app_password`, `delivery_results` (by queue or transaction id). In process they run
  through `httpDispatchRef` with a bearer session of the caller, created and revoked per call. The session carries
  the caller's sign-in time, and an OAuth token is never a recent sign-in: a change to the caller's own credentials
  (`account_app_password` on its own account) answers `reauth-required`; another principal's stays the operator's
  right.
- `haraka mcp`: the operator tools over stdio (newline-delimited JSON-RPC) against the running server; credentials
  from `--user` and `--password-file` (they survive `sudo -u haraka`) or the environment (`HARAKA_TOKEN`, or
  `HARAKA_USER` and `HARAKA_PASSWORD` of an operator; `HARAKA_URL`
  overrides the http.ini address, which is https with http.ini `tls=true`, as the other CLI commands reach it). Audit
  lines go to stderr. Signed in with a password it counts as the CLI: a change to its own credentials signs the
  session in again with that password (`POST /auth/reauth`); a `HARAKA_TOKEN` alone cannot.
- Safety: truthful tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`); mail,
  event and contact content is returned with `contentTrust: "untrusted"` in `structuredContent` and wrapped in
  `<untrusted-data>` in the text; no tool reads mail content and sends; per-token rate limit; one audit line per call
  (`mcp call tool=… scope=… account=… client=… outcome=… ms=…`, under a `mcp-<hex>` connection id).
- The consent page asks how much history the client may see (7, 30, 90 days, a year, everything; 90 preselected);
  the grant's `historyDays` becomes `Caller.historyDays`, and tools whose `Tool.history` is set enforce it per call
  through `Jmap.since`: mail by date received, events by end date, files by `created` or `modified` (folders stay listed by
  name, and a connection with a limit cannot trash a folder). Callers without it (stdio, grants made before the page asked) are unlimited.
- Users and operators disconnect clients through `haraka-suite/auth`'s grants API (`/api/v1/me/oauth/grants`).

### Public API

- Service: `service` / `mcpService`, `mcpServiceFactory({ tools? })`, `inProcessOperatorTools(services)`. Uses `oauthServiceRef` (registers the `/mcp`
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

| Section    | Keys (defaults)                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`   | `enabled` (false; quickstart and the suite set true), `public_url` (the resource for a Host that is not one of the server's names; empty = each request's origin), `scopes` (all), `default_scopes` (`mail:read,mail:write,calendar:read,contacts:read`), `origins` (browser origins allowed besides the server's own), `state_secret` (empty = a new key per start) |
| `[limits]` | `calls_per_minute` (60, per token; 0 = off), `max_results` (50), `max_body_chars` (20000), `max_request` (1MB)                                                                                                                                                                                                                                                       |
| `[send]`   | `confirm` (true)                                                                                                                                                                                                                                                                                                                                                     |

OAuth settings (issuer, token lifetimes, registration) are in `auth.ini [oauth]`.

### Standards

MCP 2026-07-28 and 2025-11-25 (Streamable HTTP, tools, elicitation, Multi Round-Trip Requests, authorization),
JSON-RPC 2.0, RFC 9728, 6750, 8707; JMAP RFC 8620, 8621, 9404, 9610, 9661, draft-ietf-jmap-calendars.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/auth`, `haraka-suite/jmap`, `@haraka/sieve` (the send check),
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

## Local delivery (`src/deliver`)

The local delivery step: queue items of class `local` go through resolve → per-account fork → Sieve → classify →
[encrypt] → store. The built-in `deliver` service (in `haraka`; `config/services` line `deliver`) runs the worker in
the server process and, when configured, an LMTP listener for an external MTA.

### What it does

- Resolve, per queue recipient and recursively: directory lookup → subaddress (`user+detail@`) → domain alias →
  `deliver_resolve` plugins → domain catch-all → unknown (550 5.1.1). Groups expand to members; aliases, lists and
  forwards resolve one hop deeper; loops and already-visited targets are skipped, depth over 10 or fan-out over 1000 is 550 5.4.6; directory errors defer (451
  4.4.3).
- One copy per account per item.
- Mailing lists: with the `lists` option (`MailingLists`, provided as `mailingListsRef` by the `lists` service), a list
  principal the service knows takes the message whole (`receive`, with the subaddress as `detail`: `team+subscribe@`, or the command of `team-subscribe@`)
  instead of expanding to its members; other lists and groups expand as before, and refuse a command address
  (`team-subscribe@`), at RCPT TO too. A failing `receive` defers (451
  4.3.0), and the SMTP-time check never refuses a mailing list.
- Sieve: the account's active script through the `SieveRunner` seam (no script = keep; a runner error = implicit
  keep), then the `deliver_sieve` transform. Actions keep, fileinto (`:create`, `:specialuse`, flags), discard,
  redirect (through the `forward` seam), reject/ereject (550 5.7.1), and editheader edits. With the `shared` option,
  fileinto `Other Users/<owner>/<folder>` or `Shared Folders/<account>/<folder>` (the IMAP namespaces) posts into that
  account through the script owner's `MailView` and needs `p` there; without it, or when the target is full or
  missing, the message is kept. Such names never create a mailbox. Sieve `:user` and `:detail` (RFC 5233) of the
  recipient are its resolved base and detail (`SieveInput.subaddress`: the domain's separators, longest match); header
  addresses in the recipient's domain split at its separators, others at `+`.
- Classify: the `deliver_classify` hook decides (Inbox, Junk or another mailbox, reject, tempfail, discard); without a
  decision a spam verdict in the notes (`spam`, SpamAssassin, Rspamd) files the copy in Junk (`\Junk`, else `Junk`,
  created if missing).
- Store: creates the account on first delivery, checks the principal's quota (552 5.2.2), runs `deliver_encrypt` (the
  place for encryption at rest per user, e.g. a PGP or S/MIME plugin; none is built in),
  and uses `AccountStore.appendRaw` (one binary RPC) for a message held in memory, falling back to `blobWriter` +
  `append`. Caches open account handles and mailbox lists per worker (invalidated immediately on mailbox
  `ChangeBeacon`s; released by `close()`). Store errors map to 552 5.2.2, 552 5.3.4 or 550 5.7.1; anything else
  defers 451 4.3.0.
- Memory: a message up to `max_in_memory` is held in memory (`chunks`) and takes the `appendRaw` path. A larger one is
  re-read from its source for each pass that needs it (the MIME index, Sieve `body()`, `deliver_encrypt` and the blob
  write, redirects): the queue file through `queue.body(id)`, the SMTP session's body (`direct_local`), or LMTP-in's
  spool. A stream that cannot be re-read is first copied to the encrypted spool (`connection.ini spool_dir`). So
  the worker's memory per delivery stays bounded whatever the message size; the Sieve interpreter itself still reads
  the whole message (`SieveMessage`).
- Worker (`startLocalDelivery`): leases `local` destinations, wakes on `onReady` and one timer (never polls), maps
  outcomes to `delivered`/`bounced`/`deferred`, retries on `LOCAL_RETRY_SCHEDULE`, bounces 550 5.4.7 past it.
  `report` gets the attempt's final recipients before the queue records them; the server's `deliver` service passes
  the outbound DSN reporter, so bounces (and NOTIFY=SUCCESS notices) reach the sender (RFC 5321 §6.1, RFC 3464).
- Refusal before acceptance (`DeliverService.refusal`, provided to the SMTP session as `recipientCheckRef`): what
  delivery would certainly refuse, found without side effects. At RCPT (no message): a disabled mailbox, an alias
  loop, a mailbox at its message limit or with no byte left (552 5.2.2). At end of DATA (with the message): the size
  against the quota and the account's Sieve `reject`/`ereject` (550 5.7.1 with the reason when it is printable ASCII,
  RFC 5429 §2.1.1); the session hands over its body as `open()` (in memory or spooled), which the check reads once
  for the index and once for the script, never buffering a copy. An address reaching several accounts is refused only
  when all refuse; forwards, unknown branches and `deliver_resolve` plugins (they need a queue item) mean no refusal.
- Unverified senders: `senderAuth`, `senderVerified` and `mayReply` decide from the queue item's
  `sender_auth` note; with `unverified = drop` (the option, default) the Sieve run gets `autoReply: false`, so no
  vacation response goes to an unverified sender.
- LMTP-in (`createLmtpHandler`): an RFC 2033 listener straight into the delivery step, one reply per recipient,
  nothing queued. A message past `max_in_memory` is spooled (encrypted, unlinked; connection.ini `spool_dir`) as it
  arrives, as the SMTP session does past `spool_after`: while more than 1 MiB waits for the disk the listener stops
  reading, and a spool that cannot be written answers 452 4.3.1 per recipient. Delivery then re-reads it from the
  spool. As on SMTP, Authentication-Results fields claiming this server's authserv-id become
  Original-Authentication-Results (RFC 8601 §5), unless lists.ini `trusted_authserv_id` is that id.
- LMTP-out (`createLmtpStoreTransport`): an `OutboundTransport` handing mail to an external store over LMTP.
- Log lines carry `queue_id`, `trace_id`, `txn_id`, `tenant` and `account`; `haraka:delivery:start`/`end` diagnostics
  channels mark each delivery, the end one with every recipient's outcome and the timings (docs/METRICS.md).
- Event export: `haraka:delivery:local` (`LocalRecipientsEnded` of `haraka/queue`, for `haraka/bulk-events`)
  carries the recipients of one outcome once it is final, with the item, attempt and Message-ID: `delivered` (with
  the account and mailbox of a stored copy) from every delivery, `bounced`, `deferred` and `expired` from the queue
  worker once it recorded the attempt, `bounced` and `deferred` from LMTP-in once it answered. Nothing is read or
  built without a subscriber.

### Public API

- `createDeliverService(options)` → `DeliverService` (`deliver(item, body, signal)`, `refusal({ rcpt, message, log,
signal })`); options include `directory`, `store`, `log`, `kernel`, `sieve`, `forward`, `lists`, `junk`, `shared`,
  `unverified` (`() => 'drop' | 'send'`, default `drop`), `maxInMemory` (bytes, default 1 MiB) and `spoolDir`.
- It provides `haraka/queue`'s `recipientCheckRef` and `directDeliverRef` and reads a message from its
  `MessageSource` and `PendingMessage`: the SMTP session's side of local delivery lives in the MTA.
- `SieveInput.body()` and `ForwardRequest.body()` may return a promise: a large message is opened from its source.
- `junk_classify` plugin (`junkClassify`, `deliver_classify`): files a message `haraka/queue`'s `junkNote` marks in
  the note's mailbox.
- `sharedFolders({ sharing, directory, namespaces? })` → `SharedFolders` (`target(principal, name)`: a `PostTarget`,
  `personal`, or null).
- `startLocalDelivery({ queue, deliver, log, concurrency?, leaseMs?, retrySchedule?, classes?, report?, onAttemptEnd? })`,
  `LOCAL_RETRY_SCHEDULE`.
- `createLmtpHandler({ deliver, me, maxMessageBytes?, maxInMemory?, spoolDir?, checkRcpt? })`,
  `createLmtpStoreTransport({ target, me, name? })`.
- `deliverHookTable`, `localDeliveryContext`, `toAddress`, `splitDetail`, `junkReason`.
- Types: `DeliverHooks` (`deliver_resolve`, `deliver_sieve`, `deliver_classify`, `deliver_encrypt`,
  `delivered_local`), `SieveRunner`, `SieveAction`, `SieveInput`, `Classification`, `RecipientOutcome`,
  `LocalRecipient`, `LmtpStoreTarget`, `ForwardRequest`.

### Configuration

`deliver.ini`, read by the server's `deliver` service:

| Key                     | Default   | Meaning                                                                                                                                                                                                                                                                       |
| ----------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main] concurrency`    | `32`      | local deliveries in flight per process; each holds up to `max_in_memory` bytes of its message                                                                                                                                                                                 |
| `[main] direct_local`   | `false`   | deliver local-only non-relaying SMTP mail straight to the store at end of DATA instead of writing a queue file first; falls back to the queue on deferral or transient errors                                                                                                 |
| `[main] max_in_memory`  | `1MB`     | messages up to this size are held in memory and stored through `appendRaw`; larger ones are re-read for each pass and streamed to the store (`blobWriter`), so memory stays bounded. LMTP-in keeps the same amount in memory and spools the rest (connection.ini `spool_dir`) |
| `[main] max_expansion`  | `10000`   | addresses and principals one recipient may expand to through aliases, lists and groups; more refuses it with 550 5.4.6. Each address counts once                                                                                                                              |
| `[srs] secret`          | unset     | SRS for Sieve redirects and forwards; unset keeps the original sender                                                                                                                                                                                                         |
| `[vacation] unverified` | `inherit` | vacation replies to unverified senders: `inherit` (follows `outbound.ini [dsn] unverified`, default `drop`), `drop`, or `send`                                                                                                                                                |
| `[listener:lmtp]`       | absent    | when present, LMTP-in listens there; past smtp.ini `max_recipients` a RCPT gets 452 4.5.3                                                                                                                                                                                     |

### Standards

RFC 2033 (LMTP), 5228 (Sieve actions), 5233 (subaddress), 5490 and 8579 (`:create`, `:specialuse`), 3463, 3464 (DSN
fields), 6154 (`\Junk`).

### Depends on / used by

- Depends on: `haraka/core` (and `haraka/core/spool`, the encrypted body spool), `haraka-suite/auth`, `haraka-suite/store`,
  `haraka/queue`, `@haraka/smtp`, `haraka/wire`, `@haraka/message-index`, the IMAP namespace (`src/imap/namespace.ts`, mailbox names
  of other accounts).
- Used by: `haraka` (the `deliver` service and `DeliverHooks`), `sieve` (implements its seams), `mailauth` (Junk
  classification).

### Tests

```sh
node --test 'packages/kernel/suite/test/deliver/**/*.test.ts'
```

### Limits and gaps

- Any deferred branch defers the whole queue recipient (at-least-once).
- Local DSNs need the `outbound` service in config/services; without it the `deliver` service warns at start and
  sends none. No delay notices for local deferrals.
- An attempt whose outcome cannot be recorded is retried on the next wake-up after its lease expires (no timer).
- The check before acceptance skips `deliver_resolve`, `deliver_sieve` and `deliver_classify` plugins: delivery may
  still refuse what the check accepted (its DSN then follows the backscatter rule).
- LMTP-out has no TLS and no connection reuse; LMTP-in has no STARTTLS or AUTH (run it on a private socket).

## Auth: SASL service, directory, web sessions (`src/auth`)

Authentication and the account directory: the SASL service every protocol uses, the directory (SQLite, Postgres or
read-only LDAP), web sessions, passkeys and the directory admin API. The `auth` service (`config/services` line
`haraka-suite/auth`) runs in the server process and provides its services by ref. The SASL engine, password hashing and
the directory interface live in `haraka/sasl`, which this package re-exports.

### What it does

- SASL mechanisms PLAIN, LOGIN, SCRAM-SHA-256, SCRAM-SHA-256-PLUS (`tls-exporter`, `tls-server-end-point`),
  OAUTHBEARER, XOAUTH2, CRAM-MD5 (off unless `cram_md5`), EXTERNAL (verified TLS client certificates only).
- One `Authenticator` for every protocol: ban throttle, disabled principals, app-password scopes, the TOTP rule
  (accounts with TOTP use app passwords for IMAP/SMTP/POP3), authzid (same principal only, unless `impersonation`), failure sinks. A login,
  password or authzid with a control character (RFC 4013 §2.3: C0, DEL) fails as `malformed` with every
  mechanism and protocol, counted against the IP.
  No mechanism is offered before TLS (SMTP STARTTLS, IMAP STARTTLS, POP3 STLS) unless `plaintext_without_tls`.
- Passwords: scrypt PHC strings (`$scrypt$ln=15,r=8,p=1$…`), OpaqueString normalisation, rehash on new parameters;
  setting a password also stores SCRAM-SHA-256 keys.
- Directory: principals (individual, group, list, shared, resource), domains (local, relay, alias, catch-all),
  aliases, RFC 5233 subaddressing (each local domain's separators, else auth.ini's; the longest existing base wins: with `+-`, `mary-jane+news@` is `mary-jane@`), list command addresses (`team-subscribe@` is list `team@`, see `haraka-suite/lists`), tenants, quotas, roles, app passwords, TOTP secrets (sealed with AES-256-GCM when
  `secret_key` is set), SCRAM keys. SQLite and Postgres share one SQL schema and implementation.
- Role addresses: a local domain created by any path (quickstart, the admin UI and `PUT /directory/domains/:name`,
  `haraka auth domain add`, `[bootstrap]`) gets `postmaster@` (RFC 5321 §4.5.1) and `abuse@` (RFC 2142) as aliases of
  its first admin (a `tenant-admin` of its tenant, else the first `operator`), made once: an address that already has
  a destination is never replaced, and one an admin deletes or repoints stays as it is. `haraka roles ensure` adds the
  missing ones to every local domain (LDAP: read-only, skipped); `DELETE /directory/domains/:name` takes them with it.
- Sharing (docs/reference/sharing.md §2): `directoryPrincipals(directory)` is the `PrincipalResolver` the store's
  `SharingService` reads (ids, accounts, logins, addresses and aliases, `$group`, transitive groups 8 deep, a
  tenant's principals); shared principals (support@) never authenticate, with any mechanism. Admin API
  `/api/v1/accounts/:account/shares[/:grantee]` and `/sharing-settings` manage account shares (owners, admins).
- Read-only LDAP directory (users, groups, addresses), routable beside the internal directory by domain
  (`routedDirectory`). Its domains take auth.ini `separators`.
- OIDC: verifies JWTs from one issuer (discovery, JWKS, `iss`/`aud`/`exp`, scope) for OAUTHBEARER, XOAUTH2 and
  Bearer requests.
- Web sessions at `/auth` (`login`, `token`, `logout`, `session`, `password`, `reauth`, `sign-out-everywhere`,
  `totp/*`, `webauthn/*`): cookie, Bearer and Basic, CSRF checks (also on cookie WebSocket handshakes), idle and
  absolute lifetimes. Basic needs the client's IP and TLS, or a loopback peer.
- Adding or removing a passkey, turning TOTP on or off and creating an app password need a sign-in in the last 5
  minutes (`403 reauth-required`; `POST /auth/reauth` with the password, and the TOTP code when enrolled, renews it),
  so a borrowed session cannot plant a credential that outlives a password reset. `Credentials` (`setPassword`,
  `setTotp`, `createAppPassword`, `addPasskey`, `revoke`) applies it to every change of the actor's own credentials,
  whatever the route (`/auth`, `/me`, `/directory/principals/<own id>`): a request with the current password, or a
  TOTP or passkey enrolment a recent sign-in started, needs none. Another principal's credentials need none either.
- Credential changes: every one (password set or reset, TOTP enrolled or removed, passkey or app password revoked,
  account disabled or deleted, sign out everywhere; admin API, `/auth` and CLI) goes through
  `Credentials.changed(principal, change, { keep, revokeAppPasswords })`. It starts a new credential generation: web
  sessions (except the one that made the change), OAuth grants and password or token logins made before end; app
  passwords and passkeys stay, and revoking an app password ends only what it opened. A password change mails the
  account a notice (its first address, through the queue, DKIM-signed when the `dkim` service runs). Sign out everywhere also revokes every app password, and
  so does a password change with `revokeAppPasswords: true` (`POST /auth/password`, `PUT
/api/v1/directory/principals/:id/password`) or `user passwd --revoke-app-passwords`; the log line records
  `app-passwords=kept|revoked` for every password change.
  `Authenticator.current(identity)` / `SaslService.holds(identity)` tell whether a login still holds; IMAP and JMAP
  push channels ask on each change (`credentialEventsRef`, in process) and every 60 s.
- LDAP: an unknown login makes the LDAP server do what a wrong password does (the same searches, then a bind on a
  fresh connection for a non-existent DN).
- `WebAuth.verifyRequest(request, info, signal, { appPasswords })`: app passwords, and tokens made from them, are
  accepted only with `appPasswords: true` (JMAP, DAV); every other route refuses them (403 `app-password-not-allowed`).
- Passkeys (WebAuthn): registration (discoverable credentials) and passwordless sign-in without a username;
  CBOR/COSE/assertion checks on `node:crypto` (ES256, EdDSA, RS256).
- Admin API: `/api/v1/directory/*` (incl. `POST principals/:id/sign-out-everywhere`), `/api/v1/me/*`,
  `/api/v1/bans/*` with operator, tenant and user scopes; every
  change is logged under `[admin]`. A tenant admin writes only its tenant's addresses (incl. `*@domain`), logins in
  address form and members. The directory refuses a login equal to another principal's address and the reverse.
  `POST principals` creates the new principal's account in the store with the default mailboxes. `DELETE
principals/:id` first deletes its store data (`SharingService.deletePrincipal`: mail, search index, Sieve scripts,
  calendars, contacts, shares both ways); a legal hold answers `409 conflict` and keeps the principal, and a routed
  LDAP principal `405 read-only-directory`.
- OAuth 2.1 authorization server for Haraka's own resources (the MCP endpoint): RFC 8414 metadata at
  `/.well-known/oauth-authorization-server`, `/oauth/authorize` (sign-in with the web session, consent page; both name
  the server `<host> mail` on one of its own host names, else by the resource's name),
  `/oauth/token` (code with PKCE S256 only, refresh tokens rotated; a replayed code or refresh token ends the grant),
  `/oauth/register` (RFC 7591, 20 per address per hour), `/oauth/revoke` (RFC 7009), client ID metadata documents
  (fetched with core's `publicFetch`: public addresses only; 64 KiB), RFC 9207 `iss`. Resources must be on this server's origin. A resource with `history: true` gets a consent
  select (`history` form field: `7`, `30`, `90`, `365`, `all`; anything else is `400`), stored as the grant's optional
  `historyDays`; a later consent to the same client sets it anew. Grants (connected applications) at
  `/api/v1/me/oauth/grants` (the user's, with `historyDays` when limited) and `/api/v1/oauth/grants?principal=` (operators); `DELETE …/<id>` revokes.
- `directoryBasic(directory, log)`: HTTP Basic through the `Authenticator` for services without `WebAuth`.
- Creates the ban service (`haraka/ban`) over the chosen KV store.
- Bootstrap: on first start with an empty directory, creates the `[bootstrap]` operator and imports an accounts file;
  each domain it creates gets its role addresses, pointing at the operator.
  Workers (`smtp.ini nodes > 0`) and cluster nodes starting together: the first to create a principal seeds it.
- Directory CLI. `user del` asks the running server to delete the principal's store data first (the suite's
  `haraka auth`; `DELETE /api/v1/store/principals/:id/data` with the admin token) and stops on a refusal.
- Every credential check publishes `haraka:auth` (protocol, mechanism, `ok` or the failure reason; never the user)
  for the metrics (docs/METRICS.md).
- Impersonation (`[main] impersonation = true`, off by default; for mailbox migration with imapsync): a SASL PLAIN
  authzid may name another user on IMAP, POP3 and ManageSieve, never SMTP or HTTP. An operator may act as any user,
  a tenant-admin as its own tenant's users except operators. The session is the target's (mailbox, Sieve scripts);
  each such login logs one notice line (`impersonating=`, protocol, IP) and publishes `haraka:auth:impersonation`. It
  holds while the operator's login holds and the operator may still act as the user.

### Public API

- Service: `service` / `authServiceFactory` (the `ServiceFactory`), `createAuthService(ctx, seams?)`. Provides
  `saslServiceRef` (`auth.sasl`), `directoryServiceRef` (`auth.directory`), `webAuthServiceRef` (`auth.web`),
  `credentialEventsRef` (`auth.credentials`),
  `oauthServiceRef` (`auth.oauth`, unless `[oauth] enabled = false`), and,
  when bans are enabled, `authFailureSinkRef` (`auth.failures`) and `banServiceRef`. Uses `kvServiceRef` when
  `[kv] backend = auto` and the server has one. HTTP mounts: `/auth`, `/api/v1/directory`, `/api/v1/me`,
  `/api/v1/bans`, and with OAuth `/oauth`, `/.well-known/oauth-authorization-server`, `/api/v1/me/oauth`,
  `/api/v1/oauth`. Health: `auth.directory`.
- SASL: `createSaslService`, `Authenticator`, the mechanism constructors (`plainMechanism`, `loginMechanism`,
  `scramMechanism`, `oauthBearerMechanism`, `xoauth2Mechanism`, `cramMd5Mechanism`, `externalMechanism`),
  `channelBindings`, the SCRAM and CRAM-MD5 helpers.
- Directory: `SqlDirectory`, `migrate`, `openSqliteDb`, `openPostgresDb`, `createLdapDirectory`, `routedDirectory`,
  `resolveAddress`, `splitAddress`, `DirectoryError`, the SQL KV table; types `DirectoryBackend`, `DirectoryAdmin`,
  `AddressResolution`, `AuthFailureSink`.
- Passwords and factors: `hashPassword`, `verifyPassword`, `needsRehash`, `preparePassword`, `DEFAULT_SCRYPT`,
  `newTotpSecret`, `verifyTotp`, `totpUri`, `hotp`, `seal`/`unseal`, `verifyRegistration`, `verifyAssertion`.
- Web: `WebAuth`, `SessionStore`, `AdminApi`, `createOidcVerifier`.
- OAuth: `OAuthServer` (`registerResource`, `verifyAccessToken`, `listGrants`, `revokeGrant`), `canonicalResource`,
  `validRedirectUri`; types `OAuthResource`, `OAuthGrant`, `OAuthClient`, `VerifiedToken`.
- Config: `authConfigShape`, `authConfigSchema`.
- Roles: `ROLE_MAILBOXES`, `roleTarget`, `addRoleAliases`, `ensureRoleAddresses`, `deleteDomainWithRoleAliases`.
- CLI: `runAuthCli`, `AUTH_USAGE`, `runRolesCli`, `ROLES_USAGE`:

```sh
node packages/kernel/suite/src/auth/cli.ts -c <config-dir> user add alice@example.com --password-stdin --operator
node packages/kernel/suite/src/auth/cli.ts -c <config-dir> user role bob@example.com --add operator --remove tenant-admin
# user passwd|enable|disable|del|sign-out-everywhere|list, domain add|set|list, alias add|del, app-password, resolve
# (a new local domain gets its postmaster@ and abuse@; haraka roles ensure adds missing ones)
# user list: name, kind, status, addresses, then the roles when it has any
# (passwd, disable, del and sign-out-everywhere end the running server's sessions through the shared KV;
#  passwd --revoke-app-passwords also revokes every app password)
# a bad command prints the usage before anything is opened: no config load, no directory database
```

### Configuration

`auth.ini` (restart to apply changes), plus `ban.ini` (see `haraka/ban`):

| Section       | Keys (defaults)                                                                                                                                                                                                                                                                                    |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`      | `mechanisms` (`SCRAM-SHA-256-PLUS SCRAM-SHA-256 PLAIN LOGIN OAUTHBEARER XOAUTH2`), `secret_key`, `cram_md5` (false), `plaintext_without_tls` (false), `totp_blocks_passwords` (true), `impersonation` (false), `server_secret`, `scram_iterations` (16384), `scrypt_cost` (15), `separators` (`+`, unless the domain sets its own) |
| `[directory]` | `backend` (`sqlite`, or `postgres` with `@haraka/postgres` installed, `ldap`), `path` (`data/directory.sqlite`), `url`, `schema` (`haraka_directory`)                                                                                                                                              |
| `[ldap]`      | `url`, `start_tls` (false), `ca`, `bind_dn`, `bind_password`, `base_dn`, `domains`, `user_filter`, `address_filter`, `group_filter`, `principal_filter`, `disabled_filter`, `email_attributes`, `timeout` (5s), `cache_ttl` (60s)                                                                  |
| `[kv]`        | `backend` (`auto`, or `sql`, `memory`, `redis`), `redis_url` (`redis://` only)                                                                                                                                                                                                                     |
| `[oidc]`      | `issuer`, `audience` (required with an issuer), `jwks_uri`, `username_claim` (`email`), `required_scope`                                                                                                                                                                                           |
| `[web]`       | `cookie_name` (`__Host-haraka_session`), `idle` (8h), `absolute` (30d), `allow_basic` (true), `origins`, `issuer` (`Haraka`), `min_password_length` (8), `rp_id`                                                                                                                                   |
| `[oauth]`     | `enabled` (true), `issuer` (empty = each request's origin), `access_ttl` (1h), `refresh_ttl` (30d), `dynamic_registration` (true), `client_metadata_documents` (true)                                                                                                                              |
| `[bootstrap]` | `operator` (an RFC 5321 address with a domain), `password`, `accounts` (JSON file imported into an empty directory)                                                                                                                                                                                |

### Standards

RFC 4422 (SASL), 4616 (PLAIN), 2142 (`abuse@`), 5321 §4.5.1 (`postmaster`), draft-murchison-sasl-login, 5802 and 7677 (SCRAM-SHA-256), 5929 and 9266 (channel
binding), 7628 (OAUTHBEARER), Google XOAUTH2, 2195 (CRAM-MD5), 8265 (OpaqueString), 5233 (subaddressing), 4226 and
6238 (HOTP/TOTP), 6265bis (cookies), 9457 (problem details), 4515 (LDAP filters), W3C WebAuthn (attestation `none`),
draft-ietf-oauth-v2-1-13, RFC 7636 (PKCE), 8414, 8707, 9207, 7591, 7009, draft-ietf-oauth-client-id-metadata-document-00,
8252 (loopback redirects).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/ban`; `jose`, `ldapts`; `@haraka/postgres` when
  installed (`backend = postgres`).
- Used by: `haraka`, `imap`, `pop3`, `managesieve`, `jmap`, `dav`, `deliver`, `sieve`, `outbound`, `plugin-bundled`,
  `autoconfig`, `onboard`, `bundle`; `admin-ui` tests run against it.

### Tests

```sh
node --test 'packages/kernel/suite/test/auth/**/*.test.ts'
```

The Postgres, Valkey and OpenLDAP tests start their own containers (Docker). `conformance/auth/directory-kit.ts` runs
on SQLite and Postgres; `server.test.ts` composes the real server.

### Limits and gaps

- TOTP secrets are sealed only when `[main] secret_key` is set; passkey attestation statements are not verified.
- The admin audit trail is log lines only.
- `auth.ini` changes need a restart.
- Web login over plain HTTP is not refused (Basic is, except from a loopback peer).

Details: [docs/reference/auth-api.md](../../../docs/reference/auth-api.md).

## Onboarding: DNS, DKIM keys, ACME (`src/onboard`)

Everything needed to put a mail domain on the internet: the DNS records to publish, a DNS doctor that checks them,
DKIM key management and ACME certificates, behind `/api/v1/onboard`. The `onboard` service (`config/services` line
`haraka-suite/onboard`, after `haraka-suite/auth`) runs in the server process; the admin UI's onboarding wizard is its client.
The `dkim` service (`config/services` line `haraka-suite/onboard/dkim`, before `deliver` and `outbound`) holds each
domain's DKIM keys: `dkim_sign` (relayed mail), outbound's DSNs and TLS reports and deliver's ARC sealer sign with
them, and onboard manages them. Without it each of those reads the key directory (dkim_sign.ini `keys_dir`) on its
own.

### What it does

- Records for a domain: MX, A/AAAA, SPF, DKIM, DMARC, MTA-STS TXT and host, TLS-RPT, RFC 6186/8314 SRV, JMAP SRV,
  RFC 6764 CalDAV/CardDAV SRV and `TXT path=` (`_caldavs`/`_carddavs`, with `_caldav`/`_carddav` set to `.` over
  TLS), autoconfig/autodiscover names, and DANE TLSA (`3 1 1`) when enabled; also as a zone file.
- Doctor: resolves every record through the server's DNS service, checks PTR and forward-confirmed reverse DNS and
  fetches the HTTPS MTA-STS policy (one over 64 KiB is reported as too large); checks that `/.well-known/caldav` and
  `/.well-known/carddav` on the DAV host redirect to the DAV URL (not followed, verified HTTPS); reports in plain
  words what is wrong, why it matters and the exact value to set (`fix`: the record value, a merged SPF record, the
  PTR name). It also catches several SPF records, SPF over 10 DNS lookups (RFC 7208 §4.6.4, include/redirect walk
  bounded at 20 records), DMARC `p=quarantine`/`reject` while the active DKIM key does not verify (`dmarc-dkim`), a
  CNAME at the domain (`apex-cname`), an MX pointing elsewhere, a missing or wrong PTR (with the AWS Elastic IP
  command when the PTR is an `amazonaws.com` name) and, in the service, outbound port 25 blocked (`port25`, a
  warning: a TCP connect to `[doctor] port25_probe`, cached 10 minutes).
- Authoritative check: a record the server's resolver does not show is asked again from the zone's own name servers
  (found through the NS records, public addresses only, UDP with TCP fallback, nothing cached). A record they have is
  `pending`, not `missing`: resolvers keep the "no record" answer they cached before the publish for up to the zone's
  negative TTL (the lower of the SOA's TTL and its MINIMUM, RFC 2308 §5; 15 minutes on Route 53), which the report
  carries as `negativeTtl`. A pending required record keeps the report from `ok` but is not failing.
- DNS host: finds the zone apex (the nearest name with an SOA, below the public suffix) and names its host from the
  SOA primary and the NS set (Route 53, Cloudflare, DigitalOcean, Google Cloud DNS, Azure, GoDaddy, Namecheap, Gandi,
  OVHcloud, Hetzner, Porkbun, Linode, Vultr, DNSimple, Fastmail, IONOS, Hurricane Electric), with its help page.
- Publishing (Route 53 through the AWS SDK, Cloudflare through its v4 API): credentials per DNS host and per tenant
  (a domain uses its tenant's; domains without a tenant the operator's), checked against the host before they are
  stored, sealed with AES-256-GCM under `auth.ini [main] secret_key` in `<publish dir>/credentials.json` (0600) and
  shown back only as a summary (`AKIA…1234`). A preview plans each record against the zone: `create`, `update`
  (only values this server published, kept in `published.json`), `unchanged`, `conflict` (someone else's value: an
  existing SPF, which is merged; an MX pointing elsewhere; a CNAME at the name; a Cloudflare-proxied name) and
  `manual` (outside the zone). Publishing applies creates and updates and only the accepted conflicts, keeps other
  values at a name (other TXT records), never deletes anything else, then runs the doctor. Route 53 credentials need
  the IAM policy `route53Policy()` prints: `GetHostedZone`, `ListResourceRecordSets`, `ChangeResourceRecordSets` on
  the hosted zone, plus `ListHostedZonesByName` on `*` when no hosted zone id is given.
- Monitor: runs the doctor for every hosted domain every `[monitor] interval` (1 h, ± 10 % jitter, first checks
  spread over the jitter window after start; one TTL after a publish, the negative TTL while records are pending) and keeps each domain's latest report, also
  across restarts (`<publish dir>/reports.json`); a manual check or a publish replaces it. The gauge
  `haraka_dns_checks{status}` counts the checks of the latest reports. A domain list the directory cannot answer
  keeps the old reports.
- DKIM keys in `haraka/outbound`'s signer layout (`<keys_dir>/<domain>/<selector>.pem`), RSA or Ed25519, with
  pending → active → retired rotation per algorithm (an RSA and an Ed25519 key sign side by side); activation checks
  that the zone's name servers have the TXT record (or is forced; never through the resolver, which would cache the
  key's absence) and retires the active key of the same algorithm. A retired key's
  record stays in the records (required) and the key cannot be deleted for `[dkim] retire_after`, while mail signed
  with it may still be verified.
- ACME (RFC 8555) HTTP-01 client and manager: account key, CSR, order, challenge responder on the shared listener (or
  a standalone port-80 listener), issuance, renewal before expiry; issued certificates are served to the TLS
  listeners through a cert store with live swap. `selfSignedCertificate` for first starts. At start the service
  orders certificates for the server's own name and the client host names (`mta-sts.`, `autoconfig.`,
  `autodiscover.`) of every domain it hosts (the directory's local domains, else smtp.ini `host_list`), leaving out
  the names a stored certificate or an order in flight already covers. After each DNS check (scheduled, manual or
  after a publish) it does the same for the checked domain. A name is ordered only once it resolves (A, AAAA or a
  CNAME chain to one) through the zone's name servers and, when the DNS check has independent resolvers, through one
  of them; until then it is `waiting`. A failed order is retried after 15 minutes, then 30, 60, … up to 6 hours, and
  the DNS monitor looks at the domain again at that time. Let's Encrypt allows 5 failed validations per host name and
  hour: `[acme] max_failures_per_hour` (3) is a hard cap on failed orders per name, and the failures with their next
  attempt are kept in `<acme dir>/failures.json`, so a restart never orders again early. An order holds at most 100 names (Let's
  Encrypt's limit per certificate), a domain's names together; the cert store answers each name (SNI) with the
  certificate that holds it.
- `/api/v1/onboard` behind `haraka-suite/auth` web sessions (CSRF, roles, tenant scoping) or the install's admin token
  (`Authorization: Bearer <http.ini [admin] token or data/admin.token>`, an operator, as on `/api/v1`):
  `domains/:domain/records`, `domains/:domain/doctor`, `domains/:domain/dns-host`, `domains/:domain/publish` (host,
  credentials summary, IAM policy), `publish/credentials` (PUT, DELETE), `publish/preview` and `publish` (POST
  `{ accept: [record ids] }`; tenant admins for their own domains), `domains/:domain/report` (the latest report), `domains/:domain/certificates` (the client host names' certificates:
  `waiting`, `ordering`, `issued`, `failed`, with the CA's `error`, its ACME `problem` name and `retryAt`),
  `dns-status` (the latest report of every domain with the failing and warning checks and the domain's tenant;
  tenant admins see their tenant's domains only), `domains/:domain/dkim` (list, generate, activate, delete),
  `certificates` (list, order), `certificates/orders/:id`, `blocklists` (operators: the status, `check`, `mutes`).
- `GET /api/v1/todo` (the same credentials; the service mounts it next to `/api/v1/onboard`): what waits for an admin,
  for the red badges of the admin UI's navigation and of the webmail's admin link: `lists` (posts held for moderation,
  operators; the `lists` service's `heldPostsRef`) and `heldLists` (the same by list: `list`, `address`, `held`), `dns` (domains whose latest check fails a required record or the
  reverse DNS; a tenant admin gets its own tenant's), `certificates` (ACME orders that failed and that no later
  order replaced, operators), `blocklists` (listed, unmuted pairs of the sending addresses, operators) and `password`
  (1 while the caller still has the password quickstart generated for it), with their `total`. Advice and pending
  records do not count. A plain user gets 403.
- Blocklists (`[dnsbl]`): checks the server's own sending addresses against DNS blocklists once a day each (± 10 %
  jitter, on the monitor's schedule; in one process of a supervised install) and on demand (`blocklists/check`,
  operators, once a minute). The addresses are `[main] ipv4` and `ipv6` (what `haraka quickstart --ip` writes) and,
  while outbound shaping is on, the `address` of each egress source in a shaping.yaml pool; only single public
  addresses (no ranges, private, loopback, link-local, documentation or CGNAT addresses), each once, at most 32. SPF
  is never read: its ranges and `include:`s name other senders' addresses. The default lists are the IP blocklists
  rspamd enables by default and SpamAssassin uses: `zen.spamhaus.org` (IPv4 and IPv6), `rep.mailspike.net` (only its
  bad levels L3-L5 count), `bl.spameatingmonkey.net` and `bl.ipv6.spameatingmonkey.net`, `bip.virusfree.cz` (IPv4
  and IPv6), `bl.blocklist.de`, `bl.spamcop.net`, `bl.score.senderscore.com` (each list's codes in `DEFAULT_DNSBLS`,
  from rspamd's rbl.conf and SpamAssassin's 20_dnsbl_tests.cf). An answer in 127.255.255.0/24 (a refusal: Spamhaus
  refuses public resolvers and heavy users; a free DQS key, `[dnsbl] dqs_key`, asks `<key>.zen.dq.spamhaus.net`
  instead), any other unexpected or empty answer, a timeout or SERVFAIL is "could not check", never a listing, and
  keeps the last known state. A listed pair (address, list) that is not muted counts in `/api/v1/todo` `blocklists`
  and shows as a red banner in the admin UI with its answer, meaning and delisting page; the operators (every enabled
  `operator` principal with an address, else smtp.ini `postmaster`, else `postmaster@<me>`) get one mail, DKIM-signed
  as `me` or its nearest parent domain with a key, per round that lists or delists a pair. A mute (1, 7 or 30 days,
  `blocklists/mutes`) hides the pair from the count and the mails until it ends; the operators then hear of a change
  they missed. The state, mutes included, is kept in `<publish dir>/blocklists.json`.
- The ACME certificate store lists its certificates (`certStore.list()`), so the metrics report days to expiry per
  certificate (docs/METRICS.md).

### Public API

- Service: `service` (`onboardService()`), `onboardService({ dns?, fetchPolicy?, fetchRedirect?, acme?, now?, wait? })`.
  Uses `dnsServiceRef`, `webAuthServiceRef` (required for the API), `directoryServiceRef`, `adminTokenRef`,
  `dkimKeysRef`, `metricsServiceRef`, `dnsProvidersRef`, `dnsAuthorityRef` and `heldPostsRef` (the `lists` service;
  without it no post is held). HTTP mounts: `/api/v1/onboard`, `/api/v1/todo`, and the ACME HTTP-01
  responder when ACME is on. Provides a cert store for the server's TLS listeners when ACME is on. Health: `onboard`.
- `haraka-suite/onboard/dkim`: `service` (`dkimKeysService({ now? })`). Provides `dkimKeyStoreRef` and `dkimKeysRef`, one
  `DkimKeyDirectory` (`openDkimKeys(ctx)`: `[dkim] dir`, else `dkim_sign.ini keys_dir`); the onboard service manages
  that directory when the service is composed. A key activated through it signs the next message.
- `domainRecords`, `mxHosts`, `runDoctor`, `port25Probe`, `findAuthority`, `authoritativeOnly` (the resolver for checks before a publish), `dnsAuthorityRef` (an `AuthorityFinder`;
  default `findAuthority` over the server's DNS service), `DnsMonitor`, `detectDnsHost`, `dnsHostOf`, `planChanges`,
  `applyPlan`, `mergeSpf`, `createPublisher`, `PublishStore`, `route53Provider`, `cloudflareProvider`,
  `route53Policy`, `parseCredentials`, `certificateOrders`, `nameCheck`, `hostCertificates`, `failedOrders`, `FailureLedger`, `RETRY_FAILED_MS`, `dnsProvidersRef` (a `ProviderFactory`; default `defaultProviders`, the real
  APIs), `DkimKeyDirectory` (also a `DkimKeyStore` of the active keys, RSA first), `onboardMount`, `todoMount`,
  `heldPostsRef`, `DnsblMonitor`, `DEFAULT_DNSBLS`, `parseDnsbls`, `sendingAddresses`, `lookupDnsbl`,
  `dnsblNotice`, `operatorRecipients`, `runChecks`,
  `listenForChallenges`, `configDirOf`, `serviceHosts(domain)` (the client host names ACME orders),
  `uncovered(acme, names)`.
- ACME: `createAcmeManager`, `AcmeClient`, `AcmeError`, `AcmeProblemError`, `selfSignedCertificate`,
  `buildCertificate`, the CSR, JWS and DER helpers.
- `onboardConfigShape`, `OnboardConfig`.

### Configuration

`onboard.ini` (client host names and MTA-STS come from `autoconfig.ini`; the DKIM key directory defaults to
`dkim_sign.ini [main] keys_dir`):

| Section     | Keys (defaults)                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main]`    | `mx` (empty = `config/me`), `ipv4`, `ipv6`, `ttl` (3600), `report_address` (empty = `postmaster@<domain>`)                                                                                                                                                            |
| `[spf]`     | `all` (`-all`; `~all`), `include`                                                                                                                                                                                                                                     |
| `[dmarc]`   | `policy` (`quarantine`; `none`, `reject`), `adkim` (`r`), `aspf` (`r`)                                                                                                                                                                                                |
| `[dkim]`    | `algorithm` (`rsa-sha256`; `ed25519-sha256`), `bits` (2048), `dir`, `retire_after` (`7d`; read at start)                                                                                                                                                              |
| `[dane]`    | `enabled` (false; needs DNSSEC on the zone)                                                                                                                                                                                                                           |
| `[doctor]`  | `timeout` (5s), `port25_probe` (`gmail-smtp-in.l.google.com:25`; empty = no probe)                                                                                                                                                                                    |
| `[monitor]` | `enabled` (true), `interval` (1h, at least 5m)                                                                                                                                                                                                                        |
| `[dnsbl]`   | `enabled` (true), `lists` (the default lists; an entry is a zone, or `<zone>:<v4\|v6\|v4+v6>:<listed>[:<clean>]` with `\|`-separated answers or `first-last` ranges in 127.0.0.0/8), `interval` (24h, at least 1h), `dqs_key` (a Spamhaus DQS key)                     |
| `[publish]` | `dir` (empty = `<config>/dns`: sealed credentials and the ledger of published records)                                                                                                                                                                                |
| `[acme]`    | `enabled` (false), `directory_url` (Let's Encrypt production), `email`, `dir` (empty = `<config>/acme`), `listen` (empty = no standalone responder; unused when haraka's `http.ini [redirect]` listener is on, which serves the challenges), `renew_before_days` (30), `max_failures_per_hour` (3) |

### Standards

RFC 1035, 3596, 5321 (MX), 5782 (DNSBL queries), 3834 (`Auto-Submitted`), 7208 (SPF), 6376 and 8463 (DKIM), 9989 (DMARC), 8461 (MTA-STS), 8460 (TLS-RPT), 6186 and
8314 (SRV), 6764 (CalDAV/CardDAV SRV, TXT, well-known), 7671 and 7672 (DANE), 8555 (ACME), 7638 (JWK thumbprint), 8620 §2.2 (JMAP SRV).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/auth` (also `seal`/`sealKey`), `haraka-suite/autoconfig`,
  `haraka/outbound` (also the shaping config, for the egress addresses), `haraka/queue` (the blocklist mail), `haraka` (service types, `readSmtpConfig`, `adminTokenRef`), `@haraka/tld`,
  `@aws-sdk/client-route-53` (Apache-2.0); `mailauth` (tests).
- Used by: `bundle` (quickstart writes its DKIM key and records); `admin-ui` talks to its API.

### Tests

```sh
node --test 'packages/kernel/suite/test/onboard/**/*.test.ts'
node conformance/admin/acme/pebble.ts   # real issuance from Pebble in a container (Docker)
```

The ACME tests run against a fake ACME server with real JWS checks (`conformance/admin/acme/`); the Route 53 and
Cloudflare clients against local fakes of their APIs (`conformance/admin/dns/`), never the real services.

### Limits and gaps

- Publishing APIs for Route 53 and Cloudflare only; other hosts get the records to copy and a zone file. Route 53
  alias records and routing-policy sets are shown but not changed.
- ACME: HTTP-01 only (no DNS-01 or wildcards), no EAB, revocation, key rollover or ARI; failed orders are not kept;
  the cert store matches exact names only.

Details: [docs/reference/onboard-api.md](../../../docs/reference/onboard-api.md).

## Mail client autoconfiguration (`src/autoconfig`)

Mail, calendar and contacts client autoconfiguration on the shared HTTP listener: Mozilla autoconfig, Microsoft
Autodiscover, Apple `.mobileconfig` profiles and the MTA-STS policy file. The `autoconfig` service (`config/services` line
`haraka-suite/autoconfig`) runs in the server process; `haraka-suite/onboard` reads the same settings to build DNS records.

### What it does

- Mozilla autoconfig (`config-v1.1.xml`) at `/.well-known/autoconfig/mail/config-v1.1.xml` and
  `/mail/config-v1.1.xml`, by `emailaddress` or by the `autoconfig.` host name. With DAV on, `<addressBook
type="carddav">` and `<calendar type="caldav">` (HTTP Basic, the DAV URL) follow `<emailProvider>`.
- Autodiscover: POX XML (`POST /autodiscover/autodiscover.xml`, Outlook schema, 64 KiB body limit) and the JSON
  redirect (`/autodiscover/autodiscover.json`); `/Autodiscover` and `/AutoDiscover` casings too.
- Apple configuration profiles at `/mobileconfig?email=…`: one profile with `com.apple.mail.managed`,
  `com.apple.caldav.account` and `com.apple.carddav.account` payloads. Each payload has a stable name-based UUID, so a
  new download replaces the old accounts. The DAV principal URL is the context path (`/dav/`); the device finds the
  principal with DAV:current-user-principal.
- The profile is signed (CMS, RFC 5652) with the server's TLS certificate and key for `[main] host`: ACME's when it
  has one, else tls.ini's, the certificate the device saw on the download. iOS and macOS show it "Verified" when that
  certificate chains to a root they trust (a Let's Encrypt certificate); the whole chain travels inside the signature.
  Without a certificate, or with a key that cannot sign (Ed25519, an encrypted key), the profile goes out unsigned and
  the server logs why, once.
- The MTA-STS policy at `/.well-known/mta-sts.txt` (on the `mta-sts.` host).
- Logins are the full email address; implicit TLS is announced first (submission 465 and IMAPS 993), STARTTLS 587
  beside it; JMAP's session URL is included.
- Answers only for the directory's local and alias domains (404 otherwise); with no directory, every domain.
- All routes are `auth: none`; the settings follow `autoconfig.ini` reloads.

### Public API

- Service: `service` (`autoconfigService()`), `autoconfigService({ domains?, certificate? })`. Uses
  `directoryServiceRef` when present and the server's certificate store (`ServiceContext.certStore`) to sign the
  Apple profile. HTTP mounts as above.
- `autoconfigMounts(settings, { domains?, certificate?, log? })`, `loadClientSettings(ctx)`, `clientSettings(cfg, me)`,
  `directoryDomains`, `domainOfHost`, `parseAddress`. `CertificateSource` answers the TLS credentials for a host.
- Formats: `mozillaConfig`, `autodiscoverXml`, `autodiscoverError`, `parsePoxRequest`, `OUTLOOK_SCHEMA`,
  `mobileconfig`, `signedProfile(profile, creds)`, `mtaStsPolicy`.
- `autoconfigConfigShape`, `AutoconfigConfig`, `ClientSettings`, `Endpoint`, `MtaStsSettings`, `DavSettings`,
  `davSettings(url)`.

### Configuration

`autoconfig.ini` (host names fall back to `[main] host`, then `config/me`):

| Section                 | Keys (defaults)                                                                                              |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ |
| `[main]`                | `host` (empty), `name` (empty = each address's own domain; a set name is shown for every domain's addresses) |
|                         | `https_port` (443: the HTTPS port of `host`, for Autodiscover and the default JMAP and DAV URLs)             |
| `[imap]`                | `enabled` (true), `host`, `port` (993), `tls` (`implicit`; `starttls`)                                       |
| `[pop3]`                | `enabled` (false), `host`, `port` (995), `tls` (`implicit`)                                                  |
| `[submission]`          | `enabled` (true), `host`, `port` (465), `tls` (`implicit`)                                                   |
| `[submission_starttls]` | `enabled` (true), `port` (587)                                                                               |
| `[jmap]`                | `enabled` (true), `url` (empty = `https://<host>[:<https_port>]/.well-known/jmap`)                           |
| `[dav]`                 | `enabled` (true), `url` (empty = `https://<host>[:<https_port>]/dav/`; the context path, http(s) only)       |
| `[mta_sts]`             | `mode` (`testing`; `none`, `enforce`), `max_age` (604800 s, 86400–31557600), `mx` (empty = the host)         |

### Standards

Mozilla autoconfig `config-v1.1.xml` (wiki.mozilla.org/Thunderbird:Autoconfiguration:ConfigFileFormat), Microsoft
[MS-OXDSCLI] (POX Autodiscover), Apple Configuration Profile Reference (github.com/apple/device-management, MIT:
`com.apple.mail.managed`, `com.apple.caldav.account`, `com.apple.carddav.account`), RFC 5652 (CMS signature; RFC 4055 §5
and RFC 5758 §3.2 for the signature algorithms), RFC 6764 (DAV context path), RFC 8461 (MTA-STS policy), RFC 8314 and
6409 (submission ports), RFC 8620 §2.2 (JMAP session URL).

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/auth`, `haraka` (service types; the certificate store).
  Tests: `haraka-suite/onboard` (a certificate chain) and `openssl` (`cms -verify`).
- Used by: `onboard` (client settings for DNS records), `bundle` (quickstart).

### Tests

```sh
node --test 'packages/kernel/suite/test/autoconfig/**/*.test.ts'
```

`service.test.ts` runs over the real server and HTTP.

### Limits and gaps

- "Verified" needs a certificate the device trusts: a self-signed tls.ini certificate signs the profile, but the device
  still shows it "Not Verified" until the certificate is trusted. Ed25519 keys do not sign (RSA and ECDSA P-256/P-384 do).
- No iOS or macOS device installed a signed profile here: `openssl cms -verify` and macOS `security cms -D` accept it.
  openssl needs `-purpose any` for an ACME or Tailscale certificate: its serverAuth-only EKU fails the S/MIME purpose.
- Autodiscover (Outlook) carries no calendar or contacts settings; Outlook does not speak CalDAV/CardDAV.
- Thunderbird finds calendars and address books by RFC 6764 as well; whether a given release reads `<addressBook>` /
  `<calendar>` from the file is not verified.

## Mailing lists (`src/lists`)

Mailing lists for the suite: a list principal (kind `list`) in the directory becomes a mailing list when it has list
settings. Its posts are rewritten and re-sent to each member; plain distribution lists and groups keep expanding as
before.

### What it does

- Posts (`createListEngine` → the delivery step's `MailingLists` seam, `mailingListsRef`): the post policy decides
  (`members`, `anyone`, `moderated`; owners and moderators always post). A From address counts as a member, owner or
  moderator only when this delivery vouches for it: an SPF pass for an envelope sender, or a passing DKIM signature,
  in the From's Organizational Domain (DMARC relaxed alignment), or a submission by a login that has the address.
  Otherwise the post is a non-member's. Each member gets one copy with its own VERP
  bounce address (`team+bounces-<mac>@`), RFC 2919 `List-Id`, RFC 2369 `List-Post`, `List-Help`, `List-Subscribe`,
  `List-Owner`, `List-Archive`, `List-Unsubscribe` with an RFC 8058 one-click URL and `List-Unsubscribe-Post`,
  `Precedence: list` and `X-Loop`. The Subject prefix is added once; Reply-To goes to the list or the author.
- DMARC: when the author's domain publishes `p=quarantine` or `p=reject` (or its policy cannot be read), From becomes
  `"Author via List" <list@>`, the original From moves to `X-Original-From` and Reply-To. Each copy is DKIM-signed for
  the list's domain and ARC-sealed (`ArcSealer.changed`: the checks run once on the post as it arrived).
- Loops: a post carrying the list's own `X-Loop` or `List-Id`, an automatic message (`Auto-Submitted`, `Precedence:
bulk|junk|list`) and a bounce (null sender) to the list address are dropped.
- Members: the list principal's directory members plus subscribers, less those unsubscribed or disabled.
- Commands (subaddresses of the list): `+subscribe`, `+unsubscribe` (confirmed by a reply to `+confirm-<token>` or the
  `/lists/confirm` page: double opt-in), `+unsubscribe-<mac>` (the mailto of `List-Unsubscribe`: at once), `+help`,
  `+owner` (forwarded to the owners). Automatic messages are never answered (RFC 3834). One confirmation request per
  address, list and action per hour; tokens live 7 days.
- The command addresses other list managers use work the same: `team-subscribe@`, `team-join@`
  (`+subscribe`), `team-unsubscribe@`, `team-leave@` (`+unsubscribe`), `team-request@`, `team-help@`
  (`+help`) and `team-owner@` (`+owner`). The directory resolves them, so RCPT TO takes them; an account or alias at
  such an address keeps its mail. A plain distribution list has none: RCPT TO refuses them (550 5.1.1). Headers and
  notices name the `+` forms, which reach the list whatever its domain's subaddress separators (subscribers' clients
  and other servers' bounce queues keep them).
- Request limits (`createRequestLimiter`, lists.ini `[limits]`): confirmation requests and `+help` replies mail an
  address a stranger chose, so they are counted per client IP (IPv6 per /64), per address and in all over a window, in
  the lists database for every worker. Over a bound the form answers 429 and a mail command is dropped; the first
  request over a bound in a window logs a warning. A request counts before any lookup, so a 429 tells nothing about
  who is subscribed.
- Moderation: a held post waits in the list's queue (at most `max_held`, then 4.3.1); owners and moderators get a
  notice and approve by replying (`+approve-<id>-<mac>`) or reject (`+reject-<id>-<mac>`), or decide in the admin UI.
  Both need the token and a From that is an owner or moderator. The admin UI lists held posts newest first (sender,
  subject, received, size) and opens one to read (`GET /api/v1/lists/<id>/held/<post>`): its From, To, Subject and
  Date, the text part as text (an HTML-only post as text, cut at 1 MB) and its attachments by name and size. A post
  held before the sender's name was kept lists its address only; one whose stored message cannot be read says so.
- Bounces: an RFC 3464 report with `Action: failed` and a 5.x.x status to a member's VERP address counts a hard bounce;
  `bounce_limit` of them within `bounce_window` disable the member. Delay notices and auto-replies count nothing.
  `bounceTarget(address)` (the service provides it as `listBouncesRef`) names the member of such an address, so the
  `fbl` plugin takes a complaint about a list copy as proven.
- Archive: with `archive` on, each post is stored in the INBOX of the list principal's own store account, created
  when the archive is turned on. A post with `X-No-Archive: yes` is not stored. Unless `archiveAccess` is `off`, that
  INBOX is shared read-only (`lrs`) with the list's directory members and its local subscribers, who read it over
  IMAP, JMAP or webmail. The ACL entry for the members names the list itself, so directory changes apply without a
  new grant; a subscriber whose address delivers to a local account gets its own entry while it is active, bounded by
  `store.ini [sharing] max_grants` (one past it is logged and reads the archive on the web only). Remote subscribers
  read it on the web.
- Web archive (`archiveAccess`: `off`, `members` or `public`): server-rendered pages at
  `/lists/<list address>/archive/` read the archive: months, a month's threads (RFC 5256 REFERENCES), a
  thread, a message at `msg/<Message-ID>`, search through the store's search index, and `<YYYY-MM>.mbox` (mboxrd).
  `members` takes the `/auth` session cookie (the webmail sign-in) of a member, subscriber, owner or moderator.
  Addresses are shortened (`al…@example.com`) on every page and, for a public archive, in the mbox too (Message-ID
  fields excepted). Posts show as text (an HTML-only post as its text). A page with an HTML post also loads
  `archive.js` (CSP `script-src 'self'`), which runs the HTML part through the webmail's sanitiser into a sandboxed
  frame, as tall as the post, in place of the text: no scripts, no remote images, addresses shortened. Pages carry an
  ETag from the mailbox's MODSEQ. Posts stored with `X-No-Archive: yes` are not shown.
  With the web archive on, `List-Archive` points to it and each post gets an RFC 5064 `Archived-At` permalink (a post
  without a Message-ID gets one); with it off, `List-Archive` points to the webmail.
- Homepage: a list whose `archiveAccess` is `public` has one at `/lists/<list address>/`, in the archive's look: its
  name, description, posting address (shortened), the archive link once the archive has a post, and a subscribe form for
  `/lists/subscribe` (open lists only). Any other address, a list or not, is 404. The operator API's
  `GET /api/v1/lists/<id>` gives its URL as `homepage`.
- HTTP: `/lists/unsubscribe` (one-click `POST`), `/lists/confirm`, `/lists/subscribe` (public; a `GET` never changes
  anything), `/lists/<list address>/` and `/lists/<list address>/archive/` (`GET` only), and the operator API `/api/v1/lists` (settings, subscribers, held posts) for the admin UI. The pages set
  no cookie, so they carry no CSRF token; a `POST` to `/lists/confirm` or `/lists/subscribe` with another site's
  `Origin` or `Sec-Fetch-Site` gets 403, as the sign-in form does. One-click unsubscribe takes any origin (RFC 8058).

### Public API

- `createListEngine(options)` → `ListEngine` (`has`, `receive`, `approve`, `reject`, `request`, `confirm`,
  `unsubscribe`). Seams: `send` (one `ListMail` per recipient), `dmarc`, `sign`, `seal`, `limiter`.
- `createRequestLimiter({ kv, log, limits })` → `RequestLimiter`; pass the same one to the engine and the public pages.
- `ListStore` on an `haraka-suite/auth` `SqlDb` (`migrateLists` first): its own `list_*` tables and version.
- `listSettings(input, base)`, `listsPublicHandler`, `listsAdminHandler`, `ListMessage`, `hardBounce`, `listMac`.
- `listsArchiveHandler({ engine, store, directory, mail, viewer, script })` → the `archive` option of
  `listsPublicHandler`; `viewer` returns the signed-in reader's addresses, `script` the bytes of `archive.js`
  (by default a checkout bundles `ui/lists/archive.ts` with esbuild on first use; `npm run lists:build` writes
  `ui-dist/lists/archive.js`, which an installed package ships). `ArchiveMailbox` reads an archive from a `StoreService`.
- `listArchive({ mail, sharing, directory, store, log })` → the `archive` option of `createListEngine` and the
  `listArchive` option of the HTTP handlers: sets up a list's archive account and shares, stores posts, counts them.
  A list principal saved before lists had accounts gets one through `directory.admin`. Its `subscriber` method is the
  third argument of `new ListStore(db, now, changed)`, which calls it after each subscriber change.

### Configuration

`config/services` lists `lists` (after `auth` and `store`, before `deliver`); without it lists expand as before.
`lists.ini`:

| Setting                 | Default               | Meaning                                                                     |
| ----------------------- | --------------------- | --------------------------------------------------------------------------- |
| `[main] url`            | `https://<me>`        | HTTPS origin of the unsubscribe, confirmation, homepage and archive pages   |
| `[main] bounce_limit`   | `3`                   | Hard bounces that disable a member                                          |
| `[main] bounce_window`  | `30d`                 | The count starts over after this long without a bounce                      |
| `[main] max_held`       | `1000`                | Held posts per list                                                         |
| `[limits] per_ip`       | `10`                  | Requests per client IP (IPv6 /64) in a window; `0` is no bound              |
| `[limits] per_address`  | `3`                   | Requests naming one address (form address, command sender), over every list |
| `[limits] global`       | `200`                 | Requests from everyone                                                      |
| `[limits] window`       | `1h`                  | The counting window                                                         |
| `[store] backend`       | `sqlite`              | `sqlite` or `postgres` (with `@haraka/postgres` installed)                  |
| `[store] path`          | `data/lists.sqlite`   | SQLite file                                                                 |
| `[store] url`, `schema` | unset, `haraka_lists` | Postgres                                                                    |

### Standards

RFC 2369, RFC 2919, RFC 8058, RFC 3834, RFC 3464, RFC 8617 (ARC), RFC 9989 (DMARC), RFC 5233, RFC 5064
(Archived-At), RFC 5256 (threads), RFC 4155 (mbox).

### Limits and gaps

- Settings and moderation in the API are for operators; tenant admins do not reach them yet.
- Each member's copy is its own queue item (VERP), signed and sealed on its own.
- A mailing list nested in a group expands as a plain list through the group.
- The web archive groups posts by the UTC month they reached the archive. It lists attachments without serving them,
  and shows no `cid:` images. A part over 1 MiB is shown cut; the mbox has all of it.
- The session cookie is `SameSite=Strict`: a members-only archive link opened from a mail app asks to sign in once;
  the page links back to itself, and that click carries the cookie.

## Retention, holds and exports (`src/retention`)

Retention policies, legal holds, archiving and mailbox exports for the mail store. The suite's `store` service runs it
when `retention.ini [main] enabled` is true; without that the store asks no hold and nothing is deleted or trimmed.

### What it does

- Policies: delete messages older than N days, per install, tenant or principal, for all mailboxes, the mailboxes with
  a special use (`\Trash`, `\Junk`, any RFC 6154 role) or one mailbox by name. A mailbox gets the policy that names it
  most precisely (name, then role, then all), and among those the narrowest scope (principal, tenant, install): a
  tenant's "Trash after 30 days" still applies to a principal whose own policy keeps all mail 7 years. Age is the
  message's SAVEDATE (when it was put in that mailbox), else its INTERNALDATE.
- Archiving: a policy with `archive` writes each message as `.eml` to the archive store before deleting it, with a
  `manifest.json` per account and run (mailbox, flags, dates, size, EMAILID per file):
  `archive/<account>/<time>-<run>/<mailbox id>/<uidvalidity>-<uid>.eml`.
- The job: a scheduled run every `interval` (counted from the last run of any node; a dry run does not count), and runs on demand, both with a
  dry run that reports per account and mailbox what would go. It skips held accounts, deletes the copies released
  holds kept, and trims change logs when `[tombstones] max_age` is set. A failing account is reported, the run goes on.
- One runner: the first process of an install schedules; across a cluster a lease object in the shared archive store
  picks one node. Two nodes that race within the lease's settle time may both run; every step is safe to repeat.
- Legal hold on a principal or a tenant: every removal of its messages and calendar or contact objects (EXPUNGE,
  REPLACE, MOVE out of a shared account, mailbox, object and collection deletes, and an object a PUT or MOVE
  overwrites, from every protocol) first keeps a copy in `held/<account>/` (`.eml`, `.ics`, `.vcf`, each with a
  `.json` record of its place, time and, for an object, the `origin` that removed it); the user still sees it go. A
  removal whose copy fails fails too. Retention skips held accounts; a held account cannot be deleted. Once released,
  the next run deletes its copies. Processes re-read holds every `[hold] refresh`.
- Exports (offboarding): every message, calendar and contact object and held copy of a principal, under
  `exports/<id>/` with a `manifest.json`; the account is unchanged.
- Tombstones: with `[tombstones] max_age`, each run records where every change log stands and trims the log back to
  the newest record older than the bound. A client last synced before that does a full resync: IMAP QRESYNC gets a
  VANISHED superset (RFC 7162 §3.2.5.1), JMAP `cannotCalculateChanges`, CalDAV/CardDAV an invalid sync token
  (RFC 6578). Unset, nothing is trimmed.
- Audit: policy changes, holds and releases (with who), held-copy deletions, exports and runs, under `state/audit/`.
- State (policies, holds, audit, exports, the last 50 run reports, change-log checkpoints, the lease) lives in the
  archive store under `state/`, one object per record, so a cluster on S3 shares it.

### Admin API

`/api/v1/retention`, operators only (the admin token or an operator's session); JSON bodies, RFC 9457 errors.

| Route                                                           |                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /status`                                                   | archive location, interval, last run, next run, counts                                                                                                                                                                                                             |
| `GET, POST /policies`; `GET, PUT, DELETE /policies/:id`         | `{ scope, mailbox, days, archive }`; scope `{type:'install'}`, `{type:'tenant',tenant}`, `{type:'principal',principal}` (id, login or address); mailbox `{type:'all'}`, `{type:'role',role:'Trash'}`, `{type:'name',name}`; one policy per scope and mailbox (409) |
| `GET, POST /holds`; `GET /holds/:id`; `POST /holds/:id/release` | `{ scope, reason }`, scope tenant or principal                                                                                                                                                                                                                     |
| `GET /audit?limit=`                                             | newest first                                                                                                                                                                                                                                                       |
| `GET, POST /runs`; `GET /runs/:id`                              | `POST {dryRun}` starts a run, 202 `{ id, status: 'running' }` (409 while one runs); `GET /runs/:id`: running, the report with `status: 'done'`, or `{ status: 'failed', error }`                                                                                   |
| `GET, POST /exports`; `GET /exports/:id`                        | `POST {principal}` answers 202; the record shows progress                                                                                                                                                                                                          |
| `GET /exports/:id/download`                                     | a `done` export as a tar archive (`application/x-tar`) of its files, named by their paths below `exports/<id>/`; 409 for one that is running or failed; audited as `export-download` |

CLI: `haraka store retention [--dry-run]`, `haraka store export <login>` (haraka-suite).

### Public API

- `createRetention(options)` → `Retention` (`hold`, `attach`, `handle`, `run`, `start`, `stop`, `state`).
- Archive stores: `ArchiveStore`, `createFsArchive`, `createS3Archive` (over `haraka/blob-s3`'s client),
  `createMemoryArchive`; `segment`, `checkKey`, `readJson`, `writeJson`, `listAll`.
- Parts: `createHoldGuard`, `runRetention`, `exportAccount`, `createScheduler`, `createRetentionState`,
  `retentionHandler`, `policyFor`, `purgeOlder` comes from `haraka-suite/store`.
- `retentionConfigShape`, `RetentionConfig`; types `Policy`, `Hold`, `AuditEvent`, `ExportRecord`, `RunReport`.

### Configuration

`retention.ini`:

| Key                    | Default                                                   |
| ---------------------- | --------------------------------------------------------- |
| `[main] enabled`       | `false`                                                   |
| `[main] interval`      | `24h`                                                     |
| `[archive] store`      | `fs`; `s3` uses store.ini `[s3]` endpoint and credentials |
| `[archive] dir`        | `store/archive` (fs, under the install root)              |
| `[archive] bucket`     | store.ini `[s3] bucket` (s3)                              |
| `[archive] prefix`     | `retention/` (s3)                                         |
| `[hold] refresh`       | `10s`: a hold set on another node applies within this     |
| `[tombstones] max_age` | `0s` (keep all)                                           |

A cluster needs `store = s3` (or a directory every node shares).

### Metrics

`haraka_retention_messages_deleted_total`, `haraka_retention_deleted_bytes_total`,
`haraka_retention_messages_archived_total`, `haraka_retention_held_copies_total{kind}`,
`haraka_retention_tombstones_trimmed_total`, `haraka_retention_runs_total{mode,result}`,
`haraka_retention_exports_total{result}` (docs/METRICS.md).

### Depends on / used by

- Depends on: `haraka/core`, `haraka-suite/store`, `haraka-suite/groupware`, `haraka/blob-s3`, `@haraka/config`.
- Used by: `haraka-suite` (the `store` service).

### Tests

```sh
timeout 120 npm run test:file -- packages/kernel/suite/test/retention/*.test.ts   # the S3 cases start adobe/s3mock (Docker)
```

`holdTests` and `groupwareHoldTests` in `conformance/store/hold-kit.ts` run the store side on every driver.

### Limits and gaps

- An overwrite (a PUT replacing a calendar object, a MOVE onto an existing name) is not a removal: a hold keeps no
  earlier version.
- An export cut off by a restart stays `running` with an `updatedAt` that stopped; start it again.
- Archived and exported files are not encrypted by this package; use the object store's encryption.

## DMARC aggregate reports (`src/dmarc`)

Reads the aggregate reports (RFC 7489 §7.2) mail providers send to a domain's `rua` addresses, keeps their numbers in the
directory database and files the mail. The `auth` service holds it, because the tables are the directory's (schema v10, v11);
operator guide: `docs/guide/dmarc-reports.md`.

### What it does

- Intake: local delivery asks `ReportIntake` (`reportIntakeRef`) before the account's Sieve script. A message to a `rua`
  address of a local domain with `DomainInfo.dmarcReports`, while `dmarc_reports.ini [main] enabled` is true, is parsed;
  a report is stored, and delivery files the message as read in `[main] folder` (a `fileinto :create` with `\Seen`).
  Anything else, and any error, is delivered as before. The `rua` addresses come from `_dmarc.<domain>` through the
  server's DNS service, cached for the record's TTL.
- Parser (`parse.ts`, `report-xml.ts`): the first gzip or zip attachment (else a bare XML part), expanded within 5 MiB
  compressed, 50 MiB and a 200:1 ratio, the first zip entry only; XML read by a strict reader with no DOCTYPE subset and
  no entities but the predefined ones. `report-xml.ts` is a port of the report handling of dmarcagg.py, with its
  repairs; `THIRD-PARTY-NOTICES.md` has its licence.
- Store (`store.ts`): `dmarc_reports`, `dmarc_records`, `dmarc_auth` and `dmarc_failures` (the newest 1000); the queries
  behind `GET /api/v1/directory/domains/:name/dmarc/...` and `haraka dmarc summary`.
- Retention: `keep_days` after a report's period ends; the store service's daily GC job calls `DmarcService.purge`.
- Alerts (`alerts.ts`, `alert-store.ts`, schema v11 `dmarc_alerts`): `evaluate` turns the facts the store reads into
  conditions; the store reopens, updates or closes the one row per (domain, kind, item). `AlertEngine` runs per domain,
  serialised: after a stored report (debounced to 10 minutes per domain) and in the daily GC job (`evaluateAll`, which
  also closes the alerts of a domain whose switch is off). `notice.ts` writes the `[alerts] notify` mail through
  `queueSystemMail`, in the domain's language. The routes are `dmarc-admin.ts`.

### Public API

`createDmarcService` (the store and the intake), `DmarcStore`, `parseDmarcReportMail`, `runDmarcCli`.

### Depends on / used by

- Depends on: `@haraka/message-index` (the MIME tree), `haraka-suite/auth` (the SQL database, the directory), `haraka/core`
  (the DNS service).
- Used by: the `auth` service (provides `dmarcServiceRef` and `reportIntakeRef`), `deliver`, `store` (GC), the CLI.

### Standards

RFC 7489 §6.2, §6.3, §7.2 and Appendix C, RFC 8601 (Authentication-Results), RFC 6068 (`mailto:`). Source: John
Levine's dmarcagg.py (BSD-2-Clause).

### Tests

```sh
timeout 120 npm run test:file -- 'packages/kernel/suite/test/dmarc/*.test.ts'
DMARC_SAMPLES=<dir of .eml reports> npm run test:file -- packages/kernel/suite/test/dmarc/parse.test.ts   # real reports; not in the repository
```

### Limits and gaps

- No failure reports (`ruf`), no TLS-RPT, no alerts; a directory that is LDAP only keeps no reports.

## Webmail (`src/webmail`)

A JMAP-only webmail for Haraka: a single-page app (Preact) and the service that serves it at `/webmail` on the
shared HTTP listener in the server process. The interaction model follows Fastmail's web client: a full-width list
(reading pane optional), conversations, keyboard shortcuts (`?` lists them), search operators, undo for every action, undo send. The app talks
only to `haraka-suite/jmap` and signs in through `haraka-suite/auth`'s `/auth` endpoints.

### What it does

- Service: serves the built app from memory with ETag/304, brotli/gzip and immutable caching of hashed files; serves
  `/webmail/config.json` from `webmail.ini` (hot reload); sends a strict CSP, `X-Frame-Options: DENY`, nosniff,
  no-referrer, COOP/CORP and Permissions-Policy; refuses path traversal; in a repository checkout builds the app at
  start when `ui-dist/` is missing or older than the app's sources (esbuild), into a sibling directory swapped in by
  rename; when that build fails (the server cannot write to the checkout) the health detail and the 503 say what to
  run as which user (`haraka quickstart` builds the apps beforehand for the user running it). The published package
  ships the app built (`npm run build` runs `build:ui`).
- JMAP client: session, per-microtask batching split by `maxCallsInRequest`, back-references, upload/download, push
  over EventSource with reconnect and resync through `/changes` and `/queryChanges`; a stream silent for two pings,
  or still open when Safari shows the page again (back-forward cache, tab switch), reconnects at once. A start
  request unanswered for 15 s, or when the page is shown again, is retried.
- Mail: folder tree with counts; conversation list (collapseThreads, paged on demand, virtual list), full width with
  the conversation opening in its place ("n of N", Back) or a remembered reading pane; tabs All, Unread, Flagged,
  VIPs (contacts with the `VIP` keyword); sort and grouping; message cards with folder chips and details; selection,
  bulk actions and drag to folders; optimistic archive, delete, move, spam, flag and read with Undo; folder create,
  rename, move, delete; per-message reply, forward, mark unread, show source (the first MiB, raw 8-bit bytes kept) and `.eml`
  download; Unsubscribe on a mailing list message (its `List-Unsubscribe` HTTPS page in a new tab, else a message to
  its mailto address; other schemes are not offered); quota meter.
- Tab: while the Inbox has unread conversations and is not on screen (another folder is open, or the tab is in the
  background), the title is `Inbox (n) – <title>` and the favicon carries the count on a red badge (`99+` above 99); opening the
  Inbox, or coming back to a tab that shows it, clears both. It follows the push, as the list does.
- Compose: in the main pane; a split Send button (send later); autosaved drafts, attachments (picker and drop), identity switch with signature swap, rich text, address
  suggestions from mail and JMAP Contacts, send later, `$answered`/`$forwarded`, Sent move. Send closes the pane at once
  and the message gets a toast with the undo window (server-side HOLDFOR when the server offers `maxDelayedSend`, else
  in the client): a countdown and Undo, which reopens the draft as it was (`z` undoes the newest send). Several sends
  can wait at once; three toasts show and the older ones fold into `+N sending`. A sent message reads `Message sent`
  for a few seconds; a refused one stays with its reason and Open draft.
- Shell: an app rail (Mail, Calendar, Contacts; a sidebar toggle), a top bar with one search box scoped to the app
  (mail, calendar events, contacts), keyboard shortcuts, share notices, settings and an account menu (appearance,
  sign out); panels on a grey page; labelled toolbar buttons.
- Phones (700 px wide or less): one pane at a time; a top bar with the folder drawer, search, Compose and the account
  menu; the conversation and compose take the whole screen (Back, Close); a right swipe from anywhere goes back
  from a conversation, contact or file to its list, and opens the folder drawer from a list, the calendar and
  settings; a left swipe closes the drawer; compose takes no swipe. The drawer and the open conversation follow
  the finger and settle by distance (30% of the width) or flick speed. A swipe never starts in a text field, over
  selected text, with two fingers, or where it scrolls a wide message sideways. Over an HTML message WebKit runs no
  listener in its frame (sandboxed without scripts), so only the header and a 40 px strip on the frame's left edge
  take the swipe there. The drawer owns a history entry: the system Back closes it. The open conversation has one
  bar (Back, Archive, Delete, previous and next with the position, More actions: Move to, Mark read, Flag, Spam) and
  a bottom bar (Reply, Reply all, Forward); the messages run edge to edge, each header shows the sender and the
  date, and Details holds the recipients, folder and full header; a message's own menu (⋯) holds the actions
  that are its own. 44 px touch targets; fields at 16 px on
  touch screens so iOS does not zoom; the page reaches into the safe areas (`viewport-fit=cover`) and pads them. In
  the calendar the week's day headings show the weekday over the date, so seven days fit across.
- Context menus: our own menu on every object (conversation rows, folders, the app switcher, people in a message,
  calendars, events, contacts, address books, shared items); text fields keep the browser's. Keyboard: the
  context-menu key or Shift+F10, arrows, type-ahead, Enter, Escape; submenus (Move to, Colour); acts on the selection;
  hides what `myRights` forbid.
- Search: free text and `from: to: cc: bcc: subject: body: in: has: is: before: after: larger: smaller:`, quotes,
  `-`, `OR`, parentheses; matches highlighted from SearchSnippet/get as text.
- Calendar (draft-ietf-jmap-calendars-35, when the session offers it): day, week, month and agenda views with
  keyboard shortcuts; the week starts by locale or by choice; working hours (9–17) shaded, the views open at 8:00;
  a now line with its time; a mini month; an event popover (details, Edit, Delete); event search; calendars with colours, show/hide, rename, new, delete; an event editor (all day, time zones,
  repeat presets and custom rules, alerts, location, description, participants as a list); drag to move and resize;
  "this event / this and following / all events" for repeating events; occurrences expanded by the server; live
  updates by push; CalendarAlert notifications.
- Contacts (RFC 9610): address books and a VIPs group; a list sorted by name, with letter headers and server search;
  card view (Write, Invite, Call, VIP; the latest mail with them and their upcoming events) and editor (names,
  emails, phones, addresses, organisation, notes, photo); "Add to contacts" from a message.
- Invitations: events with participants send invitations and updates (`sendSchedulingMessages`, on by default);
  invited users answer Yes / Maybe / No in the event's popover, its right-click menu, the event dialog or on the invitation card a text/calendar part shows in a
  message (CalendarEvent/parse), which also marks updated and cancelled invitations.
- Sharing (RFC 9670, jmap-mail-sharing, Haraka Delegation): other people's and shared accounts' folders, calendars
  and address books in the sidebar by owner, with subscribe; they open in the usual screens (`#/account/<id>/…`),
  showing only actions `myRights` allow; a Share dialog on own folders, calendars and address books (people and
  groups, plain-word levels); share notifications with a link that subscribes; Settings > Delegation (Mail,
  Calendars, Contacts levels and send as / on behalf); the From picker offers addresses the user may send from; the
  company directory as a read-only, searchable address book.
- Account menu, when the admin UI answers at `admin_url`: "Account & security" for every user (its My account page:
  password, app passwords, two-step sign-in, passkeys, sign out everywhere), and "Admin panel" for an `operator` or
  `tenant-admin`. The roles come from the admin UI's API (`GET <apiUrl>/me` with the shared `/auth` cookie), so the
  admin UI opens signed in. While something waits there (`GET <apiUrl>/todo`: held posts, failing DNS checks, failed
  certificate orders), the account button shows a red dot and the "Admin panel" entry its count, read on load and on
  every navigation. Without the admin UI (`haraka-suite/admin-ui` not in `config/services`) users cannot change
  their own password.
- Settings: identities, VacationResponse, connected apps (OAuth/MCP clients, with Disconnect), sign out everywhere (every session, connected app and app password), appearance (dark mode) and language, remote images, shortcuts, and a Sieve filter editor (rules ↔
  Sieve through JMAP Sieve, with a raw editor).
- Language: Settings > Appearance > Language is Automatic, English or Français (Canada): the account's `WebmailSettings.language`,
  so it follows the user to every device. The app takes `?lang=`, the setting, the language the device remembers
  (`localStorage` `haraka.language`), `navigator.languages`, the session's `defaultLanguage`, then English. French is a
  lazy chunk per namespace; the service worker holds both languages and reads its own from IndexedDB. Contributor guide:
  `docs/dev/localization.md`; user guide: `docs/guide/languages.md`.
- Remote images: Settings > Remote images chooses Ask (default), Always or From people I know (an address in any
  address book, the Autosaved one included, or in the To, Cc or Bcc of a message in Sent; looked up once per session).
  A blocked message offers "Load images" and "Always load from <sender>", which adds the From address to a list
  Settings shows and removes from. The list and "people I know" count only when the topmost Authentication-Results
  field is this server's (or the trusted front MTA's, the webmail capability's `authservIds`) and shows DMARC pass or
  a DKIM or SPF pass for the From domain itself, since a From address is easy to forge. The
  settings are the account's JMAP `WebmailSettings`, so they follow the user to every device.
- Image proxy: every remote image loads through `GET /webmail/image/<mac>/<url>`, and the message frame's CSP allows
  images only from there, so the sender sees the server's address and a fixed user agent, never the reader's address,
  cookies or referrer. The server fetches only URLs it signed (HMAC-SHA-256 with `data/image-proxy.key`, made on first
  start; `ImageProxy/sign` for a signed-in user, 600 URLs a minute each), at most 1200 image requests a minute per
  client address (429), only from public addresses (`publicFetch`, up to 3 redirects, each
  checked), only raster image types (no SVG) up to 5 MiB in 10 s, and answers with `cache-control: private,
  max-age=600`, `nosniff` and a sandbox CSP.
- Security: DOMPurify plus a sandboxed `srcdoc` frame with its own CSP, remote images blocked until allowed, `cid:`
  images, noopener links; cookie sign-in with an in-memory CSRF token; nothing secret in storage but the S/MIME
  private key, sealed under the user's passphrase.
- S/MIME (`[smime] enabled`, below): signed and encrypted mail read and sent, keys kept in the browser.
- Installable app: manifest (its `name` is the title, so the installed app too is named after the request's host), service
  worker, offline start, notification opt-in (one PushSubscription per device, kept in step with the browser's on each
  load; the worker handles pushes one at a time, and a push that finds no new Inbox mail shows a notification and closes
  it at once).

### Public API

- Service: `service` (`webmailService()`), `webmailService({ prefix?, build? })`. Needs no service refs; provides
  `imageProxyRef` (JMAP's `ImageProxy/sign`). HTTP mounts: `/webmail` (`auth: none`; `/webmail/image/` is the image
  proxy), and `/` exactly, which answers `302 Location: /webmail/` (the query is dropped) so the
  server's bare address opens the webmail; every other path keeps its own mount. Health: `webmail` (fails when the
  app is not built).
- `webmailConfigShape`, `WebmailConfig`, `RuntimeConfig`, `DEFAULT_ASSETS`.
- Scripts: `npm run webmail:build|webmail:typecheck|webmail:dev|webmail:e2e|webmail:e2e:suite|webmail:e2e:filters|webmail:shots -w haraka-suite`.

### Configuration

`webmail.ini`:

| Key                  | Default                                                                                                           |
| -------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `[main] title`       | `Haraka Webmail`; the title of the tab and of the installed app. On one of the server's names it is `<host> mail` |
| `[main] session_url` | `/.well-known/jmap` (another origin must also be in `[csp] connect`)                                              |
| `[main] auth_url`    | `/auth`                                                                                                           |
| `[main] auth`        | `cookie` (sign in through `auth_url`), or `basic` (HTTP Basic straight to JMAP)                                   |
| `[main] undo_send`   | `10s` (0–60 s)                                                                                                    |
| `[main] admin_url`   | `/admin/` (empty = no "Account & security" or "Admin panel" link)                                                 |
| `[main] assets`      | empty = this package's `ui-dist`                                                                                  |
| `[csp] connect`      | extra `connect-src` origins                                                                                       |
| `[smime] enabled`    | `false`; `true` turns on S/MIME (see below) and serves `smime-roots.pem`                                          |
| `[images] allow`     | empty; CIDRs the image proxy may fetch from although not public (a LAN image server)                              |

### S/MIME

Off by default; `webmail.ini [smime] enabled=true` turns it on for every user. All of it runs in the browser
(PKI.js over WebCrypto, loaded on first use); the server stores mail and never sees a key.

- Keys: Settings > S/MIME imports a PKCS#12 file (`.p12`, `.pfx`). The private key is kept in the browser's
  IndexedDB (per user), AES-256-GCM-encrypted under a key derived from a passphrase (PBKDF2-SHA-256, 600,000
  rounds), and unlocked in memory when a message needs it. Import it in each browser you use. Files in the legacy
  3DES/RC2 encryption cannot be read; export with AES (`openssl pkcs12 -export` from OpenSSL 3, without `-legacy`).
- Reading: a banner shows the signer, the verdict (signed; bad signature; expired, untrusted or someone else's
  certificate, with details and "Trust this certificate") and whether the message was encrypted; encrypted and
  opaque-signed messages are decrypted and shown, their attachments saved from the browser. Signatures are checked
  at the time the server received the message, against the Mozilla roots built into Node (served as
  `/webmail/smime-roots.pem`, with NODE_EXTRA_CA_CERTS and the operating system's certificate store) and certificates the user trusts. No revocation check (CRL,
  OCSP).
- Sending: Sign and Encrypt in compose. Signing makes multipart/signed (SHA-256); encrypting makes EnvelopedData
  (AES-256-CBC, RSA PKCS#1 v1.5 key transport) to every recipient and to the sender. The draft the server built is
  sealed and imported in place of the saved draft just before sending.
- Recipients' certificates: collected from signed mail they send, and read from their contact card's `cryptoKeys`
  (vCard KEY, `data:` URIs); a certificate must be valid and chain to a trusted root to be encrypted to.
- Replies to an encrypted message quote its decrypted text and are encrypted again.
- Not supported: OpenPGP (S/MIME only); encrypting to or decrypting with elliptic-curve keys (EC keys sign and
  verify); AES-GCM (AuthEnvelopedData) and 3DES messages; protected headers (the subject is not encrypted).
  Drafts are stored on the server unencrypted. Forwarding a decrypted message does not carry its attachments.
- Sources: RFC 8551, 8550, 5652, 5280, 7292, 8017, 2046, 2231; PKI.js (BSD-3-Clause).

### Standards

RFC 8620 and 8621 (JMAP client), RFC 8551 (S/MIME 4.0), RFC 9670 (sharing, principals), draft-ietf-jmap-mail-sharing, RFC 5322 §3.6.2 (Sender), 9425 (quota display), 9661 (Sieve scripts), 9610 (contacts), RFC 4865 HOLDFOR
through JMAP submission; draft-ietf-jmap-calendars-35 and JSCalendar (RFC 8984, jscalendarbis); Content Security
Policy Level 3.

### Depends on / used by

- Depends on: `@haraka/config/schema`, `haraka` (service types); `haraka/core/rights` (share levels), `preact`,
  `dompurify`, `pkijs` and `asn1js` (bundled into the app).
- Used by: loaded by `haraka` through `config/services`.

### Tests

```sh
node --test 'packages/kernel/suite/test/webmail/**/*.test.ts'
npm run webmail:e2e -w haraka-suite          # Playwright against an in-memory JMAP server: desktop Chromium, an iPhone
                                        # (WebKit, 393x852) and an Android phone (Chromium, 360x780)
npm run webmail:e2e:suite -w haraka-suite    # the app against the real server (npm run e2e:webmail at the root), calendar included;
                                        # the calendar views on both phones; S/MIME between two accounts
npm run webmail:e2e:filters -w haraka-suite  # the filter editor against the suite (desktop and both phones)
npm run webmail:shots -w haraka-suite        # screenshots against the suite into test-results/shots/
npm run webmail:dev -w haraka-suite          # http://127.0.0.1:26080/webmail/  alice@example.com / alice-password
```

The UI components in `ui/` are outside the node coverage gate; Playwright tests them. `PHONE_SHOTS=1` makes the
phone tests write their screenshots (light and dark) to `test-results/phone-shots/`.

### Limits and gaps

- Web Push delivery is not tested end to end (headless Chromium has no push service).
- Rich text has no inline images or tables; no rich-text signatures.

- Sharing: shared calendars show one owner at a time; mail shortcuts are off in another account's folders.
- Calendar: the display zone is the browser's; no undo, no event search; replies are for the whole series.
- Contacts: no groups, no vCard import/export.
- Phones: the mini month's days are 44 px tall but a seventh of the drawer wide (about 31 px on a 360 px phone);
  there is no swipe to archive or pull to refresh.

## Public booking pages (`src/booking`)

Public pages at `/book/<slug>`, on a host of the owner's mail domain, where a visitor books a free time of the owner's calendar: the engine, the JMAP
`BookingPage` and `Booking` methods, the visitor's HTTP routes and the video call seam.

### What it does

- **Pages**: a page per address and mail domain (the domain of the owner's primary address when the page is made; the
  index is in the key-value service), kept with the owner's account as JMAP `BookingPage`: weekly hours in a zone, duration, notice, horizon, buffers, a daily cap, a location, the target
  calendar and the calendars checked for conflicts, a notice mail, a language (`''`: the visitor's own, `en` or `fr-CA`), and whether it is on.
- **Language**: the visitor's page and error pages take `?lang=`, the page's own language, `Accept-Language`, the owner's
  domain default, `i18n.ini [main] language`, then English. The booking keeps the visitor's language: its event text,
  `event.ics` and invitation use it. The owner's notice uses the owner's language (`languageOf.forAccount`).
- **Bookings**: a free slot re-checked under the owner's lock, then the owner's own `CalendarEvent/set` with
  scheduling, so the event, its iMIP invitation and its limits are the ones the owner's clients get. The visitor gets
  a signed link to move or cancel the booking, and a `.ics`.
- **Video calls**: a page may ask for a call per booking (`video: true`). The provider is an optional npm plugin that
  provides `videoProviderRef` (`haraka/core`, `VideoProvider`): at most one per server, and with none loaded the
  bookings go on without a call while the log says so and the admin dashboard counts the pages. The engine writes the
  host's join link into the event (`virtualLocations.video`, the description's `Video call:` line), which the
  owner's webmail and CalDAV clients show; the confirmation, the iTIP messages (`withGuestVideoLinks`, in `sendPlan`)
  and the `.ics` a guest gets carry the guest link, and the host's link never leaves the owner's side.
  `/book/<slug>/j/<token>` lets a guest in from 15 minutes before the start until an hour after the end, then 302s to
  the provider; `/book/<slug>/h/<token>` needs the owner's webmail session, redirects to sign-in otherwise, and 403s
  for anyone else. Both answer the same 404 for an unknown page, a bad link or a cancelled booking.

### Public API

- `BookingEngine` (`bookingEngineRef`): `page`, `slots`, `book`, `booking`, `cancel`, `reschedule`, `join`,
  `videoPages`; `BookingError`, `PublicPage`, `PublicBooking`, `JoinResult`, `VideoRefusal`.
- `bookingHandler`: the `/book` mount, which picks the page's domain from the request's host (`ServiceContext.localDomainOf`); `BOOKING_CSP`, `MAX_BODY`.
- `BookingPage`, `PAGE_DEFAULTS`, `invalidPageProperties`; `SlugRegistry`, `PageAddress`, `ownerDomain`, `VideoPages`; `videoOf`, `guestVideoUrl`,
  `withGuestVideoLinks`, `checkedMeeting`, `httpUrl`, `JOIN_EARLY_MS`, `JOIN_LATE_MS`.
- The provider's contract (`haraka/core`): `VideoProvider`, `VideoBooking`, `VideoMeeting`, `VideoRole`,
  `VideoProviderError`, `joinPaths`, `videoProviderRef`.

### Configuration

`jmap.ini [booking]` (`enabled`, `public_url`, `per_ip`, `per_page`, `window`, `open_per_email`), as
[the guide](../../../docs/guide/README.md#booking-pages) describes. No setting of its own for video: a provider is
loaded by naming its plugin in `config/plugins`.

### Tests

```sh
node --test 'packages/kernel/suite/test/booking/*.test.ts'
```

### Limits and gaps

- One video provider per server, chosen by which plugin is loaded.
- A page's video switch is saved even with no provider loaded: its pages then book without a call, counted in the
  admin dashboard until the plugin is there.

## Admin UI (`src/admin-ui`)

The operator, tenant-admin and self-service web UI, served at `/admin` on the shared HTTP listener in the server
process. A Preact single-page app over the admin APIs: `haraka-suite/auth`'s directory, `/me`, bans and web sessions,
`haraka-suite/onboard` (DNS records, DNS check, DKIM, certificates), `haraka-suite/retention`, `haraka/suppression`, and the server core's queue, metrics and explain routes.

Enable it with a line in `config/services` (after `haraka-suite/auth` and `haraka-suite/onboard`):

```
haraka-suite/admin-ui
```

### What it does

- Service: serves the built app from memory with ETags, brotli/gzip, a strict CSP (no inline script or style),
  `X-Frame-Options: DENY`, nosniff, no-referrer, COOP/CORP; serves `/admin/config.json` from `admin.ini`; in a
  checkout builds `ui-dist/` at start when it is missing (into a sibling directory swapped in by rename); when that
  build fails (the server cannot write to the checkout) the health detail and the 503 say what to run as which user
  (`haraka quickstart` builds the apps beforehand for the user running it). The published package ships the app
  built (`npm run build` runs `build:ui`).
- Sign-in through `/auth` (cookie and in-memory CSRF token), TOTP step, passkey sign-in, sign-out, session expiry.
  The webmail signs in through the same `/auth` cookie, so either app opens the other already signed in.
- "Back to webmail" in the header when the webmail answers at `webmail_url` (its `config.json`).
- Role-based navigation: `operator` sees everything; `tenant-admin` its tenant's domains (DNS records, the check and
  publishing with the tenant's own DNS host credentials; read-only DKIM),
  accounts, groups and aliases; every user their own password, app passwords, two-step sign-in and passkeys.
- Dashboard: readiness checks, traffic from the Prometheus metrics, queue stats.
- Domains: list, create (with `postmaster@` and `abuse@`, aliases of its first admin), delete (they go with it);
  an onboarding wizard (domain → DKIM → records with copy buttons and a zone file → live DNS check → done);
  DKIM rotation; certificates and ACME orders.
- DNS publishing (wizard records step and domain page): "Your DNS is hosted at …" with the zone apex; for Route 53
  and Cloudflare, credentials (Route 53 access key or the server's AWS role, with the zone-scoped IAM policy;
  Cloudflare zone-scoped API token), then Preview changes (create / update / unchanged / conflict / by hand, with the
  reason and the value written), a Replace checkbox per conflict, Apply, then a window that waits for the written
  records: each publishing → published (on the zone's name servers) → visible (through the server's resolver), with
  an elapsed timer, the client host certificate when ACME is on (Waiting for DNS, Ordering…, Issued; a failed order
  gives a sentence for a name not in DNS, an unreachable port 80 or a rate limit, the next attempt, and the CA's own text
  under Details), and checks with backoff (2, 4, 8, 16, then every
  30 s); after 5 minutes it names the records still waiting and the zone's negative TTL, with Keep waiting 5 more
  minutes or Close (the DNS check keeps them pending). Other hosts: the
  host's instructions link, copy buttons, and a zone file to copy or download.
- DNS warnings from onboard's scheduled checks (`/api/v1/onboard/dns-status`, scoped server-side to the user's
  tenant): a banner on every page while any domain has problems, red for missing or wrong required records and
  reverse DNS, amber for advice; each line names the domain (and its tenant, for operators) and links to the
  domain's DNS check with that check highlighted (`#/domains/<domain>/dns/<check>`), or to its publish card
  (`#/domains/<domain>/publish`). A badge on Domains in the navigation (amber while a domain only has advice), a DNS
  column in the domain list and a DNS tile on the dashboard. The status is read again on every navigation, after a
  check or publish, and every 5 minutes.
- To-do badges: `GET /api/v1/todo` puts a red count on the navigation's sections with pending work: held posts on
  "Groups & lists", failing domains on "Domains", failed certificate orders on "Certificates", "Change the generated
  admin password" on "My account"; each says what it counts
  to screen readers. Read on load, on every navigation, after a decision on a held post, a DNS check or publish, a
  certificate order or its refresh, and every 5 minutes. The dashboard opens with a row for each: one per list with
  held posts (`<address>: n held for moderation`), each linking to where it is dealt with; none while nothing waits.
  On "Groups & lists" each list with held posts carries its count in red beside its name, and `Held: n` shows only
  those lists. The count, the dashboard's row and the `n held for moderation` link at the top of the list's page open
  its moderation queue (`#/groups/<list>/held`): a table on a desktop, a card per post on a phone.
- Directory: accounts (individual, shared, resource) with password, quota, addresses, tenant and roles at creation
  (operators may grant `operator`; tenant admins are offered `tenant-admin` only) and on the account page;
  enable/disable, password reset (optionally revoking every app password), app passwords, sign out everywhere; groups and lists (LDAP groups read-only); aliases; tenants.
- Mailing lists (operators, with the `lists` service): on a list's page, make it a mailing list; its settings (who
  may post, Reply-To, Subject prefix, size limit, owners, moderators, open or closed subscription, archive posts (in the list's own mailbox), web archive off, members only or public; a public list's page links its homepage),
  subscribers with their status and bounce count, and held posts (each opens to read) to approve or reject
  (`/api/v1/lists`). Without the service (no `lists` check in `/api/v1/readyz`), the page says it is missing.
- Sharing: on an account's page, who may use it (a shared mailbox's team, a person's delegates):
  people, groups or everyone in the tenant, a plain-word level per kind (mail, calendars, contacts) and a send right
  (as / on behalf); the read/unread mode (per person or shared). Shared mailboxes have no password.
- Queue: filters, paging, retry, detail, delete, and `explain` (decisions and changes).
- Bulk queue (operators): queued mail grouped by MX site, domain, tenant, campaign or egress pool, with counts by
  state, the oldest item, the next attempt and why its deferred recipients failed (the bounce categories), filtered
  by tenant, campaign, pool and domain, a page at a time. Each group suspends (an hour, a day, or until resumed),
  resumes, retries now, moves to another pool, or bounces with a reason; retry, move and bounce can be narrowed to one
  failure category. Each says how many items it changes and asks to confirm (`/api/v1/queue/summary`, `suspend`,
  `resume`, `retry`, `rebind`, `bounce`).
- Egress IPs (operators, with `outbound.ini [shaping] enabled`): each source's address, EHLO name, state, warm-up day
  and caps, what is left of today's cap, and its quarantine with reason and end; the pools with their weights;
  busy sites. Quarantine a source (reason, 15 minutes to 30 days, asks to confirm) and restore it.
- Shaping (operators, the same setting): the live overrides with what they apply to, their limits, origin (the
  automation rule, or Operator), reason and end; clear one (asks to confirm); add a throttle, path or site suspension,
  or source quarantine for a time (`/api/v1/outbound/shaping`).
- Bans: list, ban an address or CIDR for a duration, unban, unlock an account.
- Retention (operators, when `retention.ini` enables `haraka-suite/retention`): the last run with a per-mailbox table, dry
  run and run now; policies (everyone, a tenant or an account; a special-use mailbox, all, or one by name; days;
  archive first); legal holds with reason, who placed and released them; mailbox exports, where they are written and a download of each finished one as a tar archive;
  the retention audit trail.
- Suppression (operators, with the `suppression` service): the suppression list per tenant (empty: the server's
  own) with reason, source, added and expiry; filter by reason and text, add an address or domain, remove, import a
  CSV file and export the list (`/api/v1/suppression`).
- Language: My account > Language (`PUT /api/v1/me/language`; a sign-in without a mailbox account keeps the choice on the device); a domain's page > Language (its default); a list's settings > Language of notices. The app takes `?lang=`, the setting, the device's choice, `navigator.languages`, the default `GET /api/v1/me` reports (`effectiveLanguage`), then English.
- Self-service: password change (optionally revoking every app password), sign out everywhere, app passwords (shown once), TOTP enrolment with a locally drawn QR code, passkeys,
  connected apps (OAuth/MCP grants) with Disconnect; operators see and revoke any account's connected apps.
- Accessibility: labelled controls, focus management, skip link, live status region; mobile layout.

### Public API

- Service: `service` (`adminUiService()`), `adminUiService(options?)`. Needs no service refs. HTTP mount: `/admin`
  (`auth: none`; the APIs it calls check the session).
- `adminConfigShape`, `AdminConfig`, `RuntimeConfig`, `DEFAULT_ASSETS`.
- Scripts: `npm run admin-ui:build|admin-ui:typecheck|admin-ui:dev|admin-ui:e2e -w haraka-suite`.

### Configuration

`admin.ini`:

| Key                  | Default                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `[main] title`       | `Haraka Admin`; shown on a Host that is not one of the server's names, on one of them `<host> admin` |
| `[main] auth_url`    | `/auth`                                                                                              |
| `[main] api_url`     | `/api/v1`                                                                                            |
| `[main] webmail_url` | `/webmail/` (empty = no "Back to webmail" link)                                                      |
| `[main] assets`      | empty = this package's `ui-dist`, built at start in a checkout                                       |
| `[csp] connect`      | extra `connect-src` origins                                                                          |

### Standards

RFC 9457 (problem details from the APIs), RFC 4314 rights (through `haraka/core/rights` presets), RFC 6238 (TOTP enrolment), RFC 1035 §5.1 (zone file output), W3C WebAuthn,
the Prometheus text format.

### Depends on / used by

- Depends on: `@haraka/config/schema`, `haraka` (service types); `preact`, `uqr` (bundled into the app). Its tests run
  the real server with `haraka-suite/auth`, `haraka-suite/autoconfig`, `haraka-suite/onboard` and `haraka/core`. The sharing routes
  are `haraka-suite/auth`'s (`/api/v1/accounts/:account/shares`, `/sharing-settings`).
- Used by: loaded by `haraka` through `config/services`.

### Tests

```sh
node --test 'packages/kernel/suite/test/admin-ui/**/*.test.ts'
npm run admin-ui:e2e -w haraka-suite    # Playwright against the real server (npm run e2e:admin at the root)
npm run admin-ui:dev -w haraka-suite    # the real server with the UI on http://127.0.0.1:31500/admin/ (credentials printed)
```

The UI components in `ui/` are outside the node coverage gate; Playwright tests them.

### Limits and gaps

- The dashboard shows no outbound traffic: outbound exports only an error counter.
- Banning an allow-listed target answers 500 from the auth API; the UI shows "The server answered 500".
- Account locks cannot be listed; unlock is by username.
- No audit view; admin changes are only logged.

## Quickstart, Docker image and Compose (`src/bundle`)

Packaging for the whole suite: `haraka quickstart <domain>` writes a working install, and `docker/` holds the
Dockerfile, the container entrypoint and a Compose example. It runs once, before the server; the `haraka` CLI
dispatches `haraka quickstart` to it.

### What it does

- `quickstart` writes an install root for one domain:
  - `config/services`: `haraka-suite/auth`, `haraka-suite/onboard/dkim` (the DKIM keys every signer uses), `store`, `smtp`,
    `haraka-suite/managesieve`, `deliver`, `lists`, `outbound`, `haraka-suite/imap`, `haraka-suite/pop3`, `haraka-suite/jmap`, `haraka-suite/mcp`,
    `haraka-suite/dav`, `haraka-suite/webmail`, `haraka-suite/autoconfig`, `haraka-suite/onboard`, `haraka-suite/admin-ui`; `mcp.ini` turns
    the MCP endpoint (`/mcp`) on.
  - `config/plugins`: `spf`, `dkim`, `arc`, `dmarc`, `auth_results`, `junk`, `junk_classify`, `dkim_sign`.
  - Listeners: MX 25 (STARTTLS, no AUTH), submission 587 (STARTTLS, AUTH required), submissions 465 (implicit TLS,
    AUTH required), IMAP 143/993, POP3 110/995, ManageSieve 4190, HTTPS 443. With `--port-offset`, `autoconfig.ini`
    names the offset ports, so client settings, SRV records and URLs name the ports the listeners use.
  - Store: SQLite accounts with blob-pack (`--blob pack`, the default) or blob-fs, FTS5 search, all under `data/`; the
    queue under `queue/`; an SRS secret and an auth `secret_key`, written with restricted file modes.
  - `config/arc.ini`: `[seal] domain=<domain>`, so mail the install forwards (aliases, groups, Sieve redirects) is
    sealed with ARC as the domain, signed with its DKIM key (no new DNS record).
  - No display name is written: on each of the server's own host names the webmail is `<host> mail` and the admin UI
    `<host> admin`, and clients show each address's own domain (`webmail.ini` and `autoconfig.ini [main] name` unset).
  - The first operator (`admin@<domain>` by default, password generated and printed once; `--password-file <path>`
    writes it to a file with mode 0600 instead, for unattended installs whose output ends up in logs) and, in a
    new SQLite directory, the domain's role addresses: `postmaster@` and `abuse@`, aliases of the operator.
  - A DKIM key, a self-signed certificate for the host, the DNS records as a zone file, and a DNS check run
    on the zone's name servers only (no PTR or MTA-STS fetch), so the server's resolver caches no "no record" answer
    before the records are published; skipped when no name server of the zone answers.
  - The webmail and admin UI apps of the checkout it runs from (`npm run webmail:build` and `npm run admin-ui:build` in
    haraka-suite): a server started later from a tree it cannot write to (a service user, a read-only tree)
    finds them built. An installed package ships them built, so there is nothing to run; a directory the user cannot
    write to, or a failing build, prints the command to run as the owner, and the two apps answer 503 until then.
  - Calendars and contacts: `haraka-suite/dav` at `/dav/`; the output lists the CalDAV and CardDAV URL and the Apple
    profile link. Each account's default calendar and address book are created by the groupware store on first use.
- `docker/Dockerfile`: `node:26-slim`, non-root, read-only root filesystem; the build stage compiles all workspace
  packages to `dist/*.js`, builds the webmail and admin-ui bundles, rewrites workspace `exports`/`bin` to `dist/*.js`,
  and strips `src/` (`tools/dist-stage.ts`) so the runtime image executes compiled JS with no runtime TypeScript
  stripping. It keeps the production dependencies without type declarations and source maps, and runs on the build
  machine's platform for every target, so a native addon compiled there fails the build; a package's per-platform
  `prebuilds/` (haraka-plugin-syslog's) pass. The workspace manifest's `optionalDependencies` keep that plugin in the
  image, as no published package installs it (its install script compiles where it ships no prebuild). Each release
  pushes it to `ghcr.io/haraka/haraka` for amd64 and arm64 (`.github/workflows/release.yml`, job `docker`).
  `entrypoint.sh` runs `packages/kernel/suite/dist/bundle/cli.js quickstart` into `/data` on first start
  (`HARAKA_DOMAIN`, `HARAKA_HOST`, `HARAKA_ADMIN`, `HARAKA_PUBLIC_IPS`), then
  `packages/kernel/suite/dist/cli.js -c /data`. The admin password is generated and written to `/data/admin.password` in
  the volume (mode 0600,
  `--password-file`): a password on a command line is readable by every process of the host while quickstart runs.
  Read it with `docker compose -f packages/kernel/suite/docker/compose.yaml exec haraka cat /data/admin.password`,
  then change it in the admin UI.
- `docker/compose.yaml`: the suite with all capabilities dropped and a named volume; a `filter` profile adds Rspamd and
  Valkey.
- `docker/DOCKERHUB.md`: the Docker Hub overview page (absolute links only), published by
  `.github/workflows/dockerhub-readme.yml`.

### Public API

- `quickstart(options, seams)` (`seams.authority`: an `AuthorityFinder`, default `findAuthority(seams.dns)`) → `QuickstartResult` (`dir`, `admin`, `password`, `records`, `doctor`).
  `options.passwordFile` writes the password to that file instead of the output.
- `quickstartFiles(options)`, `autoconfigSections(host, ports)`, `portsOf(plan)`, `generatedPassword()`,
  `ini(sections)`, `UI_PACKAGES` (the browser apps beside this package), `buildUiPackages()` → `{ built, notices }`.
- `runQuickstartCli(argv, io)`, `QUICKSTART_USAGE`; `io.buildUi` replaces `buildUiPackages()`:

```
haraka quickstart <domain> [--dir <path>] [--host <name>] [--admin <address>] [--password <secret>]
                           [--password-file <path>] [--ip <address>]... [--listen <address>] [--blob pack|fs]
                           [--port-offset <n>] [--no-doctor] [--force]
```

### Configuration

None of its own; it writes the install's config files.

### Standards

None of its own; the records and settings it writes follow `haraka-suite/onboard` and `haraka-suite/autoconfig`.

### Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/auth`, `haraka-suite/autoconfig`, `haraka-suite/onboard`,
  `haraka`; the install it writes also uses `haraka-suite/dav`, `haraka/mailauth` and `haraka-suite/pop3`.
- Used by: `haraka` (`haraka quickstart`).

### Tests

```sh
node --test 'packages/kernel/suite/test/bundle/**/*.test.ts'
npm run quickstart -- example.com --dir /tmp/hq --port-offset 30000   # then: npx haraka-suite -c /tmp/hq
docker build -f packages/kernel/suite/docker/Dockerfile -t haraka:4 . && node conformance/admin/docker/smoke.ts haraka:4
```

`quickstart.test.ts` builds this checkout's browser apps through the real `npm run <app>:build`, boots the real server
from a written install and checks SMTP submission, local delivery, IMAPS SEARCH, HTTPS webmail and admin, the JMAP
session, autoconfig, the onboard API and DAV discovery (well-known redirect, principal, default calendar and address
book, the Apple profile), `--password-file`, and the UI build notices. `docker-smoke.test.ts` checks the smoke
runner's hardened run arguments and the entrypoint's command lines (a stub `node` records them). The container run
is `.github/workflows/docker.yml`, on changes to `docker/` (except `DOCKERHUB.md`), the smoke runner or the image
workflows.

### Limits and gaps

- The certificate is self-signed until `onboard.ini [acme] enabled = true` or a real certificate is installed.
- The DNS records must be published by hand.

Details: [docs/guide/README.md](../../../docs/guide/README.md).

## Sieve delivery (`src/sieve`)

Runs `@haraka/sieve` scripts in the local delivery step, in the server process. ManageSieve and JMAP edit scripts
through the same script store.

### What it does

- Delivery (`createSieveRunner`): the account's active script (cached per worker when backed by `metadataScriptStore`,
  invalidated on `metadata` `ChangeBeacon`s; released by `close()`), vacation (RFC 5230 checks, `<>` sender,
  NOTIFY=NEVER, per handle and sender tracking), mailto and pluggable custom notifications (`notifyMethods`), duplicate
  tracking, the JMAP VacationResponse, a redirect loop guard, `redirect :list` (`listValues`), `redirect :notify`/`:ret`
  (downgraded on unverified senders by the backscatter rule), mailbox/server metadata (`getMetadata`, hiding
  `/private/vendor/haraka/*` internal secrets); spam and virus scores from the check findings. With `shared`,
  `mailboxexists` and `metadata` on another account's mailbox respect the script owner's ACLs (RFC 5490).
- Forwarding: redirects and vacation replies go to the outbound queue (`local` class for our own domains, `remote`
  otherwise), with SRS0/SRS1 rewriting of the sender (`haraka/queue`'s SRS) when an SRS secret is set. The
  sender of a message whose envelope sender was not verified gets an SRS address under a derived key (same format);
  `srsLookup` tells it apart, so the SMTP session can refuse bounces to it. A `seal` option
  (`ForwardSeal`, the server's ARC sealer from `haraka/mailauth`) reads each forwarded body as it goes out and puts its
  header block on top; a sealer that fails leaves the forward as it was.
- Before acceptance: the runner's `refusal(script, input)` reports the script's `reject`/`ereject` without side
  effects (no vacation, notify or duplicate tracking); `SieveInput.autoReply: false` sends no vacation response (an
  unverified sender).
- Script storage in account METADATA under `/private/vendor/haraka/sieve`, with RFC 5804 response codes as error
  codes and quotas (scripts, bytes, name length).
- JMAP Sieve: `SieveScript/get`, `/set` (activate/deactivate on success), `/query`, `/validate`.

### Public API

- Storage: `sieveScriptStoreRef` (provided by `haraka-suite/managesieve`), `metadataScriptStore`, `ScriptStore`,
  `ScriptError`, `checkName`, `DEFAULT_SCRIPT_LIMITS` (256 KiB, 64 scripts, 512-byte names), `SIEVE_METADATA_ROOT`.
- Delivery: `createSieveRunner`, `sieveDeliverySeams({ services, me, log, srs?, runner? })` (the deliver step's
  `sieve` and `forward` seams from `storeServiceRef`, `queueStoreRef`, `directoryServiceRef`, the `seal` option and
  `sieveScriptStoreRef`), `defaultSpam`, `defaultVirus`, `JMAP_VACATION_ENTRY`, `metadataTrackingStore`.
- Forwarding: `createQueueForward`, `createQueueSender`, `REDIRECT_HEADER`, `ForwardSeal`.
- IMAP Sieve (`createImapSieveRunner`, `DEFAULT_IMAPSIEVE_LIMITS`): RFC 6785 scripts resolved via
  `/shared/imapsieve/script` (admin/global only) and `/private/imapsieve/script` METADATA on IMAP `APPEND`, `COPY`,
  `MOVE`, `REPLACE`, and `STORE` events, exposing `imap.user`, `imap.email`, `imap.mailbox`, `imap.cause`, and
  `imap.changedflags`, capped at 10 MiB per message and 100 messages per event by default.
- JMAP: `sieveMethods`, `sieveCapabilities`, `JMAP_SIEVE_CAPABILITY`.

### Configuration

None of its own. The `deliver` service passes `deliver.ini [srs] secret` (SRS for redirects and forwards).
