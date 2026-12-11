# @haraka/jmap

The JMAP server: core, mail, submission, push, blobs, quotas, Sieve, contacts and calendars. The `jmap` service
(`config/services` line `@haraka/jmap`) mounts its endpoints on the server's shared HTTP listener in the server
process; the webmail is its main client.

## What it does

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

## Public API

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

## Configuration

`jmap.ini`:

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `public_url` (the session's URLs for a Host that is not one of the server's names; empty: from each request), `hostname` (`localhost`, for generated Message-IDs), `allow_insecure` (false) |
| `[limits]` | `max_size_upload` (50MB), `max_concurrent_upload` (4), `max_size_request` (10MB), `max_concurrent_requests` (4), `max_calls_in_request` (32), `max_objects_in_get` (500), `max_objects_in_set` (500), `account_idle` (10m) |
| `[calendars]` | `enabled` (true; needs the groupware service) |
| `[push]` | `max_ping` (300 s), `max_subscription_age` (7d), `vapid_public_key`, `vapid_private_key` (empty: a new pair at every start), `vapid_subject` (`mailto:postmaster@localhost`), `allow_http_push` (false), `allow` (CIDRs a push endpoint may resolve to although not public; empty: public addresses only) |

## Standards

RFC 8620 (JMAP core), 8621 (mail), 9670 (sharing), draft-ietf-jmap-mail-sharing-03, 8887 (WebSocket), 9404 (blobs), 9425 (quotas), 9007 (MDN), 9661 (Sieve), 9610
(contacts), 9553 (JSContact), draft-ietf-jmap-calendars-35, RFC 8030, 8291, 8292 and 9749 (Web Push and VAPID),
4865 (FUTURERELEASE parameters), 7807 (problem details).

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `haraka-suite/store`, `@haraka/message-index`, `haraka/queue`,
  `@haraka/sieve`, `haraka-suite/groupware`, `@haraka/auth`, `haraka` (service types); `@haraka/email-address`.
- Used by: loaded by `haraka` through `config/services`; `webmail` talks to it over HTTP.

## Tests

```sh
node --test 'packages/protocols/jmap/test/**/*.test.ts'
node conformance/jmap/run.ts   # JMAP-TestSuite (see conformance/jmap/README.md)
```

`client.test.ts` drives the server with `jmap-client-ts`; `calendars/calendars.test.ts` checks the draft-35 figures;
`sharing-matrix.test.ts` runs every `jmap` case of the sharing enforcement matrix against `createServer`.

## Limits and gaps

- JMAP-TestSuite: 159 of 173 files pass.
- After a restart, Thread/changes can answer `cannotCalculateChanges` for a thread this process never saw.
- Web Push subscriptions are capped at 20 per account (`WebPushOptions.maxSubscriptions`, returning `overQuota`), validate P-256 curve membership on `p256dh`, refuse HTTP redirects, and enforce a 10 s HTTP timeout; subscriptions re-arm when their account is next used after a restart; without configured VAPID keys,
  subscriptions made before a restart stop verifying.
- Sharing: per-occurrence per-user overrides are not read or written; `Principal/getAvailability` never shows event
  details; the directory book's changes are not in `/changes`.
- Calendars: no recurrence expander is wired, so `expandRecurrences` over a rule answers `cannotCalculateOccurrences`
  and time-range filters of recurring events are approximate; `sendSchedulingMessages` to other participants is
  refused; per-occurrence per-user alerts of shared events are not read.
