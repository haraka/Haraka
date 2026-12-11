# Publishing Haraka v4 on npm

**Status:** plan. Nothing is published yet.

## Two packages users install

| Package          | Installs                                                                                                                                                                                        | For                                                      |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `haraka@4`       | The mail server: SMTP, the v3 plugin API, queue, outbound with DSNs, the built-in v3 plugins (`smtp_forward`, `lmtp`, `tls`, the `auth/*` plugins, …), and the native SPF/DKIM/ARC/DMARC checks | Everyone who uses Haraka today                           |
| `haraka-suite@4` | `haraka@4` plus the mailbox suite: store, local delivery, Sieve, IMAP, POP3, JMAP, CalDAV/CardDAV, ManageSieve, webmail, admin UI, onboarding (DNS, ACME, DKIM keys), MCP                       | A complete mail server, the equivalent of a git checkout |

`haraka@4` behaves as close to v3 as possible: an existing config directory and installed `haraka-plugin-*` packages work
unchanged. [`packages/kernel/haraka/v3-to-v4.md`](../../packages/kernel/haraka/v3-to-v4.md) lists every difference.

The native mail-authentication checks are opt-in: they run only when `config/plugins` names `spf`, `dkim`, `arc` or
`dmarc`, their code loads only then, and they skip relaying and authenticated sessions by default. An installed
`haraka-plugin-<name>` takes precedence over the built-in of that name.

`haraka-suite` starts at 4.0.0 and is released in lockstep with `haraka`, pinning its exact version
(`test/package-split.test.ts` checks both). It extends `haraka` through an extension seam; `haraka` imports nothing
from the suite, and the same test fails if a suite package becomes reachable from it.

Commands, as `test/npm-install.test.ts` installs the packed tarballs:

- `npm i -g haraka`: the `haraka` command, the MTA. A suite command (`auth`, `quickstart`, `store`, …) exits 2 with
  `install haraka-suite and run the haraka command`.
- `npm i -g haraka-suite`: the `haraka-suite` command, the whole server. Its `haraka` dependency is nested in it, and
  npm links no bin of a dependency in a global install.
- Both, in either order: `haraka` runs the suite too, because its bin hands over to a `haraka-suite` that Node resolves
  from it, here the global one beside it. Removing haraka-suite makes it the MTA again.
- In a project, `npm i haraka-suite` hoists `haraka`; `npx haraka` and `npx haraka-suite` both run the suite.
  `npx haraka-suite quickstart <domain>` needs no install.

Only `haraka` declares the `haraka` bin. A `haraka` bin in haraka-suite too fails `npm i -g haraka-suite` next to an
installed `haraka` with EEXIST and changes nothing; with `--force` it installs, but a later `npm rm -g haraka` deletes
the link both packages declared.

## Libraries

Besides `haraka` and `haraka-suite`, these are published, all with the version of `haraka`:

| Package                    | What                                                                                                   | Depends on                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `@haraka/smtp`             | Sans-IO SMTP/LMTP engine                                                                               | `haraka`                            |
| `@haraka/mailauth`         | Native SPF, DKIM, ARC and DMARC checks, DKIM signing, ARC sealing                                      | `haraka`                            |
| `@haraka/message-index`    | The MIME parser and message index                                                                      | `haraka`                            |
| `@haraka/sieve`            | Sieve parser and interpreter, delivery runner, script storage                                          | `haraka`, `haraka-suite`            |
| `@haraka/otel`             | OpenTelemetry traces                                                                                   | `haraka`                            |
| `@haraka/postgres`         | Every PostgreSQL and YugabyteDB driver: queue, mail store and notifier, search, shaping, suppression, directory | peers `haraka`, `haraka-suite` (optional) |
| `@haraka/testing`          | Test kit built on the real core                                                                        | `haraka`                            |
| `@haraka/v3-test-fixtures` | The `@haraka/test-fixtures` 2 API on the v4 compat layer                                               | `@haraka/testing`                   |

`haraka` depends on `@haraka/smtp`, `@haraka/mailauth` and `@haraka/message-index`, which import `haraka/core` back:
npm installs such a cycle once. The rest of the MTA (core, wire, the v3 runner, queue, outbound, SASL, the built-in
plugins, …) and of the suite (store, IMAP, POP3, JMAP, DAV, webmail, admin UI, …) are directories of `haraka` and
`haraka-suite`; each package exports a subpath of one (`haraka/core`, `haraka/queue`, `haraka-suite/store`, …) only
where another published package imports it. `@haraka/postgres` is an optional peer of `haraka` and `haraka-suite`: they
load it when a config selects Postgres, so `pg` is installed only with it (`npm i -g haraka @haraka/postgres`).
`tools/deprecate-retired.sh` deprecates on npm each absorbed `@haraka/*` name, pointing at the package that has it now.

`@haraka/v3-test-fixtures`: a v3 plugin's suite installs it under the v3 name (or `haraka-test-fixtures`) as an npm
alias. v4 uses the existing `@haraka/*` 2.x libraries (`@haraka/results`, `@haraka/notes`, `@haraka/net-utils`, …) and
publishes none of their names. None of the new names is taken on npm.

Overlaps with org repos:

- `@haraka/mailauth` (native SPF, DKIM, DMARC, ARC, DKIM signing and ARC sealing) becomes the next major of
  `haraka-plugin-mailauth`. `haraka-plugin-spf` and `haraka-plugin-dkim` stay for v3.
- The `rspamd` and `clamav` checks stay v4 built-ins; `haraka-plugin-rspamd` and `haraka-plugin-clamd` serve v3.
- TLS and OCSP stapling stay in `haraka`'s core; `ocsp` stays a v3 library. `haraka-tls` is abandoned.

## Packaging

- Published as compiled JavaScript with `.d.ts` types; Node does not strip types inside `node_modules`.
- ESM, Node ≥ 24.22, MIT, with dependencies limited to MIT-compatible licences (checked in CI).
- Each workspace's `prepack`, `postpack` and `postpublish` run `tools/prepack.ts`. prepack builds `dist/` and writes the
  published package.json: `exports`, `imports`, `main`, `types` and `bin` in `dist/`, each `*` workspace dependency
  and peer dependency pinned to the release version. The workspace package.json comes back after the pack (`npm publish`: after the publish), so the
  workspace runs from `src/`. A package ships `dist/` and its runtime files (`files`); haraka-suite also ships its
  built browser apps in `ui-dist/`.
- Every workspace is published. Private, never published: the root workspace (the tools, benchmarks and conformance
  tests), `bench/v3` (the pinned v3 for benchmarks), `examples/*`, and the test fixture
  `packages/kernel/haraka/test/v3/v3`.

## Releasing

The root `package.json` and every workspace share one version (`test/package-split.test.ts` checks it). Releases use the
haraka org's flow, from the `v4` branch:

1. `sh .release/start.sh prerelease` (the `.release` submodule is msimerson/.release) makes a `release-<version>`
   branch, sets the root and every workspace to the new version, moves haraka-suite's exact `haraka` pin with it, and
   updates `package-lock.json` and the CHANGELOG.
2. `sh .release/submit.sh` pushes the branch and opens a draft PR and a draft GitHub release.
3. Merging the PR changes the root `package.json`, which runs `.github/workflows/release.yml`: the haraka org's reusable
   `release` and `publish` workflows with `workspaces: true`. They run `npm run ci` (with the install test of the packed
   tarballs), tag `v<version>` and make the GitHub release, then publish with provenance through npm trusted publishing
   (no stored token): every workspace not marked `private`, `haraka` again as `Haraka`, and a GitHub Packages copy
   under `@haraka/` (`haraka` becomes `@haraka/haraka`).
4. `sh .release/finish.sh` publishes the GitHub release and deletes the branch.

The workflow runs only on haraka/Haraka's `v4` branch.

A version with a prerelease part (`4.0.0-alpha.1`) goes to the `next` dist-tag; `latest` moves to v4 at 4.0.0. After
that, a v3 release must set the publish workflow's `tag` input (for example `v3`), or it moves `latest` back to v3.
Open questions for npm: [OPEN-QUESTIONS.md](../OPEN-QUESTIONS.md).

## Moving into haraka/Haraka

- The `v4` branch starts as one squashed commit of this repo's `main`. The full history stays in baudehlo/haraka-v4.
- The org's synced `AGENTS.md` replaces v4's root file. v4's own rules (TypeScript, ESM, Node, coverage, docs process,
  code graph) move to `packages/AGENTS.md`, the package-level file the org file defers to, and the root `CLAUDE.md`
  points at both.
- haraka/.github#9 merges first: the release workflow needs its `workspaces` and `tag` inputs.

## Before the first release

- [x] Separate the suite from the `haraka` package: the store, local delivery, IMAP and DAV wiring and the suite's CLI
      commands live in `haraka-suite` (`packages/kernel/suite`), which registers them.
- [x] Check v3 parity for internal servers: the native `spf` skips private client IPs, as v3 did; DMARC then judges
      their mail on DKIM alone.
- [x] Install the packed tarballs (built `dist/` and the webmail and admin UI apps in `ui-dist/`) globally and in a
      project, run `haraka` / `haraka-suite` through quickstart, and serve both apps (`test/npm-install.test.ts`).
- [ ] First publish of each new name (`haraka-suite` and the `@haraka/*` packages) by a maintainer, then set
      haraka/Haraka's release workflow as its npm trusted publisher, as for the existing haraka packages. The names stand as
      they are. Prereleases go to `next`; `latest` moves to v4 at 4.0.0.
- [ ] Rolling upgrades from 4.0.0: shared-store schema migrations are additive for one release (drop a column or
      table one release later), and CI runs the previous release's node against the new schema.
- [ ] Smoke-test the packed `haraka` with a v3 config dir and an npm plugin.
- [ ] Merge the workspace support in haraka/.github (`workspaces`, `tag` and `test-command` inputs) and in
      msimerson/.release (`start.sh`).
- [x] A `prepack` in each published package that builds `dist/`, points `exports` and `bin` at it, and replaces each
      `*` workspace dependency with the release version; then drop `private`.
- [ ] Package metadata (`files`, `repository`, `engines`, READMEs) and a release-ready CHANGELOG.
- [ ] At 4.0.0: the Docker examples (install guide, `compose.yaml`, the Dockerfile comment) move from `:next` to `:4`.

Related: [bulk outbound plan](bulk-outbound.md).
