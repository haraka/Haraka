# Files reference

The file store, its WebDAV mount, the JMAP FileNode methods and the limits they share. The how-to is in the
[Files guide](../guide/files.md). Rights and sharing in general are in [Sharing](sharing.md).

## Where it lives

| What | Where |
| --- | --- |
| Types, limits, name rules, ETags, download headers, `files.ini` shape | `packages/kernel/suite/src/files/` (`#files`) |
| Tables, engine, quota pool, garbage collection, sweep | `packages/kernel/suite/src/store/` |
| WebDAV (`/dav/files`) | `packages/kernel/suite/src/dav/files/` |
| JMAP FileNode | `packages/kernel/suite/src/jmap/files/` |
| Webmail Files view | `packages/kernel/suite/src/webmail/`, `packages/kernel/suite/ui/webmail/` |
| MCP tools | `packages/kernel/suite/src/mcp/jmap/files.ts` |
| Rights letters and presets | `packages/kernel/haraka/src/core/rights.ts` |

Every protocol calls one `FileStore`, so a rule holds the same way over WebDAV, JMAP, the webmail and MCP.

Sources: RFC 4918, RFC 4331, RFC 9110, RFC 9530, RFC 8620, RFC 9404, RFC 9425, RFC 9670, RFC 4314,
draft-ietf-jmap-filenode-22, Microsoft MS-WDV and the Microsoft WebClient documentation, rclone and Go `x/net/webdav`
(MIT/BSD) and the sabre/dav client notes (BSD).

## Names and limits

One `validateName` serves every protocol.

| Rule | Value |
| --- | --- |
| Uniqueness | Per folder, ignoring case (`foldName`). The typed case is kept. JMAP `caseInsensitiveNames: true`. |
| Unicode | Stored as NFC. JMAP refuses other forms; WebDAV normalises first. |
| Name length | 255 UTF-8 bytes (`MAX_NAME_BYTES`) |
| Forbidden | `/`, NUL, control characters (C0, DEL, C1), lone surrogates, U+FFFE, U+FFFF, `< > : " \ \| ? *`, the names `.` and `..`, a trailing space or dot |
| Reserved at the top level | `Trash`, `Shared with me` |
| Depth | 32 levels (`MAX_DEPTH`); a top-level node is level 1 |
| Path | 1 024 bytes (`MAX_PATH_BYTES`) |
| Entries per folder | 100 000 (`MAX_CHILDREN`) |
| Nodes in one copy | 10 000 (`MAX_SUBTREE_NODES`) |
| Nodes per account | `files.ini [limits] max_nodes`, default 1 000 000 |
| File size | `files.ini [limits] max_file_size`, default 2 GB, at most 5 GiB (`MAX_FILE_SIZE_CEILING`) |
| Locks per account | 1 000 (`MAX_LOCKS_PER_ACCOUNT`) |
| Query scan | 10 000 rows (`QUERY_MAX_ROWS`) |
| Debris names | `.DS_Store`, `._*`, `Thumbs.db`, `desktop.ini`, `~$*`, `.~lock.*#`, `*.tmp`, `*.swp` (`isTransientName`): deleted for good, not trashed |
| Scratch names | `._*` and `.DS_Store`, `Thumbs.db`, `desktop.ini`, `.Spotlight-V100`, `.Trashes`, `.fseventsd`, `.TemporaryItems`, `.apdisk`, `.metadata_never_index`, compared like names (`isScratchName`): WebDAV keeps them out of the tree, see Scratch names |

The configuration keys of `files.ini`, `dav.ini [files]` and `jmap.ini [files]` are in the
[generated configuration reference](generated/config.md#filesini).

## Rights

A folder carries rights as RFC 4314 letters. A file has none of its own: it uses its parent's. Rights on a folder are
the union of the entries on it and on every folder above it, computed when a request is checked. Moving a folder
changes the rights of its whole subtree at once. The owner always holds every letter.

| Letter | Allows | JMAP `FileNodeRights` | WebDAV privilege |
| --- | --- | --- | --- |
| `l` | list the folder and see its children | part of `mayRead` | read (names) |
| `r` | read content and properties | `mayRead` (`lr`) | `DAV:read` |
| `w` | replace content, change media type, times, take locks | `mayModifyContent` | `DAV:write-content`, `DAV:write-properties` |
| `i` | add children; copy or move in | `mayAddChildren` | `DAV:bind` |
| `x` | rename, move out, delete | `mayRename`, `mayDelete` | `DAV:unbind` |
| `a` | read and change the ACL | `mayShare` | `DAV:read-acl`, `DAV:write-acl` |

Presets: read `lr`, write `lrwix`, manage `lrwixa`. `mayRename` and `mayDelete` share `x`, so a client that sets them
to different values gets `invalidProperties`.

| Operation | Needs |
| --- | --- |
| See that a node exists | one of `l r i x a` on it (folder) or on its parent (file); or it is an ancestor of a folder shared with the actor |
| List a folder | `l` |
| Read content | `r` |
| Create in a folder; copy or move in | `i` on the target folder |
| Replace content, change media type or times; lock, refresh, unlock | `w` |
| Rename or move out | `x` on the node (file: on its parent), plus `r` on it and `i` on the target |
| Delete | `x`. For anyone but the owner this moves the node to the **owner's** Trash |
| Copy | `r` on the source, `i` on the target |
| Read or change a folder's ACL | `a` |
| Destroy for good, restore, empty Trash | owner only |

An ancestor that is only visible because a folder below it is shared is returned without content properties. A node
the actor cannot see answers like a missing one in every protocol.

Sharing is limited to folders and to users on this server. There are no public links. A sharee's delete is a destroy as
seen by that user: the node leaves their view and sits in the owner's Trash. Users share with `ShareKind` `files`; the
[sharing reference](sharing.md) has the model.

## Errors

| Store code | WebDAV | JMAP `FileNode/set` |
| --- | --- | --- |
| `FILES_NO_NODE` | 404 | `notFound`; `invalidProperties` for an unknown `parentId` |
| `FILES_NO_PERMISSION` | 403 with `DAV:need-privileges` | `forbidden` |
| `FILES_EXISTS` | 412 with `Overwrite: F`; 405 for MKCOL on an existing name | `alreadyExists` with `existingId` |
| `FILES_NOT_DIRECTORY`, `FILES_IS_DIRECTORY` | 409 / 405 | `invalidProperties` |
| `FILES_HAS_CHILDREN` | not used: DELETE is recursive | `nodeHasChildren` |
| `FILES_CYCLE`, `FILES_NAME_INVALID`, `FILES_TOO_DEEP` | 403 / 409 | `invalidProperties` |
| `FILES_ROLE` | 403 | `forbidden` or `alreadyExists` |
| `FILES_TOO_MANY` | 507 | `limit` |
| `FILES_TOO_BIG` | 413 | `tooLarge` |
| `FILES_OVER_QUOTA` | 507 with `DAV:quota-not-exceeded` | `overQuota` |
| `FILES_PRECONDITION` | 412 | `stateMismatch` |
| `FILES_LOCKED` | 423 | `forbidden` |
| `FILES_NO_LOCK` | 412 | not used |
| `FILES_BLOB_MISSING` | 500 | `blobNotFound` |
| `FILES_DIGEST` | 400 | 400 on a direct write |
| `FILES_EXPIRED` | 403 with `DAV:valid-sync-token` | `cannotCalculateChanges` |
| `FILES_BUSY` | 503 with `Retry-After: 1` | `serverUnavailable` |
| `FILES_UNAVAILABLE` | 503 with `Retry-After: 30` | `serverUnavailable` |
| `FILES_CORRUPT` | 500 | `serverUnavailable` |

A node the actor cannot see answers 404 in WebDAV and `notFound` in JMAP, with the same text as a missing one.

## WebDAV

Mount: `/dav/files/<account>/`, beside the CalDAV and CardDAV mount `/dav/`. `<account>` is the store account id.
`/dav/files/` itself is a read-only collection that lists the accounts the user may open.

| Layout | Meaning |
| --- | --- |
| `/dav/files/<account>/` | the account's root |
| `/dav/files/<account>/Trash/` | Trash, a real top-level folder |
| `/dav/files/<account>/Shared with me/<folder> (<owner>)/…` | a folder another user shared, run against the owner's account under the sharee's rights |

**Authentication.** Basic (the account password, or an app password with scope `files`, `http` or none) and Bearer. A cookie
session gets 403 on every method except OPTIONS. There is no CORS. Basic needs TLS or a loopback peer. The 401 challenge names the realm and
`charset="UTF-8"`. Wrong passwords share the throttle of the other HTTP logins.

**Class.** `DAV: 1, 2, 3`, `MS-Author-Via: DAV`. OPTIONS is answered before authentication and does not reveal whether a
path exists.

| Method | Behaviour |
| --- | --- |
| `PROPFIND` | Depth `0` or `1`. Depth `infinity` or none on a folder: 403 `DAV:propfind-finite-depth`. A listing is cut at `max_propfind_members` with a 507 entry. |
| `PROPPATCH` | Only the Windows time properties: `Win32CreationTime`, `Win32LastModifiedTime` are stored; `Win32LastAccessTime`, `Win32FileAttributes` are accepted and dropped. Every other property: 403 `DAV:cannot-modify-protected-property`. |
| `GET`, `HEAD` | Files: `Content-Length`, `ETag`, `Last-Modified`, one `Range` (206, 416), `If-Range`, conditional requests. Folders: 200 and a short text body. |
| `PUT` | Streams into the blob store, then commits the node in one step. A dropped or oversize upload stores nothing and the old content stays. 201 new, 204 replaced, with `ETag`. `If-Match` and `If-None-Match` apply at the commit. A parent that does not exist: 409. `Content-Range`: 400. `Content-Encoding` other than `identity`: 415. `Repr-Digest` or `Content-Digest` with `sha-256` is checked. `X-OC-Mtime` sets the modified time and is answered with `X-OC-Mtime: accepted`. |
| `MKCOL` | 201. An existing name: 405. A missing parent: 409. A body: 415. |
| `DELETE` | Moves to Trash (204). Inside Trash it destroys. Debris names are destroyed. A locked descendant or one the user may not delete gives a 207 naming it, and nothing is deleted. |
| `COPY`, `MOVE` | `Destination` must be on the same host under `/dav/files/` (502 otherwise). `Overwrite` `T` or `F`. COPY: Depth `infinity` or `0`. One commit for the whole tree: all or nothing. Blobs are shared, so a copy moves no bytes. MOVE inside an account keeps the node id and ETag. Trash, account roots and mount roots cannot be moved or deleted. |
| `LOCK`, `UNLOCK` | Exclusive write locks only; a shared lock request gets 501. A LOCK on an unmapped name creates an empty file (201). Depth `0` or `infinity`. |
| `REPORT` | `sync-collection` only (RFC 6578), level 1, Depth 0: the changes below a folder since a sync token. An unknown or expired token: 403 `DAV:valid-sync-token`. A long answer ends with the 507 element. |

Other methods (`POST`, `PATCH`, `SEARCH`, `MKCALENDAR`): 405 with `Allow`.

**Properties.** All live properties are read-only, except the Windows times above. There are no dead properties.

| Property | Value |
| --- | --- |
| `resourcetype`, `displayname` | folders have `collection` |
| `getcontentlength`, `getcontenttype`, `getetag` | files; the ETag is `"<blobId>"`, strong. Folders have none |
| `getlastmodified` | the node's `modified`, always GMT, whole seconds |
| `creationdate` | RFC 3339, when known |
| `supportedlock`, `lockdiscovery` | exclusive write |
| `quota-used-bytes`, `quota-available-bytes` | the account's pool: the same on every resource. `available` is left out without a quota limit |
| `current-user-privilege-set` | from the user's rights |
| `iscollection`, `Win32CreationTime`, `Win32LastModifiedTime` | for Microsoft clients |
| `sync-token`, `supported-report-set` | folders only; not in `allprop` |

Unsupported properties (Apple, ownCloud, Nextcloud, Fastmail `sha1hex`, `Win32LastAccessTime`) answer 404 inside a 207.

**Locks.** A lock belongs to the user that took it and is valid from any of their sessions. Tokens are
`urn:uuid:<v4>`. Locks are stored: a restart keeps them. The timeout is the requested one, at most `dav.ini [files] lock_timeout` (1 hour by default, also the default timeout). A write to a locked node by JMAP, the webmail or MCP succeeds only for the lock's owner;
others get `forbidden`. A request that needs a token and lacks it gets 423 `DAV:lock-token-submitted`.

**Scratch names.** Finder and Windows write clutter into every folder they open. Over WebDAV, a scratch name (table
above) that is not a real node lives in an in-memory area. PUT, GET, HEAD, PROPFIND, PROPPATCH of the Windows times,
DELETE, MKCOL, COPY, MOVE, LOCK and UNLOCK work on it as on a file or folder; a scratch folder holds scratch entries.
The listing of the real folder shows the entries, and REPORT `sync-collection`, JMAP, the webmail, MCP, the quota, Trash,
the change log and blob storage never see them. An entry belongs to the user that wrote it, in the folder where it wrote
it: the owner of a shared folder does not see a guest's entries. Every check of a real request runs first. Seeing an
entry needs `l` on the folder and changing one needs `i`. A real node of the same name wins, so no migration is needed;
`~$*`, `.~lock.*#`, `*.tmp` and `*.swp` stay real files. COPY or MOVE between a scratch name and a real name is 403
`h:scratch-name`. A scratch lock is a record with a token and a timeout that nothing enforces, so writes need no `If`
header, and a new LOCK replaces the old one.

Bounds are constants: 1 MiB per entry, 4 MiB and 256 entries per user, 64 MiB and 4 096 entries over all users. The least
recently used entry goes first. An entry expires one hour after its last use. A PUT over a bound still answers 201 or 204
and drops the entry, so a later GET is 404. The area lives in one process: a restart, or another node, starts empty.

**Downloads.** Every GET sends `Content-Disposition: attachment`, `Content-Security-Policy: default-src 'none'; sandbox`,
`X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: private, no-cache` and
`Accept-Ranges: bytes`. JMAP downloads send the same headers from the same function (`downloadHeaders`).

**Limits.** The mount's body size is `files.ini [limits] max_file_size`. The listener sets no request timeout for it, and `http.ini body_idle_timeout` drops an upload that stalls. A user runs at most `max_concurrent_transfers` uploads at once (503 with `Retry-After`). An `Expect: 100-continue` is answered only after authentication, rights and quota are checked.

**Conditions in error bodies.** `DAV:propfind-finite-depth`, `DAV:lock-token-submitted`, `DAV:lock-token-matches-request-uri`,
`DAV:no-conflicting-lock`, `DAV:cannot-modify-protected-property`, `DAV:quota-not-exceeded`, `DAV:need-privileges`,
`DAV:valid-sync-token`, `DAV:number-of-matches-within-limits`, and in the namespace `https://harakamail.com/ns/files`
`invalid-name`, `path-too-long`, `scratch-name`, `too-many-nodes` and `too-many-locks`.

**Not supported.** Dead properties, shared locks, other reports, the RFC 3744 ACL methods, `/.well-known/webdav`, and
sharing changes (made in JMAP or the webmail). A user whose domain has Files switched off gets 403.

## JMAP

Capability `urn:ietf:params:jmap:filenode`, from [draft-ietf-jmap-filenode-22](https://datatracker.ietf.org/doc/draft-ietf-jmap-filenode/).
The draft is not final. The server marks it experimental with a second session capability,
`https://harakamail.com/jmap/filenode-draft`, whose value is `{ "draft": "draft-ietf-jmap-filenode", "revision": 22,
"experimental": true }`. A wire change in a later draft is a change here too.

The capability is in the session and in the `accountCapabilities` of every account where the user has a file right,
unless `files.ini`, `jmap.ini [files] enabled` or the domain's **Files** switch turns it off. Account values:

| Property | Value |
| --- | --- |
| `maxFileNodeDepth` | 32 |
| `maxSizeFileNodeName` | 255 |
| `forbiddenNameChars` | `<>:"\|?*` (the name rules above also refuse `/` and control characters) |
| `supportedNodeTypes` | `Directory`, `File` |
| `fileNodeQuerySortOptions` | `id`, `name`, `tree`, `nodeType`, `size`, `mediaType`, `created`, `modified` |
| `mayCreateTopLevelFileNode` | `true` in the user's own account; for a shared account, only with the right on the root |
| `caseInsensitiveNames` | `true` |
| `webWriteUrlTemplate` | `<origin>/jmap/files/write/{id}` |
| `webUrlTemplate`, `webTrashUrl` | `null` |

Methods: `FileNode/get`, `/changes`, `/set`, `/copy`, `/query`, `/queryChanges`. Query filters: `isTopLevel`, `parentId`, `ancestorId`, `descendantId`, `nodeType`, `role`, `hasAnyRole`, `blobId`,
`isExecutable`, `createdBefore` and `createdAfter` (and the same for `modified` and `accessed`), `minSize`, `maxSize`,
`name`, `nameMatch`, `mediaType`, `mediaTypeMatch` and `text`; sort by the properties above. A query that names
`ancestorId` or `descendantId` has no `/queryChanges`. The state string is `f<token>`. A sharee's `/changes` can answer `cannotCalculateChanges`.
`FileNode/set` and `/copy` take `onExists` (`null`, `"rename"` or `"replace"`) and `onDestroyRemoveChildren`.

**Trash.** The draft has no delete. The server keeps one top-level directory with role `trash`; it cannot be renamed,
moved or destroyed, and no client sets a role. To delete, move a node into it. The vendor property
`harakamail.com:trashedFrom` (`{ parentId, name, at }`) records where a node came from and is returned only when named in
`properties`. To restore, update `harakamail.com:trashedFrom` to `null`: the node returns to its original folder, or to
the top level when that folder is gone, and the answer then carries `harakamail.com:restoredToTopLevel: true`. Moving the
node out of Trash with a plain `parentId` also works. The Trash sweep destroys entries older than
`files.ini [trash] keep`.

**Blobs.** Content enters through `POST /jmap/upload/<accountId>/` (up to `max_size_upload`) or directly through
`PUT /jmap/files/write/{id}` (up to `max_file_size`; an app password with scope `files` works there). The direct write takes `If-Match` with the file's blob id, and
`Repr-Digest: sha-256` checked against the blob id. Downloads: `GET /jmap/download/<accountId>/<blobId>/<name>`, with
`Range`, `If-Range` and `HEAD`; the headers are the WebDAV ones. A `blobId` that a node names stays valid while the
node exists. An upload that no node references is removed after 24 hours.

**Quota** (RFC 9425). Two objects per account: `storage` (`octets`, the pool of mail and files;
`types` `Email` and `FileNode`) and `filenodes` (`count`, the live nodes against `max_nodes`). The `Quota` state also
moves when a file changes. A write that would exceed either is `overQuota`; a direct write answers 507.

**Sharing.** `shareWith`, `myRights` and `isSubscribed` are on directories. A direct grant to one user subscribes them;
a grant to a group or `anyone` does not. `shareWith` is `{}` for a directory nobody shares with, and null where the user
may not read it. A share notification has `objectType` `FileNode`. The owner's account appears in the sharee's session
with `mayCreateTopLevelFileNode: false`.

**Push.** A file change reaches EventSource and WebSocket subscribers as a `FileNode` state change.

**Not supported.** `SymLink` (`invalidProperties`), the `body` filter (`unsupportedFilter`), `metadata`,
`privateMetadata` and `xattr`, `PATCH` writes (415), archive build and extract, `blob2`, and
`urn:ietf:params:jmap:conditional`.

## MCP

Tools `files_list`, `files_get`, `files_read` (scope `files:read`), `files_write` and `files_trash` (scope `files:write`):
[AI assistants](../guide/ai-assistants.md) and the [MCP threat model](mcp-threat-model.md).

## Quota

Files and mail share the account's `quota.storage` (the directory's Storage limit). Used space is the mail bytes plus the
live file rows (Trash included; rows held back by a legal hold or waiting for purge are not counted). Calendars and
contacts are limited to what the limit leaves after both.

- Mail delivery ignores the file counter, so files never cause a mail bounce.
- A file write is refused when mail and files together would exceed the limit, in the same transaction that writes
  it. The HTTP layer also refuses early from `Content-Length`.
- `max_nodes` is checked in the same transaction.
- Without a quota limit, no space check applies.
- The admin API reports one account at `GET /api/v1/store/usage/<principal id>`: `used`, `limit`, `mail`
  (`bytes`, `messages`), `files` (`bytes`, `nodes`) and `maxNodes`.

## Blob lifetime and garbage collection

The files of the tree are blobs in the shared blob store, named by their SHA-256 digest. Two nodes with the same content
share one blob, and a copy adds a row, not bytes.

| Event | Row | Blob |
| --- | --- | --- |
| Move to Trash, restore | moved | kept |
| Overwrite | same row, new blob | the old blob is unreferenced |
| Copy | new row | shared |
| Purge (Trash expiry, destroy) | row deleted | unreferenced; removed by a later garbage collection after the grace period |

Garbage collection treats every blob named by a message or by a file row of any state (live, trashed, waiting for
purge, held) as referenced. A blob is kept for 48 hours after it was stored, longer than the 24-hour lifetime of a
JMAP upload.

The collection runs once per install, every `store.ini [gc] interval` (daily by default; `0` turns it off), and on
demand with `haraka store gc [--dry-run]`. The Trash sweep runs every `files.ini [trash] sweep_interval`. Their last
runs are at `GET /api/v1/store/maintenance`; the admin UI shows them on the dashboard, and counts a job that failed or
has not succeeded within three intervals as something to do.

## Legal hold

Files are not removed by age policies. The only automatic removal is the Trash sweep.

On an account under a legal hold, the removal paths keep the file as a hidden row instead of deleting it:

- Destroying a file, Trash expiry and the purge sweep mark the row as held. Every protocol hides it, it no longer
  counts against the quota, and its blob stays referenced.
- Overwriting a file's content first keeps a hidden row with the old content and times.
- Trash moves, renames and moves destroy nothing and need no action.
- `deleteAccount` is refused for a held account.
- When a hold is released, the next sweep deletes the hidden rows.

Not in this version: listing, exporting and releasing single held files, an audit entry for them, `haraka store export`
for files (it covers mail, calendars and contacts), and age policies for files.

## Backup

The tree, rights, locks and counters are tables in each account's database; the bytes are in the blob store. The
[backup procedure](../guide/README.md#backups) needs no extra step. A restored lock expires on its own.
