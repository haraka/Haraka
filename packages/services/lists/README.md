# @haraka/lists

Mailing lists for the suite: a list principal (kind `list`) in the directory becomes a mailing list when it has list
settings. Its posts are rewritten and re-sent to each member; plain distribution lists and groups keep expanding as
before.

## What it does

- Posts (`createListEngine` → the delivery step's `MailingLists` seam, `mailingListsRef`): the post policy decides
  (`members`, `anyone`, `moderated`; owners and moderators always post). Each member gets one copy with its own VERP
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
  notices name the `+` forms.
- Request limits (`createRequestLimiter`, lists.ini `[limits]`): confirmation requests and `+help` replies mail an
  address a stranger chose, so they are counted per client IP (IPv6 per /64), per address and in all over a window, in
  the lists database for every worker. Over a bound the form answers 429 and a mail command is dropped; the first
  request over a bound in a window logs a warning. A request counts before any lookup, so a 429 tells nothing about
  who is subscribed.
- Moderation: a held post waits in the list's queue (at most `max_held`, then 4.3.1); owners and moderators get a
  notice and approve by replying (`+approve-<id>-<mac>`) or reject (`+reject-<id>-<mac>`), or decide in the admin UI.
  Both need the token and a From that is an owner or moderator.
- Bounces: an RFC 3464 report with `Action: failed` and a 5.x.x status to a member's VERP address counts a hard bounce;
  `bounce_limit` of them within `bounce_window` disable the member. Delay notices and auto-replies count nothing.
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

## Public API

- `createListEngine(options)` → `ListEngine` (`has`, `receive`, `approve`, `reject`, `request`, `confirm`,
  `unsubscribe`). Seams: `send` (one `ListMail` per recipient), `dmarc`, `sign`, `seal`, `limiter`.
- `createRequestLimiter({ kv, log, limits })` → `RequestLimiter`; pass the same one to the engine and the public pages.
- `ListStore` on an `@haraka/auth` `SqlDb` (`migrateLists` first): its own `list_*` tables and version.
- `listSettings(input, base)`, `listsPublicHandler`, `listsAdminHandler`, `ListMessage`, `hardBounce`, `listMac`.
- `listsArchiveHandler({ engine, store, directory, mail, viewer, script })` → the `archive` option of
  `listsPublicHandler`; `viewer` returns the signed-in reader's addresses, `script` the bytes of `archive.js`
  (by default a checkout bundles `ui/archive.ts` with esbuild on first use; `npm run build:ui` writes
  `ui-dist/archive.js`, which an installed package ships). `ArchiveMailbox` reads an archive from a `StoreService`.
- `listArchive({ mail, sharing, directory, store, log })` → the `archive` option of `createListEngine` and the
  `listArchive` option of the HTTP handlers: sets up a list's archive account and shares, stores posts, counts them.
  A list principal saved before lists had accounts gets one through `directory.admin`. Its `subscriber` method is the
  third argument of `new ListStore(db, now, changed)`, which calls it after each subscriber change.

## Configuration

`config/services` lists `lists` (after `auth` and `store`, before `deliver`); without it lists expand as before.
`lists.ini`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `[main] url` | `https://<me>` | HTTPS origin of the unsubscribe, confirmation, homepage and archive pages |
| `[main] bounce_limit` | `3` | Hard bounces that disable a member |
| `[main] bounce_window` | `30d` | The count starts over after this long without a bounce |
| `[main] max_held` | `1000` | Held posts per list |
| `[limits] per_ip` | `10` | Requests per client IP (IPv6 /64) in a window; `0` is no bound |
| `[limits] per_address` | `3` | Requests naming one address (form address, command sender), over every list |
| `[limits] global` | `200` | Requests from everyone |
| `[limits] window` | `1h` | The counting window |
| `[store] backend` | `sqlite` | `sqlite` or `postgres` (with `@haraka/postgres` installed) |
| `[store] path` | `data/lists.sqlite` | SQLite file |
| `[store] url`, `schema` | unset, `haraka_lists` | Postgres |

## Standards

RFC 2369, RFC 2919, RFC 8058, RFC 3834, RFC 3464, RFC 8617 (ARC), RFC 9989 (DMARC), RFC 5233, RFC 5064
(Archived-At), RFC 5256 (threads), RFC 4155 (mbox).

## Limits and gaps

- Settings and moderation in the API are for operators; tenant admins do not reach them yet.
- Each member's copy is its own queue item (VERP), signed and sealed on its own.
- A mailing list nested in a group expands as a plain list through the group.
- The web archive groups posts by the UTC month they reached the archive. It lists attachments without serving them,
  and shows no `cid:` images. A part over 1 MiB is shown cut; the mbox has all of it.
- The session cookie is `SameSite=Strict`: a members-only archive link opened from a mail app asks to sign in once;
  the page links back to itself, and that click carries the cookie.
