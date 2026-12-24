# Haraka v4 workspace

These rules bind every agent and work package in this repo, also outside `packages/` (`plugins/`, `tools/`, `bench/`,
`conformance/`, `test/`). They override the Haraka family defaults in the root `AGENTS.md` where they differ. Tooling
details: `docs/dev/`.

## Layout (provisional)

- One npm workspace, run from the repo root: `packages/<group>/<name>` (groups `kernel`, `protocols`, `storage`,
  `services`) and `plugins/<name>`. The table is in docs/dev/README.md (Repo layout). The core is one
  monorepo; plugins split out at the plugin API freeze as `@haraka/plugin-*`.
- Root tooling: `tools/` (gates), `bench/` (benchmarks), `conformance/` (protocol and durability oracles), `test/` (their
  tests and the workspace-wide tests). Package tests live in each package's `test/`.

## Code

- TypeScript in the erasable subset (`erasableSyntaxOnly`, `verbatimModuleSyntax`): no `enum`, `namespace` or
  parameter properties. ESM only. Node `>=24.22` runs `.ts` in the repo by type stripping; there is no build step for
  development.
- `npm run typecheck` is `tsc --noEmit`. Use the `tsc` CLI only; never build tooling on the TypeScript compiler API.
- Published packages ship `.js` + `.d.ts` from `npm run build` (Node does not strip types under `node_modules`).
- No `any` in public types without a WHY comment. No `console.*` in package `src/` (lint).
- No `worker_threads` (lint): synchronous drivers run in separate store processes.
- Tests remove every temp directory they create, also on failure. Clean up only paths your run created; never
  glob-delete shared prefixes in $TMPDIR or /tmp, because concurrent runs use them.
- Tests bind port 0 and read the chosen port back; never a fixed port. Docker test containers get unique names
  (`conformance/lib/docker.ts`), and SIGKILLed children run without NODE_V8_COVERAGE (`withoutCoverage`).
- Single-file test runs: use `timeout 120 npm run test:file -- <file...>` (adds `--test-force-exit`,
  `blocking-stdio.ts`, and a 60 s per-test timeout) instead of bare `node --test`, so an open handle from a failing
  test cannot hang a background run forever. Still close every handle in tests so files also exit cleanly without it.
- A CLI runs its main only under `if (import.meta.main)`, so the import-all test can load every file.
- Lint and format with Biome, not ESLint or Prettier: `npm run lint`, `npm run format:check`, `npm run format` (fixes
  both). There is no `prettier` script in this repo; this overrides the family script names above.

## Gates (all in `npm run ci`, enforced from a package's first commit)

- **Coverage**: every package, and each of `tools/`, `bench/`, `conformance/`, needs at least 95% of
  lines, branches and functions. The 100% list (pure parts: IMAP framer/parser/encoder, the SMTP engine, the core
  kernel, config, the legacy runner, message-index, the store contract) is in `coverage.config.json`. A test loads every
  source file, so an untested file counts. Each `node:coverage ignore`/`disable` needs a WHY comment; CI reports the total.
- **Log IDs**: every log line written during a session carries its connection/transaction ID, or an
  explicit scope marker (`[boot]`, `[config]`, `[worker:3]`) outside sessions. Session tests check this with
  `tools/log-ids` (`assertLogIds`).
- **Licences**: every installed package must have an allow-listed licence (`licences.policy.json`) or a
  reviewed entry in `licences.exceptions.json`. A new dependency or a changed licence fails until
  `npm run licences:update` is run and the `licences.record.json` diff is reviewed. Anything imported must be
  MIT-compatible permissive (the allow-list: MIT, MIT-0, ISC, BSD, Apache-2.0, 0BSD, CC0, BlueOak, PostgreSQL).
- **Benchmarks**: `npm run bench` reports v4/v3 ratios against the pinned Haraka v3.4.2 in `bench/v3`.

## Changes and releases

- Each change to a published package's `src/` carries a changeset in the same commit:
  `npx changeset add --patch <package>[,<package>…] -m '<line>'` (`--minor`, `--major`). The message is the CHANGELOG
  line: under 50 characters, Conventional Commits, imperative mood. A change that needs no release:
  `npx changeset add --empty`. CI fails without one. Details: `docs/dev/publishing.md`.
- This replaces the family rule on `CHANGELOG.md`: never edit a `CHANGELOG.md`; `npm run changeset:version` writes the
  package ones at release, and the root one is closed history.
- Merging a work branch: its `.changeset/*.md` files merge with it. A CHANGELOG line handed over in a merge message
  becomes a changeset naming the packages the change touched. Only the release commit on `v4` runs
  `npm run changeset:version`.

## Localization

- Every string a person reads in a browser, in a page the server serves, or in mail Haraka writes for people goes
  through a catalog: a `<name>.i18n.ts` namespace (`defineNamespace`) read with `t()`. Write the `fr-CA` string in
  `<name>.fr-CA.ts` for every English one, in the same commit. Details: `docs/dev/localization.md`.
- Protocol replies, logs, CLI output, DSN text, MCP tool text and JMAP error descriptions stay English.
- Checks in `npm test`: `tools/i18n/check.ts` (a literal that skips `t()`; a converted file loses its `pending` entry in
  `tools/i18n/allowed.json`) and `test/i18n/catalog.test.ts` (complete, typed, typeset French; no unused key).
- Translators follow `docs/l10n/fr-CA/` (style guide, glossary). The clean-room rule covers translations: never read or copy
  the translation files of GPL, AGPL or LGPL mail software.
- A new or changed catalog changes `docs/reference/generated/locales.md`: run `npm run docs:gen`.

## Errors

- Every plugin crash becomes `DENYSOFT`/4xx (IMAP: tagged `NO [UNAVAILABLE]`); `on_error = continue` opts out per
  plugin; observe hooks only log.

## Security fixes

- Fix the **vulnerability class** systemically at a single shared choke point (shared guard, protocol engine, view
  layer, or CI/lint gate) instead of patching call sites one by one.
- When a single choke point is not feasible, audit every sibling path for the same class and add a guard test so it
  cannot regress.
- Write a failing test first for every security fix, and keep advisories private until published.

## Clean-room rule

- Read only RFCs, MIT/BSD/Apache sources (imapkit, Mox, go-imap, imapflow) and the research set.
- Never read the source of AGPL, GPL, LGPL or EUPL servers: Stalwart, WildDuck, Dovecot, Pigeonhole, Cyrus, Roundcube,
  Radicale. Dovecot and imaptest run only as containers (`conformance/`).
- Record each component's source list in its docs.
