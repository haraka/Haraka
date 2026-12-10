# @haraka/admin-ui

The operator, tenant-admin and self-service web UI, served at `/admin` on the shared HTTP listener in the server
process. A Preact single-page app over the admin APIs: `@haraka/auth`'s directory, `/me`, bans and web sessions,
`@haraka/onboard` (DNS records, DNS check, DKIM, certificates), `@haraka/retention`, `@haraka/suppression`, and the server core's queue, metrics and explain routes.

Enable it with a line in `config/services` (after `@haraka/auth` and `@haraka/onboard`):

```
@haraka/admin-ui
```

## What it does

- Service: serves the built app from memory with ETags, brotli/gzip, a strict CSP (no inline script or style),
  `X-Frame-Options: DENY`, nosniff, no-referrer, COOP/CORP; serves `/admin/config.json` from `admin.ini`; in a
  checkout builds `ui-dist/` at start when it is missing (into a sibling directory swapped in by rename); when that
  build fails (the server cannot write to the checkout) the health detail and the 503 say what to run as which user
  (`haraka quickstart` builds the apps beforehand for the user running it). The published package ships the app
  built (`npm run build` runs `build:ui`).
- Sign-in through `/auth` (cookie and in-memory CSRF token), TOTP step, passkey sign-in, sign-out, session expiry.
  The webmail signs in through the same `/auth` cookie, so either app opens the other already signed in.
- "Back to webmail" in the header when the webmail answers at `webmail_url` (its `config.json`).
- Role-based navigation: `operator` sees everything; `tenant-admin` its tenant's domains (DNS records, the check and
  publishing with the tenant's own DNS host credentials; read-only DKIM),
  accounts, groups and aliases; every user their own password, app passwords, two-step sign-in and passkeys.
- Dashboard: readiness checks, traffic from the Prometheus metrics, queue stats.
- Domains: list, create, delete; an onboarding wizard (domain → DKIM → records with copy buttons and a zone file →
  live DNS check → done); DKIM rotation; certificates and ACME orders.
- DNS publishing (wizard records step and domain page): "Your DNS is hosted at …" with the zone apex; for Route 53
  and Cloudflare, credentials (Route 53 access key or the server's AWS role, with the zone-scoped IAM policy;
  Cloudflare zone-scoped API token), then Preview changes (create / update / unchanged / conflict / by hand, with the
  reason and the value written), a Replace checkbox per conflict, Apply, then a window that waits for the written
  records: each publishing → published (on the zone's name servers) → visible (through the server's resolver), with
  an elapsed timer, the client host certificate when ACME is on, and checks with backoff (2, 4, 8, 16, then every
  30 s); after 5 minutes it names the records still waiting and the zone's negative TTL, with Keep waiting 5 more
  minutes or Close (the DNS check keeps them pending). Other hosts: the
  host's instructions link, copy buttons, and a zone file to copy or download.
- DNS warnings from onboard's scheduled checks (`/api/v1/onboard/dns-status`, scoped server-side to the user's
  tenant): a banner on every page while any domain has problems, red for missing or wrong required records and
  reverse DNS, amber for advice; each line names the domain (and its tenant, for operators) and links to the
  domain's DNS check with that check highlighted (`#/domains/<domain>/dns/<check>`), or to its publish card
  (`#/domains/<domain>/publish`). A badge on Domains in the navigation, a DNS column in the domain list and a DNS
  tile on the dashboard. The status is read again on every navigation, after a check or publish, and every 5 minutes.
- Directory: accounts (individual, shared, resource) with password, quota, addresses, tenant and roles at creation
  (operators may grant `operator`; tenant admins are offered `tenant-admin` only) and on the account page;
  enable/disable, password reset (optionally revoking every app password), app passwords, sign out everywhere; groups and lists (LDAP groups read-only); aliases; tenants.
- Mailing lists (operators, with the `lists` service): on a list's page, make it a mailing list; its settings (who
  may post, Reply-To, Subject prefix, size limit, owners, moderators, open or closed subscription, archive posts (in the list's own mailbox), web archive off, members only or public; a public list's page links its homepage),
  subscribers with their status and bounce count, and held posts to approve or reject (`/api/v1/lists`). Without the
  service (no `lists` check in `/api/v1/readyz`), the page says it is missing.
- Sharing: on an account's page, who may use it (a shared mailbox's team, a person's delegates):
  people, groups or everyone in the tenant, a plain-word level per kind (mail, calendars, contacts) and a send right
  (as / on behalf); the read/unread mode (per person or shared). Shared mailboxes have no password.
- Queue: filters, paging, retry, detail, delete, and `explain` (decisions and changes).
- Bulk queue (operators): queued mail grouped by MX site, domain, tenant, campaign or egress pool, with counts by
  state, the oldest item, the next attempt and why its deferred recipients failed (the bounce categories), filtered
  by tenant, campaign, pool and domain, a page at a time. Each group suspends (an hour, a day, or until resumed),
  resumes, retries now, moves to another pool, or bounces with a reason; retry, move and bounce can be narrowed to one
  failure category. Each says how many items it changes and asks to confirm (`/api/v1/queue/summary`, `suspend`,
  `resume`, `retry`, `rebind`, `bounce`).
- Egress IPs (operators, with `outbound.ini [shaping] enabled`): each source's address, EHLO name, state, warm-up day
  and caps, what is left of today's cap, and its quarantine with reason and end; the pools with their weights;
  busy sites. Quarantine a source (reason, 15 minutes to 30 days, asks to confirm) and restore it.
- Shaping (operators, the same setting): the live overrides with what they apply to, their limits, origin (the
  automation rule, or Operator), reason and end; clear one (asks to confirm); add a throttle, path or site suspension,
  or source quarantine for a time (`/api/v1/outbound/shaping`).
- Bans: list, ban an address or CIDR for a duration, unban, unlock an account.
- Retention (operators, when `retention.ini` enables `@haraka/retention`): the last run with a per-mailbox table, dry
  run and run now; policies (everyone, a tenant or an account; a special-use mailbox, all, or one by name; days;
  archive first); legal holds with reason, who placed and released them; mailbox exports and where they are written;
  the retention audit trail.
- Suppression (operators, with the `suppression` service): the suppression list per tenant (empty: the server's
  own) with reason, source, added and expiry; filter by reason and text, add an address or domain, remove, import a
  CSV file and export the list (`/api/v1/suppression`).
- Self-service: password change (optionally revoking every app password), sign out everywhere, app passwords (shown once), TOTP enrolment with a locally drawn QR code, passkeys,
  connected apps (OAuth/MCP grants) with Disconnect; operators see and revoke any account's connected apps.
- Accessibility: labelled controls, focus management, skip link, live status region; mobile layout.

## Public API

- Service: `service` (`adminUiService()`), `adminUiService(options?)`. Needs no service refs. HTTP mount: `/admin`
  (`auth: none`; the APIs it calls check the session).
- `adminConfigShape`, `AdminConfig`, `RuntimeConfig`, `DEFAULT_ASSETS`.
- Scripts: `npm run build:ui|typecheck:ui|dev|e2e -w @haraka/admin-ui`.

## Configuration

`admin.ini`:

| Key | Default |
| --- | --- |
| `[main] title` | `Haraka Admin` |
| `[main] auth_url` | `/auth` |
| `[main] api_url` | `/api/v1` |
| `[main] webmail_url` | `/webmail/` (empty = no "Back to webmail" link) |
| `[main] assets` | empty = this package's `ui-dist`, built at start in a checkout |
| `[csp] connect` | extra `connect-src` origins |

## Standards

RFC 9457 (problem details from the APIs), RFC 4314 rights (through `@haraka/core/rights` presets), RFC 6238 (TOTP enrolment), RFC 1035 §5.1 (zone file output), W3C WebAuthn,
the Prometheus text format.

## Depends on / used by

- Depends on: `@haraka/config/schema`, `haraka` (service types); `preact`, `uqr` (bundled into the app). Its tests run
  the real server with `@haraka/auth`, `@haraka/autoconfig`, `@haraka/onboard` and `@haraka/core`. The sharing routes
  are `@haraka/auth`'s (`/api/v1/accounts/:account/shares`, `/sharing-settings`).
- Used by: loaded by `haraka` through `config/services`.

## Tests

```sh
node --test 'packages/services/admin-ui/test/**/*.test.ts'
npm run e2e -w @haraka/admin-ui    # Playwright against the real server (npm run e2e:admin at the root)
npm run dev -w @haraka/admin-ui    # the real server with the UI on http://127.0.0.1:31500/admin/ (credentials printed)
```

The UI components in `ui/` are outside the node coverage gate; Playwright tests them.

## Limits and gaps

- The dashboard shows no outbound traffic: outbound exports only an error counter.
- Banning an allow-listed target answers 500 from the auth API; the UI shows "The server answered 500".
- Account locks cannot be listed; unlock is by username.
- No audit view; admin changes are only logged.
