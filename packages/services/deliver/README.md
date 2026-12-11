# @haraka/deliver

The local delivery step: queue items of class `local` go through resolve → per-account fork → Sieve → classify →
[encrypt] → store. The built-in `deliver` service (in `haraka`; `config/services` line `deliver`) runs the worker in
the server process and, when configured, an LMTP listener for an external MTA.

## What it does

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
  missing, the message is kept. Such names never create a mailbox.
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
  spool.
- LMTP-out (`createLmtpStoreTransport`): an `OutboundTransport` handing mail to an external store over LMTP.
- Log lines carry `queue_id`, `trace_id`, `txn_id`, `tenant` and `account`; `haraka:delivery:start`/`end` diagnostics
  channels mark each delivery, the end one with every recipient's outcome and the timings (docs/METRICS.md).
- Event export: `haraka:delivery:local` (`LocalRecipientsEnded` of `haraka/queue`, for `haraka/bulk-events`)
  carries the recipients of one outcome once it is final, with the item, attempt and Message-ID: `delivered` (with
  the account and mailbox of a stored copy) from every delivery, `bounced`, `deferred` and `expired` from the queue
  worker once it recorded the attempt, `bounced` and `deferred` from LMTP-in once it answered. Nothing is read or
  built without a subscriber.

## Public API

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

## Configuration

`deliver.ini`, read by the server's `deliver` service:

| Key                     | Default   | Meaning                                                                                                                                                                                                                                                                       |
| ----------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[main] concurrency`    | `32`      | local deliveries in flight per process; each holds up to `max_in_memory` bytes of its message                                                                                                                                                                                 |
| `[main] direct_local`   | `false`   | deliver local-only non-relaying SMTP mail straight to the store at end of DATA instead of writing a queue file first; falls back to the queue on deferral or transient errors                                                                                                 |
| `[main] max_in_memory`  | `1MB`     | messages up to this size are held in memory and stored through `appendRaw`; larger ones are re-read for each pass and streamed to the store (`blobWriter`), so memory stays bounded. LMTP-in keeps the same amount in memory and spools the rest (connection.ini `spool_dir`) |
| `[main] max_expansion`  | `10000`   | addresses and principals one recipient may expand to through aliases, lists and groups; more refuses it with 550 5.4.6. Each address counts once                                                                                                                              |
| `[srs] secret`          | unset     | SRS for Sieve redirects and forwards; unset keeps the original sender                                                                                                                                                                                                         |
| `[vacation] unverified` | `inherit` | vacation replies to unverified senders: `inherit` (follows `outbound.ini [dsn] unverified`, default `drop`), `drop`, or `send`                                                                                                                                                |
| `[listener:lmtp]`       | absent    | when present, LMTP-in listens there                                                                                                                                                                                                                                           |

## Standards

RFC 2033 (LMTP), 5228 (Sieve actions), 5233 (subaddress), 5490 and 8579 (`:create`, `:specialuse`), 3463, 3464 (DSN
fields), 6154 (`\Junk`).

## Depends on / used by

- Depends on: `haraka/core` (and `haraka/core/spool`, the encrypted body spool), `@haraka/auth`, `haraka-suite/store`,
  `haraka/queue`, `@haraka/smtp`, `haraka/wire`, `@haraka/message-index`, `haraka-suite/imap/namespace` (mailbox names
  of other accounts).
- Used by: `haraka` (the `deliver` service and `DeliverHooks`), `sieve` (implements its seams), `mailauth` (Junk
  classification).

## Tests

```sh
node --test 'packages/services/deliver/test/**/*.test.ts'
```

## Limits and gaps

- Any deferred branch defers the whole queue recipient (at-least-once).
- Local DSNs need the `outbound` service in config/services; without it the `deliver` service warns at start and
  sends none. No delay notices for local deferrals.
- An attempt whose outcome cannot be recorded is retried on the next wake-up after its lease expires (no timer).
- The check before acceptance skips `deliver_resolve`, `deliver_sieve` and `deliver_classify` plugins: delivery may
  still refuse what the check accepted (its DSN then follows the backscatter rule).
- LMTP-out has no TLS and no connection reuse; LMTP-in has no STARTTLS or AUTH (run it on a private socket).
