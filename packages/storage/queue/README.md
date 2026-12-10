# @haraka/queue

The `QueueStore` contract, the outbound hook types and the filesystem queue store. The server process (and each
worker when `nodes` > 0) opens the store; SMTP acceptance enqueues into it, and `@haraka/outbound` and the local
deliver step lease from it.

## What it does

- Defines `QueueStore`: durable `enqueue` before the 250, `enqueueMany` (many messages, all or none; the SQL stores
  write them in one blob and one transaction), per-destination `lease`/`ready`, `complete`/`defer`/
  `release`/`quarantine`, the admin calls (`get`, `list`, `retryNow`, `remove`, `suspend`, `suspension`, `rebind`, `bounceMatching`, `stats`, `summary`) and `onReady`
  wake-ups. The contract (durability, leases, terminal events, no loss and no duplicates across crashes) is TSDoc on
  the interface.
- Optional `hint(target)` for stores several processes share: a wake-up from outside (a change feed). `hintQueue(store,
target)` reaches every worker: a supervised worker sends a `QUEUE_HINT` message, which the supervisor passes to
  every worker.
- Terminal-event rule (`AttemptEnd`): every attempt reports each recipient once as `delivered`, `bounced` or
  `deferred`, or the item once as `delayed` after a `send_email` DELAY.
- `createFsQueueStore`: one file per item and destination, state in the file name, a rename of the exact name read as
  the claim, so several worker processes share one directory without lock files.
- Content changes write a new revision through a temp file, fsync it, rename it and fsync the directory; concurrent
  enqueues share the directory fsync.
- Reads a Haraka v3 queue directory in place (both v3 name forms); a v3 item is rewritten in the native format on its
  first content change.
- Watches the directory for other processes' changes (the watch is live before `opened` resolves), rescans every
  `rescanMs`, removes stale temp files, renames
  unreadable files to `error.<name>`, and shares suspensions through `.suspended.json`.
- `exclusive: true` (single process, `nodes=0`) keeps leases in memory: a delivery costs one unlink and a grouped
  directory fsync.
- `partition: { index, count }` (the workers of `nodes` > 0): the store leases, announces and expires only the items
  whose id hashes to its index (`partitionOf`, FNV-1a), and its watch and rescans skip the others by name, so a change
  costs only its owner a read. Leases stay in memory as with `exclusive` (after a worker crash its leased items are
  ready again, with no `deferred` for the lost attempt). An item another worker enqueues reaches its owner through the
  watch. Admin calls read the whole directory. A dead worker's items wait for its restart (the supervisor restarts the
  same index).
- `holdUntil` on an item keeps it from being leased before that time.
- Campaigns and egress pools: the store copies the request's `tenant`, `campaign` and `pool` into each item's
  `Destination` (`queuedDestination`), so each tenant, campaign and pool of a domain is a ready queue of its own: the
  scheduler shares a busy domain out between them. `QueueFilter` takes `campaign` and `pool`; `suspend` takes a domain,
  a tenant's campaign or a pool (`SuspendTarget`), and `suspension(target)` says whether and until when one holds;
  `rebind(filter, pool)` moves queued items to another pool (null
  unbinds them); `bounceMatching(filter, reason)` marks them bounced with `reason`, due now, so outbound bounces each
  pending recipient with a DSN as for a permanent failure. Leased and quarantined items are left as they are, and a
  suspension holds a bounce until it ends. The reason is one line of printable text, 1 to 512 characters.
- `summary(by, filter, page)`: the queue grouped by `domain`, `tenant`, `campaign` or `pool` (null key first), each
  group's items by state, its oldest item and next attempt, a page of groups at a time; the admin queue view. The FS
  store counts its in-memory index; `summarize` does it for any store that holds its items in memory. With
  `categories`, each group also counts its deferred recipients by the category of their last failure
  (`QueueRecipient.category`); `QueueFilter.category` selects items with a deferred recipient of one category.
- `haraka:queue:queued` (`QueueChannels`): every store publishes the items of an `enqueue` once durable, with the
  message's `Message-ID` (`queuedEvents`, `messageIdOf`); without a subscriber the body is not watched.
  `readMessageId(stream)` reads it from the start of a message.

## On-disk format

Each file is a 4-byte big-endian header length, a JSON header, then the raw message, as in v3 (`build_todo`).

- Native files: header `{ "v": 1, ...QueueItem }` without `nextAttemptAt`/`attempts`. The state lives in the name,
  `q4_<fmt>_<id>_<rev>_<state>_<nextAttemptAt>_<attempts>_<expires>_<token>`: `fmt` 4 (3 for a v3 file leased but
  not rewritten yet), `rev` the content revision, `state` `R` ready/deferred, `L` leased, `C` committing or `Q`
  quarantined, `attempts` the attempts finished, `expires`/`token` the lease or commit deadline. v3 ignores these
  files (`qfile.parts` accepts only 4 or 7 `_`-fields).
- Temp files are `__tmp__.q4t_<pid>_<host>_<nonce>_<n>`; `.suspended.json` holds suspensions; unreadable files are
  renamed `error.<name>`.
- v3 files (`<queueTime>_<nextAttempt>_<attempts>_<pid>_<uniq>_<counter>_<host>` and the pre-2017 4-field form) are
  `remote` items with id `v3.<queueTime>.<pid>.<uniq>.<counter>`. Every recipient is `pending` (`deferred` when
  attempts > 0): v3 kept no per-recipient state.

## Public API

- `queueStoreRef` (`queue.store`): the `ServiceRef` the server provides.
- `hintQueue(store, target)`, `QUEUE_HINT`, `isQueueHint`, `QueueHintMessage`, `QueueHintTarget`.
- `queueStoresExtensionPoint` (`queue.stores`): register another queue store driver by name.
- `outboundTransportsExtensionPoint` (`queue.outboundTransports`): register an `OutboundTransport`.
- `createFsQueueStore(options)`, `FsQueueStore`, `FsQueueStoreOptions` (`dir`, `host`, `clock`, `log`, `fsync`,
  `onAttemptEnd`, `commitMs` 5 min, `watch`, `exclusive`, `partition`, `rescanMs` 30 s, `tmpMaxAgeMs` 1 h);
  `partitionOf(id, count)`; `makeAddress` (the core `Address` over plain fields, for stores that keep items as data).
- Campaign and pool helpers: `queuedDestination`, `withPool`, `bounceDestination`, `checkBounceReason`,
  `suspendKey`, `suspendKeysOf`; for `summary`: `summarize`, `groupKey`, `groupMatches`, `groupCursor`, `afterGroup`,
  `compareKeys`, `GROUP_BY`; `campaignOf(item)` and `poolOf(item)` also read the `bulk_inject` notes of items
  queued before campaign and pool were fields.
- Types: `QueueStore`, `QueueItem`, `EnqueueRequest`, `Destination`, `TrafficClass` (`remote`, `local`, `dsn`,
  `report`), `QueueRecipient`, `Lease`, `QueueFilter`, `SuspendTarget`, `QueueStats`, `QueueGroup`, `QueueGroupBy`,
  `QueueGroupFilter`, `QueueErrorCode`, `TlsPolicy`,
  `TlsFailureType`, `MxHost`, `DeliveryReport`, `AttemptEnd`, `OutboundTransport`, `OutboundOptions`,
  `V3QueueFileName`.
- Local delivery seam: `recipientCheckRef`, `directDeliverRef` (`DirectDeliverHandle`),
  `PendingMessage`, `MessageSource`, `RefusalRequest`, `LocalOutcome`, `LocalDeliveryChannels`,
  `LocalRecipientsEnded`; `@haraka/deliver`
  provides them, the SMTP session uses them when present.
- Sender verdict the session notes and outbound and deliver read: `SENDER_AUTH_NOTE` (`sender_auth`), `SenderAuth`,
  `senderAuth`, `senderVerified`, `mayReply`, `dkimAligned`, `unverifiedReason`, `UnverifiedPolicy`; `junkNote`;
  `deliveryLogContext(item)`.
- SRS (Shevek/Mail::SRS): `srsForward`, `srsReverse`, `srsLookup`, `SrsOptions`.
- `OutboundHooks`: the v3 hooks `pre_send_trans_email`, `send_email`, `get_mx`, `deferred`, `bounce`, `delivered`,
  and the new `route`, `tls_policy`, `select_egress`, `delayed`. `bounce` is a decide hook (`discard`: no DSN); `deferred`
  allows `discard` and `tempfail` with `retryAfter`.

## Configuration

The store takes options; `haraka` fills them from `queue.ini`:

| Key            | Default                                | Meaning                                                |
| -------------- | -------------------------------------- | ------------------------------------------------------ |
| `[main] store` | `fs`                                   | `fs` is this store; `sqlite` is `@haraka/queue-sqlite` |
| `[main] dir`   | `queue` (daemon); none in library mode | queue directory, relative to the install root          |
| `[main] fsync` | `true`                                 | off only for benchmarks and tests                      |

## Standards

- Haraka v3 queue file format (`outbound/qfile.js`): read in place.
- RFC 3461 DSN fields, RFC 8460 TLS failure types and RFC 8689 REQUIRETLS in the item and policy types.

## Depends on / used by

- Depends on: `@haraka/core`.
- Used by: `haraka`, `outbound`, `deliver`, `legacy`, `jmap` (EmailSubmission), `sieve`, `plugin-bundled`, `mailauth`.

## Tests

```sh
node --test 'packages/storage/queue/test/**/*.test.ts'
QUEUE_CRASH_ITERATIONS=150 node --test packages/storage/queue/test/crash.test.ts   # kill -9 under load
node packages/storage/queue/test/bench-enqueue.ts 2000 1 8 32
```

`conformance.test.ts` runs `queueStoreConformance` (`conformance/server/queue/kit.ts`) against the FS store, including
cross-process cases.

## Limits and gaps

- Writing the v3 format (`v3Interop`, for a downgrade) is not built.
- No `QUEUE_FULL` limit.
- Full rescans read the whole directory (a partitioned store loads only its own items).
- A partitioned store whose watch misses an event (or fails) learns of a peer's enqueue only at the next rescan.
- On macOS, a watch started anywhere in the process restarts libuv's FSEvents stream, and changes made meanwhile reach
  the other watches only at the next rescan.
