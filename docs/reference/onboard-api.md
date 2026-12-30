# Onboard admin API

Mounted by `haraka-suite/onboard`'s service at `/api/v1/onboard` (an `auth: 'none'` HttpMount that checks every request
itself, like `haraka-suite/auth`'s `/api/v1/directory`). JSON in and out; errors are RFC 9457 problem details
(`{ type, title, status, detail? }`, `content-type: application/problem+json`), as in the [auth API](auth-api.md).

## Who may call

- A request verified by `haraka-suite/auth`'s `webAuthServiceRef.verifyRequest` (cookie + `X-CSRF-Token` on unsafe methods, or
  Bearer) whose principal has the `operator` role: every route; a `/domains/:domain/...` route (but `dns-host`) answers 404 for a domain
  that is not in the directory.
- A `tenant-admin`: the `GET` routes and the `publish` routes for domains of its own tenant (directory
  `domain(name).tenant`; the credentials used are that tenant's); others 404. `dns-status` lists only its tenant's
  domains.
- `Authorization: Bearer <http.ini [admin] token>` (else the install's `<root>/data/admin.token`): operator.
- Anything else: 401 (no credentials) or 403/404.

The service also mounts `GET /api/v1/todo` (last row) with the same credentials: operators and tenant admins; a plain
user gets 403.

## Types

```ts
type RecordType = 'MX' | 'TXT' | 'CNAME' | 'SRV' | 'TLSA' | 'A' | 'AAAA'
interface DnsRecord {
  id: string            // stable: 'mx', 'spf', 'dkim:<selector>', 'dmarc', 'mta-sts', 'mta-sts-host', 'tls-rpt',
                        // 'autoconfig', 'autodiscover', 'srv:submissions', 'srv:imaps', 'srv:jmap', 'tlsa:<host>', ...
  type: RecordType
  name: string          // FQDN without the trailing dot, e.g. '_dmarc.example.com'
  value: string         // presentation form: MX '10 mail.example.com', SRV '0 1 465 mail.example.com', TXT unquoted
  ttl: number
  purpose: string       // one line for humans
  required: boolean     // false = recommended / optional
}
type CheckStatus = 'ok' | 'missing' | 'wrong' | 'warn' | 'error' | 'unknown'  // a record the zone's name servers have right is ok whatever caches hold; unknown: every source's lookup failed; error: an HTTPS probe could not connect
interface SourceView { kind: 'authority' | 'resolver', name: string, local: boolean, sight: 'seen' | 'missing' | 'wrong' | 'unknown', found: string[], memory?: { by: string, at: string }, cachedFor?: number, failure?: { lookup: string, code: string, message: string } }
interface DoctorCheck {
  id: string            // the record id, or 'ptr:<ip>', 'mta-sts-policy', 'well-known:<kind>', 'spf-lookups',
                        // 'dmarc-dkim', 'apex-cname', 'port25'
  status: CheckStatus
  expected?: DnsRecord
  found: string[]       // values seen in DNS (presentation form)
  message: string       // what is wrong, why it matters and what to set; '' when ok
  fix?: string          // the exact value to set (record value, merged SPF record, PTR name)
  required: boolean     // a failing required check fails the report (required records and reverse DNS)
  sources?: SourceView[] // what the zone's name servers and each resolver saw, when they differ; memory: seen earlier, not now; cachedFor: seconds a resolver may still answer "no record"
  visible?: boolean     // record checks: the name servers have it right and an independent resolver showed it in the last 15 minutes
  propagation?: { minutes: number } // a right record some resolver still answers the old way for, about this long; never a warning
}
interface DoctorReport {
  domain: string; checkedAt: string
  ok: boolean           // no required check failed or could not be checked; resolver caches do not count
  checks: DoctorCheck[]
  negativeTtl?: number  // with a record not yet visible: seconds resolvers may cache "no record" (min of SOA TTL and MINIMUM)
  publishedAt?: string  // with a record not yet visible: when this server published the records
}
interface DkimKeyInfo {
  selector: string
  algorithm: 'rsa-sha256' | 'ed25519-sha256'
  bits?: number
  state: 'active' | 'pending' | 'retired'
  createdAt: string     // ISO
  record: DnsRecord     // the TXT record to publish at <selector>._domainkey.<domain>
}
interface DnsHost {
  zone: string | null   // the zone apex; null when no zone below the public suffix answers
  primary: string | null
  nameservers: string[]
  provider: { id: string; name: string; docs: string; publish: boolean } | null
}
type ChangeKind = 'create' | 'update' | 'unchanged' | 'conflict' | 'manual'
interface RecordSet { name: string; type: string; ttl: number; values: string[] }
interface PlannedChange {
  id: string; kind: ChangeKind; record: DnsRecord; found: string[]
  value: string         // what is written: the record's value or, for an SPF conflict, the merge
  replaces: string[]; removes: RecordSet[]; reason: string
}
type Credentials =
  | { provider: 'route53'; mode: 'keys'; accessKeyId: string; secretAccessKey: string; hostedZoneId?: string }
  | { provider: 'route53'; mode: 'role'; hostedZoneId?: string }
  | { provider: 'cloudflare'; token: string }
interface Certificate { names: string[]; notAfter: string; issuer: string; source: 'acme' | 'file' }
interface AcmeOrder { id: string; names: string[]; status: 'pending' | 'ready' | 'valid' | 'invalid'; error?: string; createdAt: string }
interface BlocklistRow {
  address: string; list: string           // the list's zone
  status: 'listed' | 'clean' | 'unknown'  // listed/clean hold until a later definite answer; unknown: never answered
  answers: string[]; meanings: (string | null)[]  // the listing's A records, and what each means
  unchecked: string | null                // why the latest check could not tell (timeout, SERVFAIL, 127.255.255.x refusal)
  checkedAt: string; listedSince: string | null; mutedUntil: string | null; delist: string | null
}
interface BlocklistStatus {
  enabled: boolean; dqs: boolean          // [dnsbl] enabled; a Spamhaus DQS key is set
  addresses: string[]                     // the single public sending addresses checked, at most 32
  skipped: { value: string; reason: 'range' | 'not an address' | 'not public' }[]
  more: number                            // configured addresses past the 32 checked
  lists: { zone: string; ipv4: boolean; ipv6: boolean; delist: string | null }[]
  results: BlocklistRow[]                 // per (address, list) checked so far
  checkedAt: string | null
}
```

## Routes

| Method | Path | Body | Answer |
|---|---|---|---|
| GET | `/api/v1/onboard/domains/:domain/records` | | `{ domain, records: DnsRecord[] }` |
| GET | `/api/v1/onboard/domains/:domain/doctor` | | `DoctorReport` (live DNS lookups, none kept from an earlier check; records a resolver does not show are asked again from the zone's name servers) |
| GET | `/api/v1/onboard/domains/:domain/report` | | `{ report: DoctorReport \| null }`: the latest scheduled or manual check |
| GET | `/api/v1/onboard/domains/:domain/certificates` | | `{ acme: boolean, names: { name, status: 'waiting' \| 'ordering' \| 'issued' \| 'failed', error?, problem?, retryAt? }[] }`: the `mta-sts.`, `autoconfig.` and `autodiscover.` certificates (`[acme] enabled`). A DNS check orders the missing ones once each name resolves through the zone's name servers and an independent resolver; until then it is `waiting`. `error` is the CA's text for the last failed order, `problem` its ACME error name (`dns`, `connection`, `rateLimited`, …), `retryAt` (ISO) when the server orders again by itself |
| GET | `/api/v1/onboard/dns-status` | | `{ domains: (DoctorReport & { tenant })[] }`, only the checks not `ok`; tenant admins get their tenant's domains |
| GET | `/api/v1/onboard/domains/:domain/dns-host` | | `DnsHost` for a domain or any host name below a zone, in the directory or not; 502 `dns-lookup-failed` |
| GET | `/api/v1/onboard/domains/:domain/publish` | | `{ host: DnsHost, credentials: summary \| null, policy: string \| null }` (Route 53 IAM policy) |
| PUT | `/api/v1/onboard/domains/:domain/publish/credentials` | `Credentials` | `{ credentials: summary }`; 400 `invalid-request`, `credentials-rejected`, `zone-not-reachable`; 403 `forbidden` (`mode: 'role'` from a non-operator); 409 `secret-key-required`, `publish-unsupported` |
| DELETE | `/api/v1/onboard/domains/:domain/publish/credentials` | | 204 |
| POST | `/api/v1/onboard/domains/:domain/publish/preview` | | `{ zone, provider, changes: PlannedChange[] }`; 409 `credentials-required` (none stored, or `mode: 'role'` on a tenant's domain); 502 `provider-error` |
| POST | `/api/v1/onboard/domains/:domain/publish` | `{ accept?: string[] }` (conflicts to replace, by record id) | `{ zone, provider, changes, applied: { upserts, deletes }, report: DoctorReport }` |
| GET | `/api/v1/onboard/domains/:domain/dkim` | | `{ keys: DkimKeyInfo[] }` |
| POST | `/api/v1/onboard/domains/:domain/dkim` | `{ algorithm?: 'rsa-sha256' \| 'ed25519-sha256', bits?: 2048 }` | 201 `DkimKeyInfo`: active when the domain has no active key, else pending |
| POST | `/api/v1/onboard/domains/:domain/dkim/:selector/activate` | `{ force?: boolean }` | `{ keys }`; 409 `dkim-not-published` unless the zone's name servers have the TXT record (or `force`) |
| DELETE | `/api/v1/onboard/domains/:domain/dkim/:selector` | | 204; 409 when the key is active |
| GET | `/api/v1/onboard/certificates` | | `{ certificates: Certificate[], orders: AcmeOrder[] }` |
| POST | `/api/v1/onboard/certificates` | `{ names: string[] }` | 202 `AcmeOrder` (ACME HTTP-01); 429 `acme-throttled` once a name's failed orders reach `[acme] max_failures_per_hour` within the hour |
| GET | `/api/v1/onboard/certificates/orders/:id` | | `AcmeOrder` |
| GET | `/api/v1/onboard/blocklists` | | `BlocklistStatus` (operators) |
| POST | `/api/v1/onboard/blocklists/check` | | `BlocklistStatus` after checking every address now (operators); 429 `rate-limited` with `Retry-After` within a minute of the last; 409 `dnsbl-disabled` |
| PUT | `/api/v1/onboard/blocklists/mutes` | `{ address, list, days: 1 \| 7 \| 30 }` | `BlocklistStatus` (operators): no to-do count and no mail for that pair until then; 404 for a pair not checked |
| DELETE | `/api/v1/onboard/blocklists/mutes/:address/:list` | | 204; 404 when not muted |
| GET | `/api/v1/todo` | | `{ lists, heldLists, dns, certificates, blocklists, password, total }`: what waits for an admin. `lists`: posts held for moderation (operators; the `lists` service); `heldLists`: the same by list, `{ list, address, held }` for each list that holds posts, ordered by address. `dns`: domains whose latest check fails a required record or the reverse DNS, of those the caller may see (a tenant admin: its tenant's). `certificates`: ACME orders that failed and that no later order replaced (operators). `blocklists`: (address, list) pairs of the server's sending addresses listed and not muted (operators). `password`: 1 while the caller still has the password quickstart generated for it. Advice and pending records do not count |

The UI creates and lists domains through `haraka-suite/auth`'s `/api/v1/directory/domains`, then calls the routes above.
