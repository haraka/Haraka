# @haraka/dav

CalDAV and CardDAV: WebDAV over the groupware store, mounted at `/dav/` on the server's shared HTTP listener. The `dav`
service (`config/services` line `@haraka/dav`) runs in the server process; the `store` service provides the groupware
store it reads.

## What it does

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

## Public API

- `@haraka/dav/config`: `davConfigShape` alone (no runtime imports), for the store service reading `dav.ini`.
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

## Configuration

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

## Standards

RFC 4918 (WebDAV), 5689 (extended MKCOL), 5397, 3744 (ACL properties), 6578 (sync), 6764 (discovery), 6352
(CardDAV), 7617 (Basic), 3253 §3.8 (expand-property), 5545 §3.2.18 (SENT-BY), 5322 §3.6.2 (Sender),
draft-pot-webdav-resource-sharing-04, Apple CalendarServer caldav-sharing and caldav-proxy (documents), and its `X-CALENDARSERVER-MASK-UID` in outbox free/busy requests (the event being scheduled counts as free). CalDAV (RFC 4791) and scheduling (RFC 6638) only in part; see the gaps.

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/groupware`, `@haraka/auth`, `haraka` (service types).
- Used by: `haraka` (its `store` service reads `davConfigShape`), `bundle` (quickstart).

## Tests

```sh
node --test 'packages/protocols/dav/test/**/*.test.ts' packages/kernel/haraka/test/dav.test.ts
node --test packages/protocols/dav/test/sharing-matrix.test.ts   # the DAV rows of the sharing enforcement matrix, end to end
npm run conformance:caldavtester    # CalDAVTester CardDAV suites in a container (Docker)
node conformance/dav/caldavtester.ts --suite sharing   # its sharing, proxy and ACL-report suites
npm run conformance:radicale        # black-box differential against Radicale (Docker; --start-radicale)
node conformance/dav/server.ts --port 40080   # a DAV server for manual clients
```

`tsdav.test.ts` runs the tsdav client (discovery, list, create/update with If-Match, sync, delete). CalDAVTester
differences are listed in `conformance/dav/expected.json`, Radicale differences in
`conformance/dav/radicale-expected.json`.

## Limits and gaps

- No CalDAV REPORTs (`calendar-query`, `calendar-multiget`, `free-busy-query`) and no MKCALENDAR; no implicit
  scheduling (no iMIP service is provided).
- expand-property only on principals and proxy groups.
- Sharing: mount URL names are fixed; home-wide REPORTs skip mounts.
- The codec accepts control characters and repeated UIDs that CalDAVTester expects refused.
