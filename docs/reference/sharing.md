# Sharing

One user grants others access to their own data: team mailboxes (support@ read by several people, replies sent as
support@), delegation (an assistant files the boss's mail, runs their calendar and answers invitations for them),
shared and read-only folders, calendars and address books, file folders, a company directory, free/busy across users.

This page describes the rights model, where access is checked, the per-user state, each protocol's surface and the
enforcement matrix that tests them.

The types:

| File | What |
| --- | --- |
| `packages/kernel/haraka/src/core/rights.ts` | the rights model: letters, kinds, presets, parse/normalise/grant rules, JMAP mapping |
| `packages/kernel/suite/src/store/sharing/contract.ts` | `SharingService` (the access layer), `MailView`, `GroupwareView`, `Actor`, `AccountShare`, `ShareEvent`, the driver interfaces, `sharingServiceRef` |
| `conformance/sharing/matrix.ts` | `ENFORCEMENT_MATRIX`, `expandMatrix`, `matrixMarkdown` (test kit, not published) |
| `packages/kernel/suite/src/store/driver.ts` | `MailStoreDriver.open(account, signal, { perUser })` |
| `packages/kernel/suite/src/groupware/errors.ts` | `GW_NO_PERMISSION` |
| `packages/kernel/suite/src/jmap/sharing.ts` | RFC 9670 / mail-sharing capabilities, methods and objects; principal id encoding |
| `packages/kernel/suite/src/imap/namespace.ts` | RFC 2342 namespaces: `placeOf`, `nameOf`, `namespaceResponse` |
| `packages/kernel/suite/src/dav/privileges.ts` | `sharedPrivileges` (rights → DAV privileges), `DAV:read-acl`/`write-acl`/`share` |
| `test/types/sharing.types.ts` | type tests |

## 1. One rights model

RFC 4314 rights letters are the only stored form, for mailboxes, calendars and address books. JMAP rights
objects and DAV privileges are computed from them; nothing else is stored.

| Letter | RFC 4314 meaning | Mailbox | Calendar | Address book |
| --- | --- | --- | --- | --- |
| `l` | lookup | listed (LIST, Mailbox/get) | listed (PROPFIND of the home, Calendar/get) | listed |
| `r` | read | SELECT, STATUS, FETCH, Email/get | read events | read cards |
| `s` | keep seen state | set own \Seen | change own per-user event properties (alerts, keywords, color, freeBusyStatus) | — |
| `w` | write | flags other than \Seen \Deleted | change events (write-content) | change cards |
| `i` | insert | APPEND, COPY/MOVE in | create events (bind) | create cards |
| `p` | post | Sieve fileinto, JMAP maySubmit | — | — |
| `k` | create | CREATE children; in the account template, top-level | in the account template: create calendars | in the template: create address books |
| `x` | delete mailbox | DELETE, RENAME | delete the calendar, change owner-level properties | same |
| `t` | delete messages | set \Deleted | delete events (unbind, with `e`) | delete cards (with `e`) |
| `e` | expunge | EXPUNGE, CLOSE | (with `t`) | (with `t`) |
| `a` | administer | GETACL, SETACL, LISTRIGHTS | change `shareWith`, DAV sharing | same |
| `0` | site-defined | — | read free/busy | — |
| `1` | site-defined | — | RSVP as the owner (REPLY with SENT-BY) | — |
| `2` | site-defined | — | change events the actor owns (organizer) | — |

- Virtual `c` = `k`+`x`, `d` = `t`+`e` (RFC 4314 §2.1.1, first reading), mailboxes only; accepted in SETACL and added
  to MYRIGHTS/ACL output (`parseRights`, `imapRights`).
- Ties (`normalizeRights`): on calendars `r` brings `0`; `iwte` brings `s12` (mayWriteAll implies mayWriteOwn,
  mayUpdatePrivate and mayRSVP, jmap-calendars §4). Unsupported letters are dropped; in SETACL they are BAD.
- Known = any of `lrikxa` (`KNOWN_RIGHTS`, RFC 4314 §4 MYRIGHTS). An object the actor does not know does not exist
  for it, in every protocol, with the same error as a missing one. Free/busy alone (`0`) reveals nothing; it
  only feeds availability.
- The owner holds everything the kind supports, always (`SUPPORTED_RIGHTS`), is never in an ACL and cannot be
  removed. The store still refuses what no one may do (delete INBOX, the scheduling inbox, the last calendar).
- Presets (`PRESETS`): mailbox read `lrs`, write `lrswipkte`, manage everything; calendar free/busy `0`, read `lrs0`,
  write `lrswite012`; address book read `lr`, write `lrwite`.

**Identifiers.** ACL entries store a `Grantee`: a [`PrincipalId`](generated/objects.md#principalid) (individual or group) or `anyone`. Logins
change; ids do not. Protocols translate (`SharingService.resolveGrantee` / `granteeName`): IMAP shows the login, `$name`
for a group and `anyone`; `authenticated` is read as `anyone`; DAV uses principal hrefs (`mailto:` accepted); JMAP uses
`jmapPrincipalId` (`P` + base64url, because LDAP ids are not JMAP Ids) and the pseudo-principal `anyone` ("Everyone",
type `group`). `anyone` is every authenticated principal of the owner's tenant; there is no anonymous access.
No negative rights: rights are the union over the entries naming the actor, its groups (transitively) and
`anyone` (`effectiveRights`).

**Who may grant.** The owner; or a holder of `a` who adds only rights it holds itself (`checkGrant`). Removing
needs only `a`. This is the rule of jmap-calendars §4.3, RFC 9610 §2.3 and jmap-mail-sharing §2, applied to IMAP
SETACL and DAV sharing too, so `a` cannot be used to escalate. Admins (operator, tenant-admin) may set grants through
the admin API but get no data access from that. Share targets: individuals and groups of the owner's tenant, and
`anyone` (users may grant `anyone` only when `store.ini [sharing] users_may_share_with_anyone`; default off).
Shared accounts, lists, domains and tenants are never targets, with one exception: a list's own account (its
`haraka-suite/lists` archive) may name the list itself, which reaches the list's directory members as a group does. An unknown, foreign-tenant or non-target identifier
gets one answer (IMAP `NO`, JMAP `forbidden`, DAV 403), so principals cannot be enumerated.

**JMAP mapping** (`JMAP_RIGHTS`; a property is true when all its letters are held):

| Mailbox (RFC 8621 §2 + mail-sharing) | Calendar (jmap-calendars-35 §4) | AddressBook (RFC 9610 §2) |
| --- | --- | --- |
| mayReadItems `lr`, mayAddItems `i`, mayRemoveItems `te`, maySetSeen `s`, maySetKeywords `w`, mayCreateChild `k`, mayRename `x`, mayDelete `x`, maySubmit `p`, mayShare `a` | mayReadFreeBusy `0`, mayReadItems `lr`, mayWriteAll `iwte`, mayWriteOwn `2`, mayUpdatePrivate `s`, mayRSVP `1`, mayShare `a`, mayDelete `x` | mayRead `lr`, mayWrite `iwte`, mayShare `a`, mayDelete `x` |

A `shareWith` value maps back conservatively (`fromJmapRights`): a letter is granted only when every property
containing it is true (`x` needs mayRename and mayDelete), then normalised; the server returns the normalised object
when it differs (RFC 8620 §5.3). `maySubmit` is `p` alone.

**DAV mapping** (`sharedPrivileges`, for non-owners; the owner keeps d0-dav's fixed set):

| Resource | Privilege ← letters |
| --- | --- |
| calendar, address book | read ← `r`; read-current-user-privilege-set ← known; read-free-busy ← `0`; write-properties ← known (per-user properties only; owner-level ones also need `x`); write-content ← `w`; bind ← `i`; unbind ← `te`; write ← `lwite`; read-acl, write-acl, share ← `a` |
| event, card | read ← `r`; write, write-content, write-properties ← `w` |
| another's home | read ← known; bind ← template `k`; unbind ← known (DELETE also needs `x` on the collection) |
| owner's scheduling inbox | read ← template `r`; unbind ← template `te`; delivery as today |
| owner's outbox | schedule-send-invite ← template `iw`; -reply ← `1`; -freebusy ← `r` |

## 2. Principals and groups

- **Users** are `individual` principals with an account.
- **Groups** are directory `group` principals: SQL `members`, LDAP `groupOfNames`/`groupOfUniqueNames` . An ACL names the group id; membership is read through `PrincipalResolver.groupsOf` (transitive, depth 8), cached per session for `store.ini [sharing] membership_ttl` (60 s). Removing someone from a group takes
  effect within that time without touching any ACL.
- **Shared accounts** (support@) are `shared` principals with an account and no login: the SASL layer refuses
  every credential for them. An admin creates them (`POST /api/v1/principals {kind: "shared"}`) and grants
  access with account shares (below), usually to a group. Mail to support@ resolves to the shared principal and is
  delivered to its INBOX like any account; its Sieve script is the account's own, managed by admins. Quota: the
  shared principal's; mail appended by a member counts against the owner account, as does everything in it.
- **Account shares** (`AccountShare`): one per grantee per account: a rights template per kind, plus a send
  right. Setting a template writes the grantee's entry on every existing object of that kind; new objects copy it;
  removing a kind removes those entries. A new child mailbox also copies its parent's ACL (RFC 4314 §4 SHOULD).
  Access checks read only object ACLs, so the owner can still narrow one
  folder ("Private") after delegating everything. Account-level operations read the template itself: `k` creates
  top-level mailboxes and collections; for calendars `r`, `1`, `iw` open the owner's scheduling inbox and outbox.
  Delegation = an account share to the assistant; a team mailbox = an account share on the shared account to a group.
- **Send rights**: `as` (From = the owner's address) or `on-behalf` (From = the owner, Sender = the actor,
  RFC 5322 §3.6.2). Checked by `SharingService.sendAs` for SMTP submission, JMAP EmailSubmission, MCP and iMIP.
- **Defaults**: new accounts get the template `anyone: { calendar: '0' }` when `store.ini [sharing]
  freebusy = tenant` (the default), which keeps today's behaviour of free/busy between local users explicit.

## 3. Store: the single access-check layer

```
IMAP / POP3 / JMAP (+MCP) / DAV / Sieve / submission
        │  Actor (principal, own account, tenant, admin role)
        ▼
SharingService ── openMail(actor, account) → MailView       (AccountStore + rights)
   │             openGroupware(actor, account) → GroupwareView (GroupwareStore + rights + per-user)
   │             accounts(actor), sendAs, resolveGrantee, account shares, ShareEvents, watchAccess
   ├── PrincipalResolver (auth, over DirectoryBackend)
   ├── StoreService / GroupwareService (owner's data, opened with { perUser })
   ├── AccountSharingDriver (per account: collection ACLs, templates, settings, per-user calendar rows)
   └── ShareIndexDriver (global reverse index + subscription counts)
```

- Every protocol opens every account, its own included, through `sharingServiceRef`. The views keep the
  `AccountStore`/`GroupwareStore` API, so protocol code changes little: refusals arrive as `STORE_NO_MAILBOX` /
  `STORE_NO_PERMISSION` and `GW_NO_COLLECTION`/`GW_NO_OBJECT` / `GW_NO_PERMISSION`, which already map to IMAP response
  codes, JMAP errors and DAV statuses. `StoreService.open` remains for delivery, admin, backup, verify and the search
  indexer, which act as the system.
- **Truth and discovery.** ACLs live with the object in the owner's account: mailbox ACLs on the existing
  `AccountDriver.getAcl/setAcl`; collection ACLs, templates, settings and per-user calendar rows on the new
  `AccountSharingDriver`, in the account's own commits (memory, SQLite account file, Postgres rows). Backup, export
  and account deletion carry them. The **share index** (`ShareIndexDriver`, one per installation: a memory map, a
  `sharing.sqlite` beside the SQLite store, a Postgres table) maps grantee → (account, object, rights) and counts each
  principal's subscriptions per account. It answers "what can I see"; it never grants. The ACL change commits first,
  then the index row; `haraka store verify` compares and repairs. A stale row can list or hide something until
  repaired, never open it.
- **Checks** run on every call against the current ACL; a cache invalidated by the object's `acl` change is allowed.
  Rights changes therefore apply at the next command of a live session (IMAP selected state included: commands after
  a revoked `r` get `NO [NOPERM]`, RFC 4314 §5.1.1 allows it).
- **Listing.** `accounts(actor)`: the own account, then accounts with index rows for the actor, its groups or
  `anyone` in its tenant, each with namespace (other/shared), kinds, subscription, send right and `mayCreate`.
  `MailView.mailboxes()` lists only `l` mailboxes with `myRights`.
- **Change notification.** A sharee's session subscribes to the owner account's beacons (the notifier is per
  account already) and the view drops beacons and change-log entries for objects it cannot see, and other principals'
  per-user entries. The account's state still moves for invisible changes; that reveals activity, not content (RFC
  8621 allows state changes without visible changes). Grants: `setAcl`/`setAccountShare` write a `ShareEvent` into
  each individual grantee's own account (its beacon wakes its sessions) and publish on the grantee's access channel
  (`watchAccess`: the principal, its groups, `anyone@tenant`); group and `anyone` grants write no ShareEvent (RFC 9670
  §3 allows it). JMAP uses `watchAccess` to recompute the session and IMAP for
  LIST/NOTIFY.
- **Cross-account copy.** IMAP COPY/MOVE between namespaces and JMAP Email/copy use `MailView.copyFrom`:
  same blob (content-addressed, no byte copy), new message row in the target; a move expunges the source after the
  target commits.

## 4. Per-user and shared state

| State | Owner | Sharee | Why |
| --- | --- | --- | --- |
| \Seen | the flag column | its own (per-user mode, default for individual accounts); the owner's (shared mode, default for shared accounts) | RFC 4314 `s` "keep seen/unseen information across sessions" is per user; a boss's unread must survive the assistant reading. A team inbox wants one unread state |
| other flags, keywords | shared | shared | RFC 4314 §5.2 "shared flag rights": \Answered, \Flagged, $labels are team state |
| mailbox subscription (IMAP SUBSCRIBE, JMAP isSubscribed) | own | own | RFC 8621 §2 MUST be per user |
| /private metadata | own | own | RFC 5464 |
| calendar name, color, sortOrder, isVisible, timeZone, includeInAvailability, default alerts, isSubscribed | the collection | own copy (`PerUserCollection`), starting from the owner's name/color/timeZone and the defaults for the rest | jmap-calendars §4.3 |
| event keywords, color, freeBusyStatus, useDefaultAlerts, alerts (also per occurrence) | in the event | own (`PerUserEvent`) | jmap-calendars §5.4; CalDAV per-user data |
| alarms that fire | the owner's alerts | the sharee's own alerts, only on subscribed, visible calendars | follows from the row above |

- Per-user \Seen is a driver feature: `MailStoreDriver.open(account, signal, { perUser })` makes \Seen (flags, STORE,
  APPEND, COPY, status counts, firstUnseen, search, change log), subscriptions and /private metadata that principal's
  own. Each per-user change takes an account MODSEQ, so CONDSTORE, QRESYNC and JMAP state need nothing new.
- The seen mode is `AccountSharingSettings.seen`, set per account by its owner or an admin.
- DAV for a sharee: the stored bytes with the owner's VALARMs replaced by the sharee's, TRANSP from its
  freeBusyStatus; the ETag is derived from the stored ETag and the per-user row's token. A PUT that changes only
  per-user parts needs `s` and goes to `setPerUser`; anything else needs `w`. The split/merge helpers live in
  `haraka-suite/groupware` so DAV and JMAP share them.

## 5. Protocol surfaces

### 5.1 IMAP

- NAMESPACE (RFC 2342): personal `""`, other users `"Other Users/"`, shared `"Shared Folders/"` with the session's
  delimiter; prefixes from `imap.ini [namespace] other, shared` (`namespaceResponse`, `placeOf`, `nameOf`). Other
  users' mailboxes are `Other Users/<owner login>/<path>`; a shared account's are `Shared Folders/<account
  name>/<path>`. Personal CREATE/RENAME under a prefix is `NO [CANNOT]`.
- LIST "" "*" includes every `l` mailbox of every accessible account, with `\Noselect \HasChildren` placeholders for
  the prefixes and owner roots (RFC 4314 §4: `l` means listed; LIST never answers NO). LSUB / LIST (SUBSCRIBED) shows
  the actor's own subscriptions. LIST-EXTENDED RETURN (MYRIGHTS, STATUS) and LIST-METADATA work per mailbox.
- SELECT/EXAMINE/STATUS need `r`; READ-ONLY when none of `i`, `e` and the shared flag rights (`w`, `t`, and `s` in
  shared seen mode) is held (RFC 4314 §5.2). FLAGS and PERMANENTFLAGS reflect the rights. FETCH sets \Seen only
  with `s`. STORE, APPEND, COPY and MOVE follow RFC 4314 §4 (`STORE_NO_PERMISSION` only when no flag can be set).
- MYRIGHTS needs a known right; GETACL, SETACL, DELETEACL, LISTRIGHTS need `a`. SETACL identifiers go through
  `resolveGrantee`, rights through `changeRights`; LISTRIGHTS answers required `""` and optional
  `l r s w i p k x t e a c d` (none tied). The owner identifier: SETACL/DELETEACL `NO [CANNOT]`, LISTRIGHTS required
  is everything. Output uses `imapRights` (adds `c`, `d`).
- METADATA on another's mailbox needs `l` and one of `rswip` (RFC 5464 §3.1); /private is per user.
- IDLE/NOTIFY on shared mailboxes ride the owner account's beacons through the view. GETQUOTAROOT names the owner's
  root. URLAUTH stays off.
- POP3 stays the actor's own INBOX.

### 5.2 JMAP and MCP

- Session: the own account (`isPersonal: true`) plus, per RFC 9670 §1.4, each accessible account with at least
  one subscribed object (`AccessibleAccount.subscribed`), `isPersonal: false`, `isReadOnly` from `readOnly`, `name` the
  owner's primary address. `accountCapabilities` per account: `mail` (+ `mayCreateTopLevelMailbox` from `mayCreate`)
  when it has mailboxes; `submission` only with a send right; `contacts`/`calendars` when it has collections
  (`mayCreateCalendar`, `mayCreateAddressBook` from `mayCreate`); `quota` read-only (the owner's); never
  `vacationresponse` or `sieve` for another's account. Every account owned by a principal carries
  `urn:ietf:params:jmap:principals:owner { accountIdForPrincipal: <own account>, principalId }`, and every account
  with mail carries `urn:ietf:params:jmap:mail:share`; the own account also carries
  `urn:ietf:params:jmap:principals { currentUserPrincipalId }`.
  The session state changes when `watchAccess` fires.
- New grants subscribe the grantee automatically when it is named directly (an individual); group and `anyone`
  grants start unsubscribed, so a company-wide share does not flood every session. Unsubscribed shares are
  found through `Principal/get` (`accounts`) and Mailbox/Calendar/AddressBook `/get` in that account.
- Principal/get, /query, /changes (`cannotCalculateChanges` for LDAP), /queryChanges over `PrincipalResolver.search`
  in the actor's tenant, plus the `anyone` pseudo-principal. Principal/set: `forbidden` for everything (RFC 9670 §6.1
  spoofing). Capabilities per principal: `mail:share { mayShareWith }`, calendars `{ accountId,
  mayGetAvailability, mayShareWith, calendarAddress }`.
- ShareNotification/get, /changes, /query, /queryChanges, /set (destroy only) over `shareEvents` /
  `dismissShareEvents`; rights in the notification are the JMAP view of the letters at the time.
- `shareWith` on Mailbox, Calendar and AddressBook: readable by holders of `a` (else null), settable with `a` under
  `checkGrant`; the owner in the map is `invalidProperties`; at most `store.ini [sharing] max_grants` (100) entries.
- Email: a mailbox without `r` hides its emails; an email is visible when one of its mailboxes is readable;
  `$seen` needs `s` and other keywords `w` on every mailbox of the email (RFC 8621 §2); mailboxIds changes need `i`
  on added and `te` on removed mailboxes. Email/copy across accounts uses `copyFrom`. Blob download needs `r` on a
  mailbox holding it.
- Identity in another's account lists the owner's identities only with a send right; EmailSubmission checks
  `sendAs`; `on-behalf` adds `Sender:` with the actor's address. The Sent copy goes to the shared account's
  \Sent when the actor holds `i` there, else to the actor's own (client chooses via onSuccessUpdateEmail).
- Delegation management for owners: vendor capability `https://harakamail.com/jmap/delegation` with
  `Delegation/get` and `Delegation/set` (the account shares of the own account), so the webmail stays JMAP-only.
- CalendarEvent: §4/§5.4 rules (mayWriteAll, mayWriteOwn, mayRSVP, per-user properties); sending scheduling messages
  for an owner's event writes `sentBy` (the actor's calendar address).
- Principal/getAvailability counts calendars with `0` for the actor (default template: everyone in the tenant).
- MCP rides the JMAP method layer: user tools take an optional `account` (from `account_list`), sending needs
  both the `mail:send` scope and a send right.

### 5.3 CalDAV / CardDAV

- Other users' homes and collections answer through `GroupwareView`: a home lists the collections the actor knows;
  unknown ones are 404.
- **Mounts.** Every subscribed shared collection also appears in the sharee's own home under a per-user name
  (`shared-<owner login>-<name>`, renameable), with `CS:shared` / `DAV:share-access` read or read-write in its
  resourcetype/properties; requests through the mount are the owner's collection under the sharee's rights. Apple
  clients and DAVx⁵ only look at the user's own home. Deleting a mount unsubscribes (draft-pot §4.7.4).
- Sharing: POST `application/davsharing+xml` `DAV:share-resource` (draft-pot-webdav-resource-sharing-04) and Apple's
  `CS:share` both call the same grant (`read` → preset read, `read-write` → preset write, `no-access` → remove), with
  instant sharing (draft-pot §4.5.2): no invitation acceptance; the sharee gets a `ShareEvent`. `DAV:invite`,
  `CS:invite` and `DAV:acl` are served to holders of `a`. The RFC 3744 ACL method stays unsupported (403).
- Delegation: principals become collections with `calendar-proxy-read` and `calendar-proxy-write` group principals
  (`/dav/principals/<account>/calendar-proxy-read/`, Apple caldav-proxy). Their `DAV:group-member-set` is the list of
  grantees whose calendar template is at least preset read / write; PROPPATCH by the owner sets the account share
  (read → `lrs0`, write → `lrswite012`, other kinds untouched). `CS:calendar-proxy-read-for`/`-write-for` on a
  principal come from the share index. OPTIONS advertises `calendar-proxy` and `resource-sharing`.
- Scheduling on behalf (RFC 6638 + RFC 5545 SENT-BY): a delegate's change to an event the owner organizes sends
  REQUEST/CANCEL with `ORGANIZER;SENT-BY=<actor>`; a delegate's PARTSTAT change for the owner sends REPLY with
  `ATTENDEE;SENT-BY`. iMIP to external recipients goes out From the owner with Sender the actor (needs no send right:
  the calendar template's `iw`/`1` is the authority).
- Company directory: a read-only virtual address book `directory` in every user's address book home and JMAP account
  (individual, shared and group principals of the tenant; groups as `KIND:group` with members), built from
  `PrincipalResolver.search`; sync-token = directory version where the backend has one, else every sync is a full
  one. `store.ini [sharing] directory_book` (default on).

### 5.4 Submission, Sieve, delivery

- SMTP submission (587/465, authenticated): the header From must be an address `sendAs` allows: own addresses and
  aliases resolving to the principal, `as` grants, and `on-behalf` grants when Sender is the actor's own address;
  otherwise `550 5.7.1`. `smtp.ini [listener:*] sender_check = true` on submission listeners by default.
- Sieve `fileinto "Other Users/<owner>/<folder>"` needs `p` for the script owner on the target; without it the
  message is kept in INBOX and the error is logged (RFC 5228 §4.1 failure keeps the message).
- Delivery to support@ is ordinary local delivery into the shared account.

### 5.5 Files

File folders are a fourth kind, `files`, with the letters `lrwixa` (preset read `lr`, write `lrwix`, manage `lrwixa`).
They differ from the other kinds in three ways:

- Rights on a folder are the union of its own entries and those of every folder above it, computed at each check. A move
  changes the rights of the whole subtree. Mailboxes, calendars and address books copy the parent's ACL at creation.
- No `AccountShare` template covers files; sharing everything is an entry on the root folder.
- A sharee's delete moves the node to the owner's Trash.

The letters, JMAP and DAV mapping, and operation table are in the [Files reference](files.md#rights). The `files`
cases of the matrix are `FILES_MATRIX` in `conformance/sharing/matrix.ts`, run by the WebDAV and JMAP test suites.

## 6. Enforcement matrix (the security test)

`ENFORCEMENT_MATRIX` (`conformance/sharing/matrix.ts`) is the source; `expandMatrix()` turns each row into
cases (owner, grantee, each missing letter, none, group, anyone, other tenant, revoked; see the file header). `conformance/sharing/` and each protocol's `sharing-matrix.test.ts` run every case against a
real server. The table below is rendered by
`node -e "import('./conformance/sharing/matrix.ts').then(m=>process.stdout.write(m.matrixMarkdown()))"` from the repo root.

| id | object | operation | needs | setup | refused | hidden |
| --- | --- | --- | --- | --- | --- | --- |
| imap.list | mailbox | LIST "" "*" shows it | l |  | not listed | not listed |
| imap.lsub | mailbox | LIST (SUBSCRIBED) "" "*" shows it after SUBSCRIBE | l |  | not listed | not listed |
| imap.subscribe | mailbox | SUBSCRIBE | l |  | NO [NOPERM] | NO [NONEXISTENT] |
| imap.status | mailbox | STATUS (MESSAGES UNSEEN) | r | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.select | mailbox | SELECT | r | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.examine | mailbox | EXAMINE | r | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.select.read-write | mailbox | SELECT answers [READ-WRITE] | one of iwte | lr | [READ-ONLY] | [READ-ONLY] |
| imap.fetch.seen | mailbox | FETCH BODY[] sets \Seen | s | lr | \Seen not set, OK | \Seen not set, OK |
| imap.store.seen | mailbox | STORE +FLAGS (\Seen) | s | lr | NO [NOPERM] | NO [NOPERM] |
| imap.store.deleted | mailbox | STORE +FLAGS (\Deleted) | t | lr | NO [NOPERM] | NO [NOPERM] |
| imap.store.keyword | mailbox | STORE +FLAGS (\Flagged $Label) | w | lr | NO [NOPERM] | NO [NOPERM] |
| imap.store.mixed | mailbox | STORE +FLAGS (\Seen \Flagged) stores \Flagged | w | lrs | \Flagged not stored, OK | \Flagged not stored, OK |
| imap.append | mailbox | APPEND | i |  | NO [NOPERM] | NO [TRYCREATE] |
| imap.append.seen | mailbox | APPEND (\Seen) keeps \Seen | s | lri | \Seen not stored, OK | \Seen not stored, OK |
| imap.append.deleted | mailbox | APPEND (\Deleted) keeps \Deleted | t | lri | \Deleted not stored, OK | \Deleted not stored, OK |
| imap.append.keyword | mailbox | APPEND ($Label) keeps $Label | w | lri | $Label not stored, OK | $Label not stored, OK |
| imap.copy.into | mailbox | COPY from an own mailbox into it | i |  | NO [NOPERM] | NO [TRYCREATE] |
| imap.copy.from | mailbox | COPY from it into an own mailbox | r | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.move.from | mailbox | MOVE from it into an own mailbox | te | lr | NO [NOPERM] | NO [NOPERM] |
| imap.expunge | mailbox | EXPUNGE | e | lrt | NO [NOPERM] | NO [NOPERM] |
| imap.close | mailbox | CLOSE expunges | e | lrt | nothing expunged, OK | nothing expunged, OK |
| imap.create.child | mailbox | CREATE <it>/Child | k | l | NO [NOPERM] | NO [NOPERM] |
| imap.delete | mailbox | DELETE | x | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.rename | mailbox | RENAME to a sibling (account template has k) | x | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.myrights | mailbox | MYRIGHTS | one of lrikxa |  | NO [NONEXISTENT] | NO [NONEXISTENT] |
| imap.getacl | mailbox | GETACL | a | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.listrights | mailbox | LISTRIGHTS <it> someone | a | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.setacl | mailbox | SETACL <it> colleague lr | a | lr | NO [NOPERM] | NO [NONEXISTENT] |
| imap.setacl.beyond | mailbox | SETACL <it> colleague lrw (grants w) | aw | lr | NO [NOPERM] | NO [NOPERM] |
| imap.deleteacl | mailbox | DELETEACL <it> colleague | a | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.metadata.get | mailbox | GETMETADATA <it> /shared/comment | l + one of rswip |  | NO [NOPERM] | NO [NONEXISTENT] |
| imap.metadata.set | mailbox | SETMETADATA <it> (/private/comment "x") | l + one of rswip |  | NO [NOPERM] | NO [NONEXISTENT] |
| imap.notify | mailbox | IDLE on it sees EXISTS after the owner appends | r | l | no update | no update |
| imap.quotaroot | mailbox | GETQUOTAROOT names the owner's root | r | l | NO [NOPERM] | NO [NONEXISTENT] |
| imap.create.top | account (mailbox) | CREATE "Other Users/<owner>/New" | k |  | NO [NOPERM] | NO [NOPERM] |
| sieve.fileinto | mailbox | fileinto "Other Users/<owner>/<it>" in the actor's script | p |  | kept in INBOX | kept in INBOX |
| smtp.from.as | account (send) | submission with From: the owner's address | send as |  | 550 5.7.1 | 550 5.7.1 |
| smtp.from.on-behalf | account (send) | submission with From: the owner's address and Sender: the actor's | send on-behalf |  | 550 5.7.1 | 550 5.7.1 |
| jmap.mailbox.get | mailbox | Mailbox/get lists it | l |  | notFound | notFound |
| jmap.mailbox.sharewith.get | mailbox | Mailbox/get shareWith is not null | a | l | shareWith null | notFound |
| jmap.mailbox.sharewith.set | mailbox | Mailbox/set shareWith { colleague: mayReadItems } | a | lr | forbidden | notFound |
| jmap.mailbox.sharewith.beyond | mailbox | Mailbox/set shareWith { colleague: maySetKeywords } | aw | l | forbidden | forbidden |
| jmap.mailbox.rename | mailbox | Mailbox/set name | x | l | forbidden | notFound |
| jmap.mailbox.child | mailbox | Mailbox/set create with parentId it | k | l | forbidden | invalidProperties |
| jmap.mailbox.destroy | mailbox | Mailbox/set destroy | x | l | forbidden | notFound |
| jmap.mailbox.subscribe | mailbox | Mailbox/set isSubscribed (per user) | l |  | notFound | notFound |
| jmap.email.query | mailbox | Email/query inMailbox it | r | l | no ids | no ids |
| jmap.email.get | mailbox | Email/get of an email only in it | r | l | notFound | notFound |
| jmap.email.blob | mailbox | download the blob of an email only in it | r | l | 404 | 404 |
| jmap.email.seen | mailbox | Email/set keywords/$seen | s | lr | forbidden | forbidden |
| jmap.email.keyword | mailbox | Email/set keywords/$flagged | w | lr | forbidden | forbidden |
| jmap.email.add | mailbox | Email/set mailboxIds adds it | i | l | forbidden | invalidProperties |
| jmap.email.remove | mailbox | Email/set mailboxIds removes it | te | lr | forbidden | forbidden |
| jmap.email.destroy | mailbox | Email/set destroy of an email only in it | te | lr | forbidden | forbidden |
| jmap.email.import | mailbox | Email/import into it | i | l | forbidden | invalidProperties |
| jmap.email.copy.from | mailbox | Email/copy from the owner account into the own | r | l | notFound | notFound |
| jmap.email.copy.into | mailbox | Email/copy from the own account into it | i | l | forbidden | invalidProperties |
| jmap.mailbox.top | account (mailbox) | Mailbox/set create with parentId null (mayCreateTopLevelMailbox) | k |  | forbidden | accountNotFound |
| jmap.submission.as | account (send) | EmailSubmission/set with an Identity of the owner's account | send as |  | forbiddenFrom | accountNotFound |
| jmap.submission.on-behalf | account (send) | EmailSubmission/set adds Sender: the actor | send on-behalf |  | forbiddenFrom | accountNotFound |
| mcp.mail.read | mailbox | mail_search with the owner's account | r | l | no results | no results |
| mcp.mail.send-as | account (send) | mail_send from the owner's address (scope mail:send) | send as |  | tool error forbiddenFrom | tool error forbiddenFrom |
| jmap.calendar.get | calendar | Calendar/get lists it | l |  | notFound | notFound |
| jmap.calendar.sharewith | calendar | Calendar/set shareWith { colleague: mayReadItems } | a | lr | forbidden | notFound |
| jmap.calendar.destroy | calendar | Calendar/set destroy | x | l | forbidden | notFound |
| jmap.calendar.per-user | calendar | Calendar/set color (per user) | l |  | notFound | notFound |
| jmap.event.get | calendar | CalendarEvent/get | r | l | notFound | notFound |
| jmap.event.create | calendar | CalendarEvent/set create in it | iwte | l | forbidden | invalidProperties |
| jmap.event.update | calendar | CalendarEvent/set title | iwte | lr | forbidden | forbidden |
| jmap.event.update-own | calendar | CalendarEvent/set title of an event the actor owns | 2 | lr | forbidden | forbidden |
| jmap.event.destroy | calendar | CalendarEvent/set destroy | iwte | lr | forbidden | forbidden |
| jmap.event.per-user | calendar | CalendarEvent/set alerts (per user) | s | lr | forbidden | forbidden |
| jmap.event.rsvp | calendar | CalendarEvent/set the owner's participationStatus | 1 | lr | forbidden | forbidden |
| jmap.availability | calendar | Principal/getAvailability of the owner counts its events | 0 |  | no busy periods | no busy periods |
| jmap.calendar.create | account (calendar) | Calendar/set create (mayCreateCalendar) | k |  | forbidden | accountNotFound |
| jmap.addressbook.get | addressbook | AddressBook/get lists it | l |  | notFound | notFound |
| jmap.card.get | addressbook | ContactCard/get | r | l | notFound | notFound |
| jmap.card.write | addressbook | ContactCard/set update | iwte | lr | forbidden | forbidden |
| jmap.addressbook.sharewith | addressbook | AddressBook/set shareWith | a | lr | forbidden | notFound |
| jmap.addressbook.destroy | addressbook | AddressBook/set destroy | x | l | forbidden | notFound |
| dav.home.list | calendar | PROPFIND Depth 1 on the owner's home lists it | l |  | not listed | not listed |
| dav.collection.propfind | calendar | PROPFIND Depth 0 on it | r | l | 403 need-privileges | 404 |
| dav.object.get | calendar | GET an event | r | l | 403 need-privileges | 404 |
| dav.report | calendar | REPORT calendar-query / sync-collection | r | l | 403 need-privileges | 404 |
| dav.put.new | calendar | PUT a new event (bind) | i | lr | 403 need-privileges | 403 need-privileges |
| dav.put.update | calendar | PUT a changed event (write-content) | w | lr | 403 need-privileges | 403 need-privileges |
| dav.put.own | calendar | PUT a changed event the actor organizes (mayWriteOwn) | 2 | lr | 403 need-privileges | 403 need-privileges |
| dav.put.per-user | calendar | PUT changing only its VALARMs | s | lr | 403 need-privileges | 403 need-privileges |
| dav.delete.object | calendar | DELETE an event (unbind) | te | lr | 403 need-privileges | 403 need-privileges |
| dav.proppatch.per-user | calendar | PROPPATCH displayname / calendar-color (per user) | l |  | 404 | 404 |
| dav.proppatch.owner | calendar | PROPPATCH calendar-description | x | l | 403 need-privileges | 404 |
| dav.delete.collection | calendar | DELETE it at the owner's URL | x | l | 403 need-privileges | 404 |
| dav.acl.read | calendar | PROPFIND DAV:acl / DAV:invite | a | lr | property 403 | property 403 |
| dav.share | calendar | POST share-resource (or CS:share) granting read | a | lr | 403 need-privileges | 404 |
| dav.card.put | addressbook | PUT a new vCard | i | lr | 403 need-privileges | 403 need-privileges |
| dav.card.get | addressbook | GET a vCard | r | l | 403 need-privileges | 404 |
| dav.mkcalendar | account (calendar) | MKCALENDAR in the owner's home | k |  | 403 need-privileges | 404 |
| dav.inbox | account (calendar) | PROPFIND the owner's scheduling inbox | r |  | 404 | 404 |
| dav.schedule.reply | account (calendar) | PUT the owner's PARTSTAT on an invitation (REPLY with SENT-BY) | 1 |  | 403 need-privileges | 404 |
| dav.schedule.invite | account (calendar) | PUT an event the owner organizes (REQUEST with SENT-BY) | iw |  | 403 need-privileges | 404 |
| dav.freebusy | calendar | outbox POST VFREEBUSY for the owner counts its events | 0 |  | not counted | not counted |

Invariants the suite checks besides the rows (one test each):

1. The owner's rights are `SUPPORTED_RIGHTS[kind]` and cannot be changed by SETACL, shareWith or DAV sharing.
2. "Unknown" and "missing" answer byte-identically in IMAP (`NO [NONEXISTENT]` text), JMAP (`notFound`) and DAV (404
   body), including GETACL/MYRIGHTS on unknown mailboxes and Principal ids of other tenants.
3. `resolveGrantee` gives one answer for unknown, foreign-tenant and non-target identifiers.
4. Per-user \Seen: B reading in A's account leaves A's unseen count; in shared mode it changes it. Subscriptions,
   /private metadata, calendar per-user properties and alerts never leak between principals.
5. POP3 shows only the own INBOX; Vacation and Sieve scripts of another account are never reachable.
6. A shared principal cannot authenticate with any mechanism.
7. A sharee's IDLE/NOTIFY/JMAP push/DAV sync sees the owner's changes to visible objects and no data from invisible
   ones.
8. A grant to an individual creates a ShareNotification (JMAP) for it; a revocation too.
9. Deleting a principal removes its entries everywhere (`forgetPrincipal`); its id never regains access.
   `deletePrincipal` also deletes its account with the shares it granted; a legal hold refuses first.
10. Messages a sharee appends count against the owner's quota; a cross-account copy stores no new blob.
11. An admin who sets grants through the admin API still cannot open the account's data.
12. Removing B from a group revokes B's access within `membership_ttl` with no ACL change.

## Config (all `store.ini [sharing]`)

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | true | false: no sharing (own account only) |
| `membership_ttl` | 60 | seconds a session caches group memberships |
| `max_grants` | 100 | entries per object ACL (jmap-mail-sharing §3.5) |
| `users_may_share_with_anyone` | false | users may grant `anyone` (admins always may) |
| `freebusy` | `tenant` | `tenant`: new accounts' calendar template `anyone: 0`; `none` |
| `directory_book` | true | the virtual company address book |

## Sources

Read for this design (clean-room, 07 §10a.3): draft-ietf-jmap-filenode-22 §6 (files), RFC 4314, RFC 2086, RFC 2342, RFC 5258, RFC 5464, RFC 8620, RFC 8621,
RFC 9670, RFC 9610, draft-ietf-jmap-calendars-35, draft-ietf-jmap-mail-sharing-03, RFC 3744, RFC 6638, RFC 5545
(SENT-BY), RFC 5322 §3.6.2, draft-pot-webdav-resource-sharing-04, Apple CalendarServer caldav-proxy.txt and
caldav-sharing.txt (Apache-2.0 docs). No server source code was read.
