# @haraka/autoconfig

Mail, calendar and contacts client autoconfiguration on the shared HTTP listener: Mozilla autoconfig, Microsoft
Autodiscover, Apple `.mobileconfig` profiles and the MTA-STS policy file. The `autoconfig` service (`config/services` line
`@haraka/autoconfig`) runs in the server process; `@haraka/onboard` reads the same settings to build DNS records.

## What it does

- Mozilla autoconfig (`config-v1.1.xml`) at `/.well-known/autoconfig/mail/config-v1.1.xml` and
  `/mail/config-v1.1.xml`, by `emailaddress` or by the `autoconfig.` host name. With DAV on, `<addressBook
  type="carddav">` and `<calendar type="caldav">` (HTTP Basic, the DAV URL) follow `<emailProvider>`.
- Autodiscover: POX XML (`POST /autodiscover/autodiscover.xml`, Outlook schema, 64 KiB body limit) and the JSON
  redirect (`/autodiscover/autodiscover.json`); `/Autodiscover` and `/AutoDiscover` casings too.
- Apple configuration profiles at `/mobileconfig?email=…`: one profile with `com.apple.mail.managed`,
  `com.apple.caldav.account` and `com.apple.carddav.account` payloads. Each payload has a stable name-based UUID, so a
  new download replaces the old accounts. The DAV principal URL is the context path (`/dav/`); the device finds the
  principal with DAV:current-user-principal.
- The profile is signed (CMS, RFC 5652) with the server's TLS certificate and key for `[main] host`: ACME's when it
  has one, else tls.ini's, the certificate the device saw on the download. iOS and macOS show it "Verified" when that
  certificate chains to a root they trust (a Let's Encrypt certificate); the whole chain travels inside the signature.
  Without a certificate, or with a key that cannot sign (Ed25519, an encrypted key), the profile goes out unsigned and
  the server logs why, once.
- The MTA-STS policy at `/.well-known/mta-sts.txt` (on the `mta-sts.` host).
- Logins are the full email address; implicit TLS is announced first (submission 465 and IMAPS 993), STARTTLS 587
  beside it; JMAP's session URL is included.
- Answers only for the directory's local and alias domains (404 otherwise); with no directory, every domain.
- All routes are `auth: none`; the settings follow `autoconfig.ini` reloads.

## Public API

- Service: `service` (`autoconfigService()`), `autoconfigService({ domains?, certificate? })`. Uses
  `directoryServiceRef` when present and the server's certificate store (`ServiceContext.certStore`) to sign the
  Apple profile. HTTP mounts as above.
- `autoconfigMounts(settings, { domains?, certificate?, log? })`, `loadClientSettings(ctx)`, `clientSettings(cfg, me)`,
  `directoryDomains`, `domainOfHost`, `parseAddress`. `CertificateSource` answers the TLS credentials for a host.
- Formats: `mozillaConfig`, `autodiscoverXml`, `autodiscoverError`, `parsePoxRequest`, `OUTLOOK_SCHEMA`,
  `mobileconfig`, `signedProfile(profile, creds)`, `mtaStsPolicy`.
- `autoconfigConfigShape`, `AutoconfigConfig`, `ClientSettings`, `Endpoint`, `MtaStsSettings`, `DavSettings`,
  `davSettings(url)`.

## Configuration

`autoconfig.ini` (host names fall back to `[main] host`, then `config/me`):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `host` (empty), `name` (empty = the mail domain) |
| `[imap]` | `enabled` (true), `host`, `port` (993), `tls` (`implicit`; `starttls`) |
| `[pop3]` | `enabled` (false), `host`, `port` (995), `tls` (`implicit`) |
| `[submission]` | `enabled` (true), `host`, `port` (465), `tls` (`implicit`) |
| `[submission_starttls]` | `enabled` (true), `port` (587) |
| `[jmap]` | `enabled` (true), `url` (empty = `https://<host>/.well-known/jmap`) |
| `[dav]` | `enabled` (true), `url` (empty = `https://<host>/dav/`; the CalDAV/CardDAV context path, http(s) only) |
| `[mta_sts]` | `mode` (`testing`; `none`, `enforce`), `max_age` (604800 s, 86400–31557600), `mx` (empty = the host) |

## Standards

Mozilla autoconfig `config-v1.1.xml` (wiki.mozilla.org/Thunderbird:Autoconfiguration:ConfigFileFormat), Microsoft
[MS-OXDSCLI] (POX Autodiscover), Apple Configuration Profile Reference (github.com/apple/device-management, MIT:
`com.apple.mail.managed`, `com.apple.caldav.account`, `com.apple.carddav.account`), RFC 5652 (CMS signature; RFC 4055 §5
and RFC 5758 §3.2 for the signature algorithms), RFC 6764 (DAV context path), RFC 8461 (MTA-STS policy), RFC 8314 and
6409 (submission ports), RFC 8620 §2.2 (JMAP session URL).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/auth`, `haraka` (service types; the certificate store).
  Tests: `@haraka/onboard` (a certificate chain) and `openssl` (`cms -verify`).
- Used by: `onboard` (client settings for DNS records), `bundle` (quickstart).

## Tests

```sh
node --test 'packages/services/autoconfig/test/**/*.test.ts'
```

`service.test.ts` runs over the real server and HTTP.

## Limits and gaps

- "Verified" needs a certificate the device trusts: a self-signed tls.ini certificate signs the profile, but the device
  still shows it "Not Verified" until the certificate is trusted. Ed25519 keys do not sign (RSA and ECDSA P-256/P-384 do).
- No iOS or macOS device installed a signed profile here: `openssl cms -verify` and macOS `security cms -D` accept it.
  openssl needs `-purpose any` for an ACME or Tailscale certificate: its serverAuth-only EKU fails the S/MIME purpose.
- Autodiscover (Outlook) carries no calendar or contacts settings; Outlook does not speak CalDAV/CardDAV.
- Thunderbird finds calendars and address books by RFC 6764 as well; whether a given release reads `<addressBook>` /
  `<calendar>` from the file is not verified.
