# @haraka/suppression

Per-tenant suppression lists for senders: addresses and domains mail is no longer sent to, added by hard bounces,
feedback-loop complaints (RFC 5965 ARF), one-click unsubscribes (RFC 8058) and operators. Part of `haraka` (the MTA),
so it runs without haraka-suite. Off unless `config/services` lists `suppression`; an install without it runs exactly
as before.

## What it does

- **The list** (`suppressionListRef` in `@haraka/core`): entries `{ tenant, target, reason, source, created, expires }`.
  `target` is a lower-cased address or a domain (covering every address in it); `reason` is `bounce`, `complaint`,
  `unsubscribe` or `manual`. Each tenant has its own list; `null` is the install's own. Matching ignores case. An entry
  past `expires` no longer applies and is deleted within the hour.
- **SMTP RCPT** (haraka's session): a relaying session's recipient found on the session tenant's list gets
  `550 5.7.1 <addr> is on the suppression list (<reason>)`; with `action = drop` it is accepted and discarded. A list
  that cannot be read answers 451 4.3.0. Inbound mail is not checked.
- **Injection** checks the list before it queues each recipient (`check`, `action`).
- **Hard bounces**: the service subscribes to `haraka:delivery:bounced` (`@haraka/outbound`). A 5xx reply whose
  bounce category (`@haraka/outbound` README, Bounce classification) is one of `[bounce] categories` counts against
  the recipient; `threshold` of them within `window` add a `bounce` entry. The default, `invalid_recipient`, is a
  mailbox or domain that does not exist or is disabled (RFC 3463 X.1.x and 5.2.1, and the providers' wording for
  them); a refusal for the message, the sender or its IP says nothing certain about the address.
- `fbl` plugin (feedback loops, in `config/plugins`): takes mail to `[fbl] addresses` in the session (its
  `queue` hook, which takes the message for every recipient), reads the ARF report (also when forwarded inside another message), and adds a `complaint` entry for
  each complaining recipient when the feedback type is in `[fbl] types`. The recipient is `Original-Rcpt-To` or
  `Removal-Recipient`, else the reported message's `To` when it names one address; reporters that redact it add
  nothing. Every report is published on `haraka:fbl:report` with the reported message's `Message-ID` and the
  transaction id from this server's `Received` field; `@haraka/bulk-events` exports it as an `fbl` event. A message
  that is no report is accepted, logged and dropped. The report is read up to 1 MiB.
- **One-click unsubscribe** (RFC 8058): `unsubscribeUrl(tenant, address)` gives
  `<[unsubscribe] url>/unsubscribe/<token>` for `List-Unsubscribe` (with `List-Unsubscribe-Post:
  List-Unsubscribe=One-Click`). The token carries the tenant and address with a 128-bit HMAC under a secret kept in
  the database, so only this server mints them and every worker accepts them. A POST adds an `unsubscribe` entry; a
  GET only shows a button, because link scanners fetch URLs in mail.

## Admin API

Operator credentials (`/api/v1`); `tenant` selects the list (empty: the install's own).

| Request | What |
| --- | --- |
| `GET /api/v1/suppression?tenant=&reason=&search=&after=&limit=` | `{ entries, next }`, in target order, up to 1000 a page; `next` is the `after` of the next page |
| `POST /api/v1/suppression?tenant=` | JSON `{ target, reason?, source?, expires? }` (reason `manual`, source `admin` by default; expires ISO 8601 or epoch ms); 201 with the entry |
| `DELETE /api/v1/suppression/<target>?tenant=` | 204, or 404 without the entry |
| `POST /api/v1/suppression/import?tenant=` | CSV `target[,reason[,source[,expires]]]`, an optional header row, at most 50,000 rows; `{ added, invalid: [{ line, error }] }` |
| `GET /api/v1/suppression/export?tenant=` | CSV `target,reason,source,created,expires` (fields a spreadsheet would run as formulas get a leading `'`) |
| `GET /api/v1/suppression/unsubscribe-url?tenant=&address=` | `{ url }` |

## Configuration

`suppression.ini`; the `fbl` plugin reads it too.

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `action` (`reject`; `drop`), `store` (`auto`: Postgres when queue.ini `store = postgres`, else SQLite; `sqlite`; `postgres`, with `@haraka/postgres` installed) |
| `[sqlite]` | `path` (`data/suppression.sqlite`, relative to the install root) |
| `[postgres]` | `url` (queue.ini `[postgres] url`), `schema` (`haraka_suppression`) |
| `[bounce]` | `threshold` (1; 0 turns bounce suppression off), `window` (`30d`), `categories` (`invalid_recipient`; e.g. `invalid_recipient,mailbox_full`), `expire` (`0`: never) |
| `[fbl]` | `addresses` (none), `types` (`abuse,fraud,virus`) |
| `[unsubscribe]` | `url` (`https://<me>`) |

```ini
; config/services: smtp, outbound, suppression    config/plugins: fbl
[fbl]
addresses = fbl@example.com
```

## Public API

- `suppressionService(ctx)`: the `suppression` service factory; `fblPlugin`.
- `parseArf(message, me?)` → `ArfReport | null`; `SuppressionStore`, `sqliteDb` (Postgres: `@haraka/postgres`'s `postgresSuppressionDb`), `parseTarget`.
- `unsubscribeToken`, `readUnsubscribeToken`; `suppressionAdminHandler`, `unsubscribeHandler`.
- `suppressionShape`, `suppressionSchema`, `hardBounce`, `bounceCategories`.

## Metrics

`haraka_suppression_added_total{reason}`, `haraka_suppression_hits_total{reason}`, `haraka_fbl_reports_total{type}`
(docs/METRICS.md).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config`, `@haraka/smtp` (hook types), `haraka` (service types); `@haraka/postgres` when installed (`store = postgres`).
- Used by: `haraka` (the `suppression` service, the `fbl` plugin, the RCPT check), `@haraka/bulk-events` (`fbl`
  events), the admin UI.

## Sources

RFC 5965 (ARF), RFC 6650 (feedback reports), RFC 6591 (`auth-failure`), RFC 8058 (one-click unsubscribe), RFC 3463
(enhanced status codes), RFC 4180 (CSV). The ARF fixtures in `test/fixtures/arf` are written from the RFCs.

## Tests

```sh
timeout 120 npm run test:file -- packages/services/suppression/test/*.test.ts packages/kernel/haraka/test/suppression.test.ts
```

## Limits and gaps

- A complaint goes to the list of the tenant that received the report (the FBL transaction's); a report is not traced
  back to the tenant that sent the reported message.
