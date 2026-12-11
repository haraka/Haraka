# @haraka/bulk-inject

Bulk HTTP injection for Haraka v4 (`haraka-suite`): `POST /api/v1/inject` renders one template for many recipients and
queues each recipient's copy for outbound delivery. The copies go through the normal queue: DKIM-signed with the From
domain's key (the keys `dkim_sign` uses), tenant set from the token, outbound shaping and pools as for any mail.

Enable it with `bulk-inject` in `config/services` and at least one token in `bulk-inject.ini`. Without it, nothing
changes.

## Configuration: `bulk-inject.ini`

```ini
[main]
max_recipients = 1000        ; recipients per request
max_body = 10MiB             ; request body (413 past it)
max_message_size = 10MiB     ; one recipient's rendered message
rate = 10000                 ; recipients per minute per token
idempotency_window = 24h
; pool_header = X-Haraka-Pool  ; shaping.yaml pool_selection.header, refused in messages like X-Haraka-Pool
template_iterations = 10000  ; #each turns per render
template_depth = 32          ; block nesting

[store]                      ; idempotency keys and rate counters (unused when the server has a shared KV service)
backend = sqlite             ; or postgres, with @haraka/postgres installed
path = data/bulk-inject.sqlite
; url = postgres://…
; schema = haraka_bulk_inject

[token:acme-newsletter]
secret_sha256 = 5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8
tenant = acme
domains = acme.example, news.acme.example
pools = bulk
; rate = 600
```

- A token is `Authorization: Bearer <secret>`; the file holds only the SHA-256 of the secret
  (`printf %s "$SECRET" | sha256sum`). Use a long random secret (`openssl rand -base64 32`).
- Tokens are read per request: an edit (a revoked token) applies to the next request. A broken token section fails the
  boot; after a reload it is logged and the previous tokens stay.
- A token sends as its tenant's domains. The nearest of the sender domain and its parents that the directory knows
  decides: it must belong to the token's `tenant`. A domain the directory does not know must be in `domains` (a
  subdomain of a listed domain counts). This applies to `envelope_from` and to every From address.
- `pools` lists the egress pools a request may name. The pool is the queue item's (`Destination.pool`), which outbound
  takes before its own pool selection. Outbound also picks a pool by shaping's `pool_selection.header` for
  authenticated senders, so a message that carries the pool header itself (`X-Haraka-Pool` or `pool_header`, in
  `content.headers` or a raw message) is refused: set `pool_header` whenever shaping names another header, so no
  message can pick a pool its token may not use.
- The rate is a fixed one-minute window per token, shared by every worker through the store. A refused request (429,
  `Retry-After`) still counts.

## `POST /api/v1/inject`

```json
{
  "envelope_from": "bounces@acme.example",
  "content": {
    "from": { "email": "news@acme.example", "name": "Acme News" },
    "reply_to": "help@acme.example",
    "subject": "Hello {{first}}",
    "text": "Dear {{first}}, your code is {{code}}.",
    "html": "<p>Dear {{first}}</p>",
    "headers": { "X-Campaign-Id": "{{campaign}}" },
    "attachments": [{ "filename": "a.pdf", "content_type": "application/pdf", "content": "<base64>" }]
  },
  "recipients": [
    { "email": "ann@example.com", "name": "Ann", "substitutions": { "first": "Ann", "code": "A1" } },
    "bob@example.com"
  ],
  "substitutions": { "campaign": "dec" },
  "campaign": "dec-promo",
  "pool": "bulk",
  "template_dialect": "handlebars",
  "idempotency_key": "order-1234",
  "unsubscribe": { "url": "https://acme.example/u?id={{code}}" }
}
```

| Field | |
| --- | --- |
| `envelope_from` | required; the bounce address (MAIL FROM) |
| `content` | structured (above: `text` or `html` or both) or `{ "raw": "<RFC 5322 message>" }` |
| `recipients` | required; an address, or `{ email, name?, substitutions? }` |
| `substitutions` | shared template data; a recipient's own win key by key |
| `campaign`, `pool` | 1–64 of `A-Z a-z 0-9 . _ -`; the queue item's campaign and egress pool |
| `template_dialect` | `handlebars` (default) or `static` |
| `idempotency_key` | or the `Idempotency-Key` header; 1–255 printable ASCII |
| `unsubscribe` | `{ "url": "https://…" }` (a template) or `{ "builtin": true }` (the suppression list's one-click URL) |

- Each recipient's copy is its own message: `To` is the recipient, `Subject`, text, HTML and custom headers are rendered
  with its data. Only the HTML part is HTML-escaped. A rendered header value with a line break or another control
  character makes that recipient `invalid`: a substitution can never add a header.
- `content.raw` is rendered as one template (not escaped), with line endings made CRLF. It needs exactly one From
  field; its addresses must be the token's domains. `Date` and `Message-ID` are added when missing.
- The headers the injector writes (`From`, `To`, `Subject`, `Date`, `Message-ID`, `MIME-Version`, `Content-*`,
  `DKIM-Signature`, `List-Unsubscribe*`, …) cannot be set in `content.headers`.
- With `unsubscribe`, each copy gets RFC 8058 `List-Unsubscribe: <url>` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, both covered by the DKIM signature. The URL must be `https`.
- Recipients on the tenant's suppression list (`suppressionListRef`, from the `suppression` service) are reported
  `suppressed` and not queued, whatever the list's SMTP `action`.

### Response

`200` with one entry per recipient, in request order:

```json
{
  "trace_id": "9f2c…",
  "campaign": "dec-promo",
  "queued": 1, "suppressed": 1, "invalid": 0, "failed": 0,
  "recipients": [
    { "email": "ann@example.com", "status": "queued", "queue_id": "…" },
    { "email": "bob@example.com", "status": "suppressed", "reason": "bounce" }
  ]
}
```

`invalid` (a bad or duplicate address, a render past a limit, a bad unsubscribe URL or raw message) comes with `error`.
`failed` means signing or queueing failed: retry that recipient (with a new idempotency key). The copies are queued
in batches of up to 1 MiB, each with one commit and one fsync (`QueueStore.enqueueMany`); a batch the queue refuses
fails all its recipients and queues none of them. `trace_id` is the queue items' trace id
(`haraka explain`, delivery events).

| Status | |
| --- | --- |
| 400 | not a valid request (`{ "error": … }`), or a template that does not parse |
| 401 | no valid token |
| 403 | a sender domain or pool the token may not use |
| 409 | a request with the same idempotency key is still running |
| 413 | body past `max_body` |
| 422 | the idempotency key was used with a different body |
| 429 | over the token's rate (`Retry-After`) |
| 503 | no queue |

### Idempotency

The first request with a key runs; a repeat within `idempotency_window` gets the stored response (header
`Idempotent-Replayed: true`) and queues nothing. Keys are per token. A request refused before anything was queued
(429, an error) gives its key up. If the process dies while a request runs, its key answers 409 until the window ends.

## Templates

`template_dialect: handlebars` takes the Handlebars subset Amazon SES and KumoMTA templates use, so SES templates work
unchanged. Our own interpreter walks the template; it never compiles it to JavaScript.

| Construct | Notes |
| --- | --- |
| `{{name}}`, `{{a.b.c}}`, `{{a.[b c]}}`, `{{../x}}`, `{{this}}`, `{{.}}` | HTML-escaped in the HTML part |
| `{{{raw}}}`, `{{&raw}}` | never escaped |
| `{{#if x}}`, `{{else if y}}`, `{{else}}`, `{{#unless x}}` | Handlebars truthiness: `0`, `''`, `[]` are false |
| `{{#each list}}` with `{{this}}`, `@index`, `@key`, `@first`, `@last`, `{{else}}` | arrays and objects |
| `{{#with x}}`, `{{#list}}`/`{{^list}}` sections, `@root` | |
| `{{! comment }}`, `{{!-- comment --}}`, `\{{literal}}`, `~` whitespace control | standalone lines as Handlebars |

Helpers, partials, literals and block parameters (`as |x|`) are refused. Lookups read own properties only, so
`{{constructor}}` and `{{__proto__}}` find nothing. A render stops past `max_message_size` characters of output or
`template_iterations` loop turns; a template nesting blocks deeper than `template_depth` is refused.
`template_dialect: static` sends the text as it is.

## Licence

MIT. The conformance tests hold cases of the Handlebars spec (MIT) with the output Handlebars renders.
