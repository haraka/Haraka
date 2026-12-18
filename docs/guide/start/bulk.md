# Bulk sending

Send campaigns and transactional mail at volume: an HTTP API with templates, egress IP pools with warm-up, traffic
shaping per mailbox provider, suppression lists, feedback loops and delivery events.

Start from a relay install ([Relay mail from your app](relay.md)): a sending subdomain, its DNS and a certificate.
Bulk sending adds services to it, all off until configured.

## The inject API

Add to `config/services`, after `outbound`:

```
suppression
bulk-events
bulk-inject
```

Make a token. The config holds only its SHA-256:

```sh
SECRET=$(openssl rand -base64 32)
printf %s "$SECRET" | sha256sum
```

`config/bulk-inject.ini`:

```ini
[token:newsletter]
secret_sha256 = <the hash>
pools = bulk
```

The token sends as the install's domains. `tenant` ties it to a tenant's domains and `domains` adds others; tokens are
read on every request, so adding or revoking one needs no restart. Restart once for the new services.

```sh
curl -H "Authorization: Bearer $SECRET" -H 'Content-Type: application/json' \
  https://mail.notify.example.com/api/v1/inject --data @campaign.json
```

`campaign.json`:

```json
{
  "envelope_from": "bounces@notify.example.com",
  "content": {
    "from": { "email": "news@notify.example.com", "name": "Example News" },
    "subject": "Hello {{first}}",
    "text": "Dear {{first}}, your code is {{code}}.",
    "html": "<p>Dear {{first}}</p>"
  },
  "recipients": [
    { "email": "ann@gmail.com", "substitutions": { "first": "Ann", "code": "A1" } },
    { "email": "bob@yahoo.com", "substitutions": { "first": "Bob", "code": "B2" } }
  ],
  "campaign": "dec-promo",
  "idempotency_key": "dec-promo-1",
  "unsubscribe": { "builtin": true }
}
```

The answer lists each recipient as `queued` (with its queue id), `suppressed`, `invalid` or `failed`. Each copy is
rendered, DKIM-signed with the From domain's key and queued. Sending the same `idempotency_key` again within 24 hours
returns the first answer and queues nothing. `unsubscribe` adds a signed one-click `List-Unsubscribe` (RFC 8058).

Templates use the Handlebars subset Amazon SES and KumoMTA use, so their templates work unchanged. Fields, limits,
status codes and template syntax: [bulk-inject README](../../../packages/kernel/haraka/README.md).

## Pools and warm-up

Traffic shaping is off by default. Turn it on in `config/outbound.ini`:

```ini
[shaping]
enabled = true
```

and describe the sending addresses in `config/shaping.yaml`:

```yaml
version: 1
sources:
  ip1: { address: 203.0.113.10, ehlo: mail.notify.example.com }
  ip2:
    address: 203.0.113.11
    ehlo: mta2.notify.example.com
    warmup: { start: 2027-01-04, schedule: [{ day: 1, per_hour: 50, per_day: 500 }, { day: 8, per_day: 5000 }] }
pools:
  default: [ip1]
  bulk: [{ source: ip1, weight: 1 }, { source: ip2, weight: 3 }]
pool_selection:
  campaigns: { dec-promo: bulk }
```

- A source is a local address and the EHLO name its PTR names. List every address in `onboard.ini [main] ipv4` (or
  `ipv6`), so the SPF record and the DNS check include it, and have its PTR set.
- A pool spreads mail over its sources by weight. An injection's `pool` (one of its token's `pools`), else
  `pool_selection` by campaign, tenant or domain, picks it.
- `warmup` caps a new address per UTC hour and day, rising by schedule step. After the last step's day the source has
  no caps.

The file reloads live. **Egress IPs** in the admin UI shows each source's warm-up day, its caps and what is left today.

## Shaping

Delivery is limited per egress address and **MX site**: all domains whose mail goes to the same provider share one
limit, so a campaign to a hundred Workspace domains counts as one site. The shipped rules know Gmail, Microsoft,
Yahoo/AOL, iCloud, Fastmail, Proofpoint and Mimecast, and back off on their throttling replies: three `reputation`
refusals within an hour take a source out of rotation for an hour. Add your own limits to `shaping.yaml`:

```yaml
sites:
  google:
    max_message_rate: 100/s
    automation:
      - { match: '^421 4\.7\.28 ', threshold: 3, window: 10m, action: throttle, max_connections: 2, duration: 30m }
```

Every failed recipient gets a bounce category (`rate_limit`, `reputation`, `invalid_recipient`, …).
`haraka-suite shaping classify '<reply>'` shows the category of a reply line, and `config/bounce_rules.yaml` adds
your own rules. **Shaping** in the admin UI lists the live throttles and suspensions, and adds or ends one. Every key,
limits across workers and the cluster backend: [Traffic shaping](../../../packages/kernel/haraka/README.md#traffic-shaping).

## Suppression and feedback loops

With the `suppression` service, an address is suppressed by a hard bounce (category `invalid_recipient`), a one-click
unsubscribe, a feedback-loop complaint, or an operator. The inject API reports it `suppressed`; SMTP submission gets
`550 5.7.1 <addr> is on the suppression list (<reason>)`.

For feedback loops, add `fbl` to `config/plugins`, register the address with each provider's program, and name it in
`config/suppression.ini`:

```ini
[fbl]
addresses = fbl@notify.example.com
; optional: the providers' report domains, for mail sent without the built-in unsubscribe URL
reporters = fbl.provider.example
```

An ARF report to that address suppresses the complaining recipient when the reported message carries this server's
one-click unsubscribe URL (inject with `"unsubscribe": { "builtin": true }`), or when it comes DKIM-signed from a
domain in `reporters`. Other reports are logged and dropped. **Suppression** in the admin UI lists, adds, removes,
imports and exports entries; the same through `/api/v1/suppression`:

```sh
curl -H "Authorization: Bearer $(sudo -u haraka cat /srv/haraka/data/admin.token)" https://mail.notify.example.com/api/v1/suppression
```

Settings and the API: [suppression README](../../../packages/kernel/haraka/README.md).

## Events

`bulk-events` sends one JSON event per recipient and outcome: `queued`, `delivered`, `deferred`, `bounced`,
`expired`, `dsn` and `fbl`, with the campaign, pool, source, MX and reply. In `config/bulk-events.ini`, a webhook:

```ini
[webhook]
url = https://app.example.com/hooks/mail
secret = a-long-random-string
```

Events arrive in batches as NDJSON, signed in `X-Haraka-Signature` (HMAC-SHA256 of `<t>.<body>`). Delivery is at least
once: drop repeats by `id`. A down webhook builds a backlog on disk and never slows delivery. S3 and a local file are
the other sinks. Fields and sinks: [bulk-events README](../../../packages/kernel/haraka/README.md).

## The admin pages

Sign in to `/admin/` as an operator:

- **Bulk queue**: queued mail by MX site, domain, tenant, campaign or pool, with why it waits. Suspend, resume, retry,
  move to another pool or bounce a whole group.
- **Egress IPs**: sources, warm-up and quarantine.
- **Shaping**: live overrides.
- **Suppression**: the lists.

## Sizing

- `smtp.ini [main] nodes` runs several worker processes. On the SQLite queue, 2 to 4 workers deliver as fast as one
  per CPU, with less CPU per message ("Sizing `nodes`" in the
  [haraka README](../../../packages/kernel/haraka/README.md#what-it-does)).
- `queue.ini [main] store = sqlite` keeps a large queue in one file. The FS and SQLite queues are for one host;
  several hosts use `store = postgres` with `[postgres] shared = true`, the bodies on S3
  ([haraka README](../../../packages/kernel/haraka/README.md#configuration)).

Measured against KumoMTA: [bulk benchmarks](../../BENCHMARKS-BULK.md).
