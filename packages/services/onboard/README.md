# @haraka/onboard

Everything needed to put a mail domain on the internet: the DNS records to publish, a DNS doctor that checks them,
DKIM key management and ACME certificates, behind `/api/v1/onboard`. The `onboard` service (`config/services` line
`@haraka/onboard`, after `@haraka/auth`) runs in the server process; the admin UI's onboarding wizard is its client.
The `dkim` service (`config/services` line `@haraka/onboard/dkim`, before `deliver` and `outbound`) holds each
domain's DKIM keys: `dkim_sign` (relayed mail), outbound's DSNs and TLS reports and deliver's ARC sealer sign with
them, and onboard manages them. Without it each of those reads the key directory (dkim_sign.ini `keys_dir`) on its
own.

## What it does

- Records for a domain: MX, A/AAAA, SPF, DKIM, DMARC, MTA-STS TXT and host, TLS-RPT, RFC 6186/8314 SRV, JMAP SRV,
  RFC 6764 CalDAV/CardDAV SRV and `TXT path=` (`_caldavs`/`_carddavs`, with `_caldav`/`_carddav` set to `.` over
  TLS), autoconfig/autodiscover names, and DANE TLSA (`3 1 1`) when enabled; also as a zone file.
- Doctor: resolves every record through the server's DNS service, checks PTR and forward-confirmed reverse DNS and
  fetches the HTTPS MTA-STS policy (one over 64 KiB is reported as too large); checks that `/.well-known/caldav` and
  `/.well-known/carddav` on the DAV host redirect to the DAV URL (not followed, verified HTTPS); reports in plain
  words what is wrong, why it matters and the exact value to set (`fix`: the record value, a merged SPF record, the
  PTR name). It also catches several SPF records, SPF over 10 DNS lookups (RFC 7208 §4.6.4, include/redirect walk
  bounded at 20 records), DMARC `p=quarantine`/`reject` while the active DKIM key does not verify (`dmarc-dkim`), a
  CNAME at the domain (`apex-cname`), an MX pointing elsewhere, a missing or wrong PTR (with the AWS Elastic IP
  command when the PTR is an `amazonaws.com` name) and, in the service, outbound port 25 blocked (`port25`, a
  warning: a TCP connect to `[doctor] port25_probe`, cached 10 minutes).
- Authoritative check: a record the server's resolver does not show is asked again from the zone's own name servers
  (found through the NS records, public addresses only, UDP with TCP fallback, nothing cached). A record they have is
  `pending`, not `missing`: resolvers keep the "no record" answer they cached before the publish for up to the zone's
  negative TTL (the lower of the SOA's TTL and its MINIMUM, RFC 2308 §5; 15 minutes on Route 53), which the report
  carries as `negativeTtl`. A pending required record keeps the report from `ok` but is not failing.
- DNS host: finds the zone apex (the nearest name with an SOA, below the public suffix) and names its host from the
  SOA primary and the NS set (Route 53, Cloudflare, DigitalOcean, Google Cloud DNS, Azure, GoDaddy, Namecheap, Gandi,
  OVHcloud, Hetzner, Porkbun, Linode, Vultr, DNSimple, Fastmail, IONOS, Hurricane Electric), with its help page.
- Publishing (Route 53 through the AWS SDK, Cloudflare through its v4 API): credentials per DNS host and per tenant
  (a domain uses its tenant's; domains without a tenant the operator's), checked against the host before they are
  stored, sealed with AES-256-GCM under `auth.ini [main] secret_key` in `<publish dir>/credentials.json` (0600) and
  shown back only as a summary (`AKIA…1234`). A preview plans each record against the zone: `create`, `update`
  (only values this server published, kept in `published.json`), `unchanged`, `conflict` (someone else's value: an
  existing SPF, which is merged; an MX pointing elsewhere; a CNAME at the name; a Cloudflare-proxied name) and
  `manual` (outside the zone). Publishing applies creates and updates and only the accepted conflicts, keeps other
  values at a name (other TXT records), never deletes anything else, then runs the doctor. Route 53 credentials need
  the IAM policy `route53Policy()` prints: `GetHostedZone`, `ListResourceRecordSets`, `ChangeResourceRecordSets` on
  the hosted zone, plus `ListHostedZonesByName` on `*` when no hosted zone id is given.
- Monitor: runs the doctor for every hosted domain every `[monitor] interval` (1 h, ± 10 % jitter, first checks
  spread over the jitter window after start; one TTL after a publish, the negative TTL while records are pending) and keeps each domain's latest report, also
  across restarts (`<publish dir>/reports.json`); a manual check or a publish replaces it. The gauge
  `haraka_dns_checks{status}` counts the checks of the latest reports. A domain list the directory cannot answer
  keeps the old reports.
- DKIM keys in `@haraka/outbound`'s signer layout (`<keys_dir>/<domain>/<selector>.pem`), RSA or Ed25519, with
  pending → active → retired rotation per algorithm (an RSA and an Ed25519 key sign side by side); activation checks
  that the zone's name servers have the TXT record (or is forced; never through the resolver, which would cache the
  key's absence) and retires the active key of the same algorithm. A retired key's
  record stays in the records (required) and the key cannot be deleted for `[dkim] retire_after`, while mail signed
  with it may still be verified.
- ACME (RFC 8555) HTTP-01 client and manager: account key, CSR, order, challenge responder on the shared listener (or
  a standalone port-80 listener), issuance, renewal before expiry; issued certificates are served to the TLS
  listeners through a cert store with live swap. `selfSignedCertificate` for first starts. At start the service
  orders certificates for the server's own name and the client host names (`mta-sts.`, `autoconfig.`,
  `autodiscover.`) of every domain it hosts (the directory's local domains, else smtp.ini `host_list`), leaving out
  the names a stored certificate or an order in flight already covers. After each DNS check (scheduled, manual or
  after a publish) it orders the client host names of the checked domain that have no certificate once their records
  are on the zone's name servers; a name whose order failed is ordered again 15 minutes after that order at the
  earliest (Let's Encrypt allows 5 failed validations per host name and hour). An order holds at most 100 names (Let's
  Encrypt's limit per certificate), a domain's names together; the cert store answers each name (SNI) with the
  certificate that holds it.
- `/api/v1/onboard` behind `@haraka/auth` web sessions (CSRF, roles, tenant scoping) or the install's admin token
  (`Authorization: Bearer <http.ini [admin] token or admin.token>`, an operator, as on `/api/v1`):
  `domains/:domain/records`, `domains/:domain/doctor`, `domains/:domain/dns-host`, `domains/:domain/publish` (host,
  credentials summary, IAM policy), `publish/credentials` (PUT, DELETE), `publish/preview` and `publish` (POST
  `{ accept: [record ids] }`; tenant admins for their own domains), `domains/:domain/report` (the latest report), `domains/:domain/certificates` (the client host names' certificates:
  `waiting`, `ordering`, `issued`, `failed`),
  `dns-status` (the latest report of every domain with the failing and warning checks and the domain's tenant;
  tenant admins see their tenant's domains only), `domains/:domain/dkim` (list, generate, activate, delete),
  `certificates` (list, order), `certificates/orders/:id`.
- The ACME certificate store lists its certificates (`certStore.list()`), so the metrics report days to expiry per
  certificate (docs/METRICS.md).

## Public API

- Service: `service` (`onboardService()`), `onboardService({ dns?, fetchPolicy?, fetchRedirect?, acme?, now?, wait? })`.
  Uses `dnsServiceRef`, `webAuthServiceRef` (required for the API), `directoryServiceRef`, `adminTokenRef`,
  `dkimKeysRef`, `metricsServiceRef`, `dnsProvidersRef` and `dnsAuthorityRef`. HTTP mounts: `/api/v1/onboard`, and the ACME HTTP-01
  responder when ACME is on. Provides a cert store for the server's TLS listeners when ACME is on. Health: `onboard`.
- `@haraka/onboard/dkim`: `service` (`dkimKeysService({ now? })`). Provides `dkimKeyStoreRef` and `dkimKeysRef`, one
  `DkimKeyDirectory` (`openDkimKeys(ctx)`: `[dkim] dir`, else `dkim_sign.ini keys_dir`); the onboard service manages
  that directory when the service is composed. A key activated through it signs the next message.
- `domainRecords`, `mxHosts`, `runDoctor`, `port25Probe`, `findAuthority`, `authoritativeOnly` (the resolver for checks before a publish), `dnsAuthorityRef` (an `AuthorityFinder`;
  default `findAuthority` over the server's DNS service), `DnsMonitor`, `detectDnsHost`, `dnsHostOf`, `planChanges`,
  `applyPlan`, `mergeSpf`, `createPublisher`, `PublishStore`, `route53Provider`, `cloudflareProvider`,
  `route53Policy`, `parseCredentials`, `orderPublishedHosts`, `hostCertificates`, `RETRY_FAILED_MS`, `dnsProvidersRef` (a `ProviderFactory`; default `defaultProviders`, the real
  APIs), `DkimKeyDirectory` (also a `DkimKeyStore` of the active keys, RSA first), `onboardMount`,
  `listenForChallenges`, `configDirOf`, `serviceHosts(domain)` (the client host names ACME orders),
  `uncovered(acme, names)`.
- ACME: `createAcmeManager`, `AcmeClient`, `AcmeError`, `AcmeProblemError`, `selfSignedCertificate`,
  `buildCertificate`, the CSR, JWS and DER helpers.
- `onboardConfigShape`, `OnboardConfig`.

## Configuration

`onboard.ini` (client host names and MTA-STS come from `autoconfig.ini`; the DKIM key directory defaults to
`dkim_sign.ini [main] keys_dir`):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `mx` (empty = `config/me`), `ipv4`, `ipv6`, `ttl` (3600), `report_address` (empty = `postmaster@<domain>`) |
| `[spf]` | `all` (`-all`; `~all`), `include` |
| `[dmarc]` | `policy` (`quarantine`; `none`, `reject`), `adkim` (`r`), `aspf` (`r`) |
| `[dkim]` | `algorithm` (`rsa-sha256`; `ed25519-sha256`), `bits` (2048), `dir`, `retire_after` (`7d`; read at start) |
| `[dane]` | `enabled` (false; needs DNSSEC on the zone) |
| `[doctor]` | `timeout` (5s), `port25_probe` (`gmail-smtp-in.l.google.com:25`; empty = no probe) |
| `[monitor]` | `enabled` (true), `interval` (1h, at least 5m) |
| `[publish]` | `dir` (empty = `<config>/dns`: sealed credentials and the ledger of published records) |
| `[acme]` | `enabled` (false), `directory_url` (Let's Encrypt production), `email`, `dir` (empty = `<config>/acme`), `listen` (empty = no standalone responder; unused when haraka's `http.ini [redirect]` listener is on, which serves the challenges), `renew_before_days` (30) |

## Standards

RFC 1035, 3596, 5321 (MX), 7208 (SPF), 6376 and 8463 (DKIM), 9989 (DMARC), 8461 (MTA-STS), 8460 (TLS-RPT), 6186 and
8314 (SRV), 6764 (CalDAV/CardDAV SRV, TXT, well-known), 7671 and 7672 (DANE), 8555 (ACME), 7638 (JWK thumbprint), 8620 §2.2 (JMAP SRV).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/auth` (also `seal`/`sealKey`), `@haraka/autoconfig`,
  `@haraka/outbound`, `haraka` (service types, `readSmtpConfig`, `adminTokenRef`), `@haraka/tld`,
  `@aws-sdk/client-route-53` (Apache-2.0); `mailauth` (tests).
- Used by: `bundle` (quickstart writes its DKIM key and records); `admin-ui` talks to its API.

## Tests

```sh
node --test 'packages/services/onboard/test/**/*.test.ts'
node conformance/admin/acme/pebble.ts   # real issuance from Pebble in a container (Docker)
```

The ACME tests run against a fake ACME server with real JWS checks (`conformance/admin/acme/`); the Route 53 and
Cloudflare clients against local fakes of their APIs (`conformance/admin/dns/`), never the real services.

## Limits and gaps

- Publishing APIs for Route 53 and Cloudflare only; other hosts get the records to copy and a zone file. Route 53
  alias records and routing-policy sets are shown but not changed.
- ACME: HTTP-01 only (no DNS-01 or wildcards), no EAB, revocation, key rollover or ARI; failed orders are not kept;
  the cert store matches exact names only.

Details: [docs/reference/onboard-api.md](../../../docs/reference/onboard-api.md).
