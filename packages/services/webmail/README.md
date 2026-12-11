# @haraka/webmail

A JMAP-only webmail for Haraka: a single-page app (Preact) and the service that serves it at `/webmail` on the
shared HTTP listener in the server process. The interaction model follows Fastmail's web client: a full-width list
(reading pane optional), conversations, keyboard shortcuts (`?` lists them), search operators, undo for every action, undo send. The app talks
only to `haraka-suite/jmap` and signs in through `@haraka/auth`'s `/auth` endpoints.

## What it does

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
- Compose: in the main pane; a split Send button (send later); autosaved drafts, attachments (picker and drop), identity switch with signature swap, rich text, address
  suggestions from mail and JMAP Contacts, send with an undo window (server-side HOLDFOR when the server offers
  `maxDelayedSend`, else in the client), send later, `$answered`/`$forwarded`, Sent move.
- Shell: an app rail (Mail, Calendar, Contacts; a sidebar toggle), a top bar with one search box scoped to the app
  (mail, calendar events, contacts), keyboard shortcuts, share notices, settings and an account menu (appearance,
  sign out); panels on a grey page; labelled toolbar buttons.
- Phones (700 px wide or less): one pane at a time; a top bar with the folder drawer, search, Compose and the account
  menu; the conversation and compose take the whole screen (Back, Close); 44 px touch targets; fields at 16 px on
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
  admin UI opens signed in. Without the admin UI (`@haraka/admin-ui` not in `config/services`) users cannot change
  their own password.
- Settings: identities, VacationResponse, connected apps (OAuth/MCP clients, with Disconnect), sign out everywhere (every session, connected app and app password), appearance (dark mode), shortcuts, and a Sieve filter editor (rules ↔
  Sieve through JMAP Sieve, with a raw editor).
- Security: DOMPurify plus a sandboxed `srcdoc` frame with its own CSP, remote images blocked until allowed, `cid:`
  images, noopener links; cookie sign-in with an in-memory CSRF token; nothing secret in storage but the S/MIME
  private key, sealed under the user's passphrase.
- S/MIME (`[smime] enabled`, below): signed and encrypted mail read and sent, keys kept in the browser.
- Installable app: manifest, service worker, offline start, notification opt-in.

## Public API

- Service: `service` (`webmailService()`), `webmailService({ prefix?, build? })`. Needs no service refs. HTTP mounts:
  `/webmail` (`auth: none`), and `/` exactly, which answers `302 Location: /webmail/` (the query is dropped) so the
  server's bare address opens the webmail; every other path keeps its own mount. Health: `webmail` (fails when the
  app is not built).
- `webmailConfigShape`, `WebmailConfig`, `RuntimeConfig`, `DEFAULT_ASSETS`.
- Scripts: `npm run build:ui|typecheck:ui|dev|e2e|e2e:suite|e2e:filters|shots -w @haraka/webmail`.

## Configuration

`webmail.ini`:

| Key                  | Default                                                                         |
| -------------------- | ------------------------------------------------------------------------------- |
| `[main] title`       | `Haraka Webmail`                                                                |
| `[main] session_url` | `/.well-known/jmap` (another origin must also be in `[csp] connect`)            |
| `[main] auth_url`    | `/auth`                                                                         |
| `[main] auth`        | `cookie` (sign in through `auth_url`), or `basic` (HTTP Basic straight to JMAP) |
| `[main] undo_send`   | `10s` (0–60 s)                                                                  |
| `[main] admin_url`   | `/admin/` (empty = no "Account & security" or "Admin panel" link)               |
| `[main] assets`      | empty = this package's `ui-dist`                                                |
| `[csp] connect`      | extra `connect-src` origins                                                     |
| `[smime] enabled`    | `false`; `true` turns on S/MIME (see below) and serves `smime-roots.pem`        |

## S/MIME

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

## Standards

RFC 8620 and 8621 (JMAP client), RFC 8551 (S/MIME 4.0), RFC 9670 (sharing, principals), draft-ietf-jmap-mail-sharing, RFC 5322 §3.6.2 (Sender), 9425 (quota display), 9661 (Sieve scripts), 9610 (contacts), RFC 4865 HOLDFOR
through JMAP submission; draft-ietf-jmap-calendars-35 and JSCalendar (RFC 8984, jscalendarbis); Content Security
Policy Level 3.

## Depends on / used by

- Depends on: `@haraka/config/schema`, `haraka` (service types); `haraka/core/rights` (share levels), `preact`,
  `dompurify`, `pkijs` and `asn1js` (bundled into the app).
- Used by: loaded by `haraka` through `config/services`.

## Tests

```sh
node --test 'packages/services/webmail/test/**/*.test.ts'
npm run e2e -w @haraka/webmail          # Playwright against an in-memory JMAP server: desktop Chromium, an iPhone
                                        # (WebKit, 393x852) and an Android phone (Chromium, 360x780)
npm run e2e:suite -w @haraka/webmail    # the app against the real server (npm run e2e:webmail at the root), calendar included;
                                        # the calendar views on both phones; S/MIME between two accounts
npm run e2e:filters -w @haraka/webmail  # the filter editor against the suite (desktop and both phones)
npm run shots -w @haraka/webmail        # screenshots against the suite into test-results/shots/
npm run dev -w @haraka/webmail          # http://127.0.0.1:26080/webmail/  alice@example.com / alice-password
```

The UI components in `ui/` are outside the node coverage gate; Playwright tests them. `PHONE_SHOTS=1` makes the
phone tests write their screenshots (light and dark) to `test-results/phone-shots/`.

## Limits and gaps

- Web Push delivery is not tested end to end (headless Chromium has no push service).
- Rich text has no inline images or tables; no rich-text signatures.

- Sharing: shared calendars show one owner at a time; mail shortcuts are off in another account's folders.
- Calendar: the display zone is the browser's; no undo, no event search; replies are for the whole series.
- Contacts: no groups, no vCard import/export.
- Phones: the mini month's days are 44 px tall but a seventh of the drawer wide (about 31 px on a 360 px phone);
  there is no swipe to archive or pull to refresh.
