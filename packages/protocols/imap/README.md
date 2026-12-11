# @haraka/imap

The IMAP server: a sans-IO engine (framer, parser, encoder), the session over `haraka-suite/store`, and the `imap` service.
The service (`config/services` line `@haraka/imap`) runs in the server process with two listeners: `imap` (143,
STARTTLS) and `imaps` (993, implicit TLS); sockets come from `haraka/wire`.

## What it does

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

## Public API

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
- IMAP Sieve (`@haraka/imap/imapsieve`): `imapSieveRef`, `ImapSieveRunner`, `ImapSieveEvent`, `ImapSieveOutcome`,
  `ImapSieveCause`.
- Shared namespaces (`namespace.ts`, docs/reference/sharing.md §5.1): `DEFAULT_NAMESPACES`,
  `placeOf`, `nameOf`, `namespaceResponse`.

## Configuration

`imap.ini` (re-read for new sessions):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `rev2` (true), `login_requires_tls` (true), `greeting` (`Haraka IMAP ready`), `jmap_url` (unset hides JMAPACCESS), `sieve_url` (unset defaults to `sieve://<hostname>` when `imapsieve` is active) |
| `[listener]` | `imap` (`[::]:143`), `imaps` (`[::]:993`); `[100.64.0.1,fd7a::1]:993` binds each address |
| `[namespace]` | `other` (`Other Users`), `shared` (`Shared Folders`): RFC 2342 prefixes of other users' and shared accounts |
| `[limits]` | `max_line` (64KB; 8KB–1MB), `max_non_sync_literal` (4096, at most 4096; applies with `LITERAL+` disabled), `append_limit` (50MB), `max_literals` (64; 1–1000), `max_nesting` (32; 1–256), `max_sequence_ranges` (10000; 1–100000), `max_search_keys` (1000; 1–10000), `sessions_per_account` (50), `sessions_per_ip` (20), `step_budget` (5ms; 1ms–1s: a FETCH yields after this or a page), `stream_threshold` (256KB; 4KB–16MB) |
| `[timeouts]` | `pre_auth` (60s), `auth_idle` (30m, never below 30 minutes), `idle` (30m, 30m–24h: an IDLE command running this long ends with BYE) |
| `[extensions]` | `compress`, `condstore`, `qresync`, `sort`, `thread`, `acl`, `metadata`, `notify`, `catenate`, `multisearch`, `uidbatches` (all true); `urlauth` (false), `uidonly` (false); `disabled` (list of capabilities to hide; `LITERAL+` offers LITERAL- instead) |

## Standards

RFC 9051 (IMAP4rev2) and 3501 (rev1), 2177 (IDLE), 2342 (NAMESPACE, with other users' and shared namespaces), 2971 (ID), 3502 (MULTIAPPEND), 3516 (BINARY),
4314 (ACL), 4315 (UIDPLUS), 4466, 4467 (URLAUTH), 4469 (CATENATE), 4731 (ESEARCH), 4959 (SASL-IR), 4978 (COMPRESS),
5032 (WITHIN), 5161 (ENABLE), 5182 (SEARCHRES), 5256 (SORT/THREAD), 5258 (LIST-EXTENDED), 5267 (CONTEXT), 5465
(NOTIFY), 5464 (METADATA), 5819 (LIST-STATUS), 5957 (SORT=DISPLAY), 6154 (SPECIAL-USE), 6785 (IMAPSIEVE), 6851 (MOVE), 7162
(CONDSTORE/QRESYNC), 7377 (MULTISEARCH), 7888 (LITERAL-), 8438 (STATUS=SIZE), 8474 (OBJECTID), 8508 (REPLACE), 8514
(SAVEDATE), 9208 (QUOTA), 9394 (PARTIAL), 9586 (UIDONLY), 9698 (JMAPACCESS), 9755 (UTF8=ACCEPT), 10022 (UIDBATCHES), 5530 (response codes; a
hook crash is a tagged `NO [UNAVAILABLE]`), 5092 (IMAP URLs).

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka/wire`, `haraka-suite/store`, `@haraka/message-index`,
  `@haraka/auth`, `haraka/ban`, `haraka` (service types).
- Used by: `haraka` (the `ImapHooks` in `HarakaHooks`; loaded through `config/services`).

## Tests

```sh
node --test 'packages/protocols/imap/test/**/*.test.ts'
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

## Limits and gaps

- Before authentication a literal may be at most 8 KiB (`PRE_AUTH_LITERAL_MAX`, `NO [LIMIT]`).
- imaptest: base protocol 0 failures; 7 extension failures, all `uidbatches`, where imaptest disagrees with RFC 10022.
- SORT and `STORE 1:*` load every UID of the mailbox.
- Not done: XAPPLEPUSHSERVICE, URLAUTH=BINARY, UIDONLY's UIDFETCH. NOTIFY sends EXISTS/STATUS only for MessageNew and
  has no AnnotationChange.
- SETQUOTA answers NO; session caps are per process. The `\Recent` mark lives in the store (`claimRecent`), so it
  holds across workers and cluster nodes.
- The real-client matrix (08 §8) is not run.
