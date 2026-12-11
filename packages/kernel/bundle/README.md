# @haraka/bundle

Packaging for the whole suite: `haraka quickstart <domain>` writes a working install, and `docker/` holds the
Dockerfile, the container entrypoint and a Compose example. It runs once, before the server; the `haraka` CLI
dispatches `haraka quickstart` to it.

## What it does

- `quickstart` writes an install root for one domain:
  - `config/services`: `@haraka/auth`, `@haraka/onboard/dkim` (the DKIM keys every signer uses), `store`, `smtp`,
    `haraka-suite/managesieve`, `deliver`, `lists`, `outbound`, `haraka-suite/imap`, `haraka-suite/pop3`, `haraka-suite/jmap`, `haraka-suite/mcp`,
    `haraka-suite/dav`, `@haraka/webmail`, `@haraka/autoconfig`, `@haraka/onboard`, `@haraka/admin-ui`; `mcp.ini` turns
    the MCP endpoint (`/mcp`) on.
  - `config/plugins`: `spf`, `dkim`, `arc`, `dmarc`, `auth_results`, `junk`, `junk_classify`, `dkim_sign`.
  - Listeners: MX 25 (STARTTLS, no AUTH), submission 587 (STARTTLS, AUTH required), submissions 465 (implicit TLS,
    AUTH required), IMAP 143/993, POP3 110/995, ManageSieve 4190, HTTPS 443.
  - Store: SQLite accounts with blob-pack (`--blob pack`, the default) or blob-fs, FTS5 search, all under `data/`; the
    queue under `queue/`; an SRS secret and an auth `secret_key`, written with restricted file modes.
  - `config/arc.ini`: `[seal] domain=<domain>`, so mail the install forwards (aliases, groups, Sieve redirects) is
    sealed with ARC as the domain, signed with its DKIM key (no new DNS record).
  - The first operator (`admin@<domain>` by default, password generated and printed once; `--password-file <path>`
    writes it to a file with mode 0600 instead, for unattended installs whose output ends up in logs) and a
    postmaster alias in a new SQLite directory.
  - A DKIM key, a self-signed certificate for the host, the DNS records as a zone file, and a DNS check run
    on the zone's name servers only (no PTR or MTA-STS fetch), so the server's resolver caches no "no record" answer
    before the records are published; skipped when no name server of the zone answers.
  - The webmail and admin UI apps of the checkout it runs from (`npm run build:ui` in `@haraka/webmail` and
    `@haraka/admin-ui`): a server started later from a tree it cannot write to (a service user, a read-only tree)
    finds them built. An installed package ships them built, so there is nothing to run; a directory the user cannot
    write to, or a failing build, prints the command to run as the owner, and the two apps answer 503 until then.
  - Calendars and contacts: `haraka-suite/dav` at `/dav/`, `autoconfig.ini [dav] url` when the HTTPS port is not 443; the
    output lists the CalDAV and CardDAV URL and the Apple profile link. Each account's default calendar and address
    book are created by the groupware store on first use.
- `docker/Dockerfile`: `node:26-slim`, non-root, read-only root filesystem; the build stage compiles all workspace
  packages to `dist/*.js`, builds the webmail and admin-ui bundles, rewrites workspace `exports`/`bin` to `dist/*.js`,
  and strips `src/` (`tools/dist-stage.ts`) so the runtime image executes compiled JS with no runtime TypeScript
  stripping. It keeps the production dependencies without type declarations and source maps, and runs on the build
  machine's platform for every target, so a native addon fails the build. Each release pushes it to
  `ghcr.io/haraka/haraka` for amd64 and arm64 (`.github/workflows/release.yml`, job `docker`). `entrypoint.sh` runs
  `packages/kernel/bundle/dist/cli.js quickstart` into `/data` on first start (`HARAKA_DOMAIN`, `HARAKA_HOST`,
  `HARAKA_ADMIN`, `HARAKA_PUBLIC_IPS`), then `packages/kernel/suite/dist/cli.js -c /data`. The admin password is generated and written to `/data/admin.password` in the volume (mode 0600,
  `--password-file`): a password on a command line is readable by every process of the host while quickstart runs.
  Read it with `docker compose -f packages/kernel/bundle/docker/compose.yaml exec haraka cat /data/admin.password`,
  then change it in the admin UI.
- `docker/compose.yaml`: the suite with all capabilities dropped and a named volume; a `filter` profile adds Rspamd and
  Valkey.

## Public API

- `quickstart(options, seams)` (`seams.authority`: an `AuthorityFinder`, default `findAuthority(seams.dns)`) → `QuickstartResult` (`dir`, `admin`, `password`, `records`, `doctor`).
  `options.passwordFile` writes the password to that file instead of the output.
- `quickstartFiles(options)`, `autoconfigSections(domain, host, ports)`, `portsOf(plan)`, `generatedPassword()`,
  `ini(sections)`, `UI_PACKAGES` (the browser apps beside this package), `buildUiPackages()` → `{ built, notices }`.
- `runQuickstartCli(argv, io)`, `QUICKSTART_USAGE`; `io.buildUi` replaces `buildUiPackages()`:

```
haraka quickstart <domain> [--dir <path>] [--host <name>] [--admin <address>] [--password <secret>]
                           [--password-file <path>] [--ip <address>]... [--listen <address>] [--blob pack|fs]
                           [--port-offset <n>] [--no-doctor] [--force]
```

## Configuration

None of its own; it writes the install's config files.

## Standards

None of its own; the records and settings it writes follow `@haraka/onboard` and `@haraka/autoconfig`.

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/auth`, `@haraka/autoconfig`, `@haraka/onboard`,
  `haraka`; the install it writes also uses `haraka-suite/dav`, `@haraka/mailauth` and `haraka-suite/pop3`.
- Used by: `haraka` (`haraka quickstart`).

## Tests

```sh
node --test 'packages/kernel/bundle/test/**/*.test.ts'
npm run quickstart -- example.com --dir /tmp/hq --port-offset 30000   # then: npx haraka-suite -c /tmp/hq
docker build -f packages/kernel/bundle/docker/Dockerfile -t haraka:4 . && node conformance/admin/docker/smoke.ts haraka:4
```

`quickstart.test.ts` builds this checkout's browser apps through the real `npm run build:ui`, boots the real server
from a written install and checks SMTP submission, local delivery, IMAPS SEARCH, HTTPS webmail and admin, the JMAP
session, autoconfig, the onboard API and DAV discovery (well-known redirect, principal, default calendar and address
book, the Apple profile), `--password-file`, and the UI build notices. `docker-smoke.test.ts` checks the smoke
runner's hardened run arguments and the entrypoint's command lines (a stub `node` records them). The container run
is `.github/workflows/docker.yml`, on changes to `docker/`, the smoke runner or the image workflows.

## Limits and gaps

- The certificate is self-signed until `onboard.ini [acme] enabled = true` or a real certificate is installed.
- The DNS records must be published by hand.

Details: [docs/guide/README.md](../../../docs/guide/README.md).
