# @haraka/store

The mail store layer: `AccountStore`/`StoreService` and the four driver interfaces (mail store, blob store, search
index, notifier), the shared store engine, the groupware store service, and in-memory drivers. The server's built-in
`store` service (in `haraka`) creates it in the server process; IMAP, POP3, JMAP, ManageSieve, the deliver step and
DAV reach it through `storeServiceRef` and `groupwareServiceRef`.

## What it does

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

## Public API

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
- Errors: `StoreError` with codes mapped to RFC 5530 response codes (from `@haraka/core/blob`).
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

## Configuration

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

## Standards

The store side of RFC 9051 and 3501, 7162 (CONDSTORE/QRESYNC), 4315 (UIDPLUS), 6851 (MOVE), 8508 (REPLACE), 5256
(SORT/THREAD), 5464 (METADATA), 4314 (ACL storage), 6154 (special-use), 8474 (OBJECTID), 8514 (SAVEDATE), 5032,
3516 (BINARY), 4469 (CATENATE part resolution) and 5530 (response codes). Groupware: RFC 4791, 6352, 6578, 6638.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/message-index`, `@haraka/groupware`.
- Used by: `haraka`, `imap`, `pop3`, `jmap`, `managesieve`, `deliver`, `sieve`, `rspamd`, and the drivers
  `store-sqlite`, `store-postgres`, `blob-pack`, `blob-s3`, `search-fts5`, `search-postgres`, `notify`.

## Tests

```sh
node --test 'packages/storage/store/test/**/*.test.ts'
PROPERTY_RUNS=200 node --test packages/storage/store/test/memory-model.test.ts
```

On the 100% coverage list. `conformance/sharing/` (`matrixTests`, `sharingTests`, `shareIndexTests`) and
`conformance/store/per-user-kit.ts` (`perUserTests`) run against every driver. The conformance kit in `conformance/store/` (`contractTests`, `runStoreModel`,
`backupTests`, `upgradeTests`, `holdTests`, `groupwareHoldTests`, `storeCrashTest`, `blobStoreConformance`, `notifierConformance`, `groupwareTests`)
runs against every driver.

## Limits and gaps

- `quota()` reports usage with `limit: null`; limits are the directory's (`@haraka/auth`). `StoreServiceOptions.quota`
  (the directory's STORAGE and MESSAGE limits) is enforced on append, copy and replace (`STORE_OVER_QUOTA`), for every
  caller; JMAP uploads not yet in a message are not counted.
- `AccountStore.myRights` (system opens) returns the owner's rights; protocols get checked rights from the
  sharing views.
- QRESYNC `seqMatch` is ignored.
- Tombstones are trimmed only by `@haraka/retention`'s `[tombstones] max_age`; unset, nothing calls `trimTombstones`.
- Groupware: deleting a very large collection is one commit past the step budget.
