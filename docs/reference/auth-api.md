# Auth HTTP API

All responses are JSON with `cache-control: no-store`. Errors are RFC 9457 problem details:
`{ "type": "<token>", "status": <n>, "detail"?: "<text>" }` with `content-type: application/problem+json`. Clients
switch on `type`.

## Credentials on a request

| How | Use | Notes |
| --- | --- | --- |
| Cookie `__Host-haraka_session` | the webmail and the admin UI in a browser | set by `POST /auth/login`; unsafe methods also need `X-CSRF-Token: <csrfToken>` and a same-origin `Origin` |
| `Authorization: Bearer <token>` | API clients, JMAP clients | a token from `POST /auth/token`, or an OIDC JWT when `[oidc]` is set |
| `Authorization: Basic …` | JMAP/DAV clients | an app password, or the password of an account without TOTP; refused on plain HTTP when the listener says so |

`401 unauthenticated` carries `WWW-Authenticate: Bearer realm="haraka"` (and `Basic …` when allowed). `403 csrf`: the
CSRF token or Origin check failed. `403 reauth-required`: the change needs a sign-in from the last 5 minutes (a
session's sign-in or `POST /auth/reauth`; HTTP Basic always counts, a token from elsewhere never does): adding or
removing a passkey, `POST /auth/totp/setup`, `POST /auth/totp/disable` and `POST /api/v1/me/app-passwords`, and
through `/api/v1/directory/principals/:id` a change to the caller's own password, app passwords, passkeys or TOTP
(another principal's needs none). `429 too-many-attempts` (`Retry-After`): auto-ban. `503 temporarily-unavailable`
(`Retry-After`): the directory or KV store is down.

## `/auth`

| Method and path | Body | Answer |
| --- | --- | --- |
| `POST /auth/login` | `{ username, password, totp?, remember? }` (JSON or form; `remember: true`, or `on` in a form, keeps the session as long as `remember_idle`/`remember_absolute`, otherwise `idle`/`absolute` and a cookie that ends with the browser) | `200 { principal, account, username, tenant, domain, csrfToken, expiresAt }` + `Set-Cookie`. `401 totp-required`: resend with `totp`. `401 invalid-credentials`. `403 csrf` for a cross-origin login. App passwords are refused here |
| `POST /auth/token` | `{ username, password, totp?, remember? }` (`remember` as for login) | `200 { access_token, token_type: "Bearer", expires_in, principal, … }`; `expires_in` is the seconds until the token ends if it is not used again, the moment `expiresAt` of `GET /auth/session` reports. Each use moves that moment out, up to `absolute` (`remember_absolute` with `remember`) after sign-in; `idle`, `absolute`, `remember_idle` and `remember_absolute` in `auth.ini [web]` set the limits. App passwords scoped `http` (or unscoped) work without TOTP |
| `GET /auth/session` | — | `200 { principal, account, username, tenant, domain, csrfToken?, expiresAt? }`; `expiresAt` (ms) is when the session ends if it is not used again |
| `POST /auth/logout` | — | `204`; clears the cookie |
| `POST /auth/password` | `{ current, new }` | `200` + a fresh session (cookie or `access_token`); every other session of the principal is revoked. `400 weak-password` |
| `POST /auth/reauth` | `{ password, totp? }` (signed in) | `200` as `GET /auth/session`; the session counts as freshly signed in. `401 totp-required`, `401 invalid-credentials`; failures count toward auto-ban |
| `POST /auth/totp/setup` | — | `200 { secret, uri }` (`otpauth://` for a QR code); `409 totp-enrolled` |
| `POST /auth/totp/confirm` | `{ code }` | `204`; `401` wrong code; `409 totp-not-pending` |
| `POST /auth/totp/disable` | `{ code }` | `204`; `409 totp-not-enrolled` |
| `POST /auth/webauthn/register/options` | — (signed in) | `PublicKeyCredentialCreationOptions` as JSON (base64url challenge and ids): pass to `navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(o) })` |
| `POST /auth/webauthn/register` | `{ credential: credential.toJSON(), label? }` | `201 { id, kind: "webauthn", label, createdAt }`; `400 webauthn-invalid`; `409 webauthn-not-pending` |
| `POST /auth/webauthn/login/options` | `{ username? }` (same origin) | `PublicKeyCredentialRequestOptions` JSON; without a username the browser offers its discoverable passkeys |
| `POST /auth/webauthn/login` | `{ credential: credential.toJSON(), remember? }` (same origin) | as `/auth/login`: `200` + `Set-Cookie`; `401 invalid-credentials` |

## `/api/v1/me` (any signed-in user)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/me` | — | the caller's `Principal`, with `language` (`""` automatic, `en` or `fr-CA`: the choice kept in their mailbox account's webmail settings) and `effectiveLanguage` (what their pages and mail use) |
| `PUT /api/v1/me/language` | `{ language: "" \| "en" \| "fr-CA" }` | `200 { language, effectiveLanguage }`; `400 invalid-request`; `409 no-mailbox-account` for a sign-in without a mailbox account (the admin UI then keeps the choice on the device); `409 webmail-unavailable` without the JMAP service |
| `GET /api/v1/me/credentials` | — | `{ items: StoredCredential[] }` (no secrets) |
| `POST /api/v1/me/app-passwords` | `{ label?, scopes?: string[] }` | `201 { id, kind, label, scopes, createdAt, secret }`: the secret is shown once |
| `DELETE /api/v1/me/credentials/:id` | — | `204`; app passwords and passkeys |

Scopes are protocol names: `smtp`, `imap`, `pop3`, `sieve`, `http`, and the service `files`. Empty = all. `files` reaches only the file mounts (WebDAV `/dav/files`); `http` reaches JMAP, DAV and the file mounts.

## `/api/v1/directory` (operators; tenant admins within their tenant)

| Method and path | Scope | Body / query | Answer |
| --- | --- | --- | --- |
| `GET /tenants` | operator | — | `{ items: [{ id, name }] }` |
| `PUT /tenants/:id` | operator | `{ name? }` | `{ id, name }` |
| `DELETE /tenants/:id` | operator | — | `204`; `409 in-use` |
| `GET /domains` | tenant | — | `{ items: DomainInfo[] }` |
| `GET /domains/:name` | tenant | — | `DomainInfo` |
| `PUT /domains/:name` | tenant | operator: `{ kind: local\|relay\|alias, tenant?, aliasOf?, catchAll?, separators?, language?, dmarcReports? }`; tenant admin: `{ catchAll?, separators?, language?, dmarcReports? }` on its own domains | `DomainInfo`; a new local domain also gets its role addresses (below); `400` for `separators` other than some of `+-_=.`, each once, and for a `language` other than `en`, `fr-CA` or a tag that resolves to one (`fr`) |
| `GET /dmarc` | tenant | — | `{ enabled }`: the server's own switch (`dmarc_reports.ini`); `404` where the directory keeps no reports |
| `GET /domains/:name/dmarc/summary` | tenant | `?days=30` | the [DMARC report](#dmarc-reports) totals of the domain and its subdomains |
| `GET /domains/:name/dmarc/sources` | tenant | `?days=30&limit=100` | `{ items }`: per source IP |
| `GET /domains/:name/dmarc/reports` | tenant | `?limit=50&before=` | `{ items, next }`, newest first (pass `next` as `before`) |
| `GET /domains/:name/dmarc/reports/:id` | tenant | — | one report with its records and their DKIM and SPF results; `404` for another report |
| `GET /domains/:name/dmarc/alerts` | tenant | `?open=1` | `{ items }`: the domain's [DMARC alerts](#dmarc-reports), newest first; only the open ones with `open=1` |
| `POST /domains/:name/dmarc/alerts/:id/ack` | tenant | — | the alert, acknowledged; `404` for another alert |
| `GET /dmarc/alerts` | tenant | `?open=1` | `{ items }` of the domains the caller manages, each with its `domain` |
| `DELETE /domains/:name` | operator | — | `204`, the domain's role addresses and DMARC data with it; `409 in-use` while other addresses use it |
| `GET /principals` | tenant | `?tenant=&kind=&search=&limit=&after=` | `{ items: Principal[], next }` (pass `next` as `after`) |
| `POST /principals` | tenant | `{ name, kind?, emails?, displayName?, disabled?, quota?: { storage, messages, mailboxes }, members?, roles?, tenant?, password? }` | `201 Principal` |
| `GET /principals/:id` | tenant | — | `Principal` |
| `PATCH /principals/:id` | tenant | any field of the POST body except `password` | `Principal`; disabling revokes its sessions |
| `DELETE /principals/:id` | tenant | — | `204`; deletes its store data and shares too; `409 conflict` under a legal hold |
| `PUT /principals/:id/password` | tenant | `{ password }` | `204`; revokes its sessions, keeps its passkeys and mails it a notice |
| `GET /principals/:id/credentials` | tenant | — | `{ items: StoredCredential[] }` |
| `POST /principals/:id/app-passwords` | tenant | `{ label?, scopes? }` | `201` with `secret` |
| `DELETE /principals/:id/credentials/:credential` | tenant | — | `204` |
| `GET /aliases` | tenant | `?domain=` | `{ items: [{ address, targets, tenant }] }` |
| `PUT /aliases/:address` | tenant | `{ targets: string[], tenant? }` | the alias |
| `DELETE /aliases/:address` | tenant | — | `204` |
| `GET /resolve` | operator | `?address=` | `AddressResolution` |

A tenant admin sees other tenants' ids as `404`, cannot grant `operator`, cannot create or delete domains.
A domain, or the domain of an address, is one domain in every form: U-label or A-label, any case, NFC or NFD. The directory stores and returns the lower-case A-label (`xn--bcher-kva.example`), sign-in names and alias targets included; a name it refuses (a disallowed character, a label over 63 octets, an `xn--` label that does not decode) gets a `400` that says why. The same holds for `haraka auth domain add` and the `/api/v1/onboard/domains/:domain/...` routes.
Errors: `400 invalid-request`, `404 not-found`, `409 conflict` / `in-use`, `405 read-only-directory` (LDAP).

## DMARC reports

The data of the aggregate reports read at delivery ([DMARC reports](../guide/dmarc-reports.md)); the routes answer `404`
for a domain the caller does not manage, as for a missing one, and when the directory is not SQL. `days` and `limit`
are whole numbers from 1 (`days` to 3660, `limit` to 1000 for sources and 500 for reports); anything else is `400`.
A domain's data includes its subdomains': a report is kept under the policy domain it names. Times are ms since the
epoch.

- `summary`: `{ domain, days, since, reports, messages, aligned, failing, unknown, alignedPercent, dkimAligned,
  spfAligned, dispositions: { none, quarantine, reject, unknown }, byDay: [{ day, messages, aligned, failing }],
  reporters: [{ org, reports, messages }] }`. A message is `aligned` when DKIM or SPF aligned, `failing` when neither
  did and one failed, `unknown` otherwise. `alignedPercent` is `aligned / (aligned + failing)`, null without either.
  `day` is the UTC date a report's period ended.
- `sources`: `{ ip, messages, aligned, failing, dkimAligned, spfAligned, headerFrom[], reporters[], firstSeen, lastSeen }`,
  busiest first.
- `reports`: `{ id, domain, org, reportId, begin, end, p, receivedAt, authenticated, messages }`. One report adds
  `email, adkim, aspf, sp, pct, filedMessageId` and `records`: `{ seq, sourceIp, count, disposition, dkimAligned,
  spfAligned, reason, headerFrom, envelopeFrom, auth: [{ kind: dkim|spf, domain, selector, result }] }`.
- `alerts`: `{ id, kind, severity, openedAt, lastSeenAt, resolvedAt, ackedAt, detail }`; `detail` is an object of numbers and
  codes, never free text. `severity` is `warn`, or `info` for `policy-change`. Acknowledging keeps its first time.
  `kind` and `detail`:

  | `kind`              | `detail`                                                          |
  | ------------------- | ----------------------------------------------------------------- |
  | `failing-source`    | `{ ip, messages, days }`                                          |
  | `failing-share`     | `{ share, messages, failing, days }`; `share` is a percent        |
  | `policy-change`     | `{ domain, previous, new }`; each `{ p, sp, adkim, aspf, pct }`   |
  | `enforcement`       | `{ messages, quarantine, reject, days }`                          |
  | `unreadable-report` | `{ failures, reason, days }`; `reason` is the parser's failure code |
  | `reports-stopped`   | `{ days, reportDays, lastReportAt }`                              |

## Role addresses

A local domain created by any path (quickstart, the admin UI and `PUT /domains/:name`, `haraka auth domain add`,
auth.ini `[bootstrap]`) gets `postmaster@<domain>` (RFC 5321 §4.5.1) and `abuse@<domain>` (RFC 2142): ordinary
aliases of its first admin, a `tenant-admin` of its tenant, else the first `operator`. They are made once. An address
that already exists (an account's, an alias, a catch-all's domain) is never replaced, and one an admin deletes or
repoints under `/aliases` stays as it is. `DELETE /domains/:name` takes the domain's two with it.
`haraka roles ensure [-c <dir>]` adds the missing ones to every local domain and prints them.

## `/api/v1/bans` (operators)

| Method and path | Body | Answer |
| --- | --- | --- |
| `GET /api/v1/bans` | — | `{ items: [{ target, until, reason }] }` |
| `PUT /api/v1/bans/:target` | `{ seconds, reason? }` | `204`; `:target` is an IP or a CIDR (URL-encode the `/`); `400` for another target, an allowlisted address or a bad `seconds` |
| `DELETE /api/v1/bans/:target` | — | `204`, `404` when not banned |
| `DELETE /api/v1/bans/accounts/:username` | — | `204` (every source's lock lifted), `404` when not locked |

## Types

`Principal`: `{ id, kind: individual|group|list|shared|resource, name, tenant, account, emails, displayName?, disabled,
quota?, members?, memberOf, roles? }`. `DomainInfo`: `{ name, tenant, kind, aliasOf?, catchAll?, separators?, language?, dmarcReports? }`;
`separators` (local domains): the subaddress separators, `""` for none, absent for auth.ini `[main] separators`.
`language` (local domains): `en` or `fr-CA`, the language of mail and pages for people of the domain who chose none; `null`
or `""` in a `PUT`, and absent in a response: the server default (`i18n.ini`).
`dmarcReports` (local domains): `true` reads the aggregate DMARC reports sent to the domain's `rua` addresses (`dmarc_reports.ini` `enabled`); absent: no.
`StoredCredential`: `{ id, kind: password-hash|scram-sha-256|cram-md5|app-password|totp|webauthn, label?, scopes?, createdAt,
lastUsedAt? }`. Definitions: `packages/kernel/suite/src/auth/directory.ts`.
