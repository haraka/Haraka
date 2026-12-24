# Developer tooling

Run everything from the repo root. `npm run ci` runs the gates in CI order: licences, lint, format:check, typecheck,
test:coverage, build.

| Script                                                          | What                                                                 |
| --------------------------------------------------------------- | -------------------------------------------------------------------- |
| `test`                                                          | `*.test.ts` in each package's `test/` and in root `test/`; first builds a missing or stale `ui-dist/` (`tools/test-setup.ts`), so no test rebuilds it while another reads it |
| `test:coverage`, `test:coverage:lcov`                           | the coverage gate (below); both write `coverage/lcov.info`           |
| `lint`, `format:check`, `format`                                | Biome lint, Biome format check, fix both                             |
| `typecheck`                                                     | `tsc --noEmit`                                                       |
| `build`                                                         | `.js` + `.d.ts` into each package's `dist/`, a package's `build:ui` app into `ui-dist/`, then imports each entry |
| `licences`, `licences:update`                                   | the licence gate (below)                                             |
| `changeset:version`                                             | a release's versions, CHANGELOGs and lockfile ([publishing.md](publishing.md)) |
| `bench:setup`, `bench`, `bench:micro`                           | benchmarks (below)                                                   |
| `node tools/i18n/check.ts`                                      | the localization guard ([localization.md](localization.md))          |
| `conformance:crash`, `conformance:imaptest`, `conformance:diff` | conformance runners (below)                                          |

## Repo layout

One npm workspace. The root `package.json` `workspaces` (`packages/*/*`) is the list of package
directories; the directories group packages and do not change their names. Every workspace is published.

| Directory                 | Packages                                                                                                                         |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `packages/kernel/`        | haraka, suite (`haraka-suite`), testing, v3-test-fixtures                                                                        |
| `packages/protocols/`     | smtp, sieve                                                                                                                      |
| `packages/storage/`       | message-index, postgres (every PostgreSQL and YugabyteDB driver)                                                                 |
| `packages/observability/` | otel (OpenTelemetry traces, opt-in through `config/services`)                                                                    |

`haraka` and `haraka-suite` hold their modules in directories: `src/<module>/` and `test/<module>/` (`core`, `queue`,
`outbound`, … in haraka; `store`, `imap`, `webmail`, … in haraka-suite; each package README has a section per
module), and the suite's browser apps in `ui/<app>/`, `e2e/<app>/` and the built `ui-dist/<app>/`. A package imports
its own modules as `#<module>` (its package.json `imports`); another package imports a public subpath
(`haraka/queue`, `haraka-suite/store`), which exists only where a published package needs it. The root tooling
(`bench/`, `conformance/`, `test/`, `tools/`) reaches the other modules through the root package.json `imports`
`#haraka/*` and `#suite/*`. Each module is its own coverage group.

Root tooling: `tools/` (gates), `bench/`, `conformance/`, `test/`, `examples/`, `docs/`.

`docs/` holds the user guide (`guide/`), `METRICS.md`, `BENCHMARKS.md` and `BENCHMARKS-BULK.md`, reference pages
(`reference/`), plans for unbuilt work (`plans/`) and `OPEN-QUESTIONS.md`. `npm run bench:html` writes each benchmark
page's `.html` twin with charts (`tools/bench-html/`); `test/tools/bench-html.test.ts` fails when one is stale. A question that needs someone's decision goes in
`OPEN-QUESTIONS.md`; when it is settled, delete the entry and write the reason as a code comment where the behaviour is.
Behaviour belongs in the owning package's README; `test/doc-links.test.ts` checks every `docs/` path and relative
Markdown link.

Code that walks packages reads `workspaces` through `tools/lib/workspaces.ts` (build, `test/workspace-resolution`).
Globs cannot, so a new group directory must also be added to: the `test` script in `package.json`,
`coverage.config.json` (`tests`, `include`), `tsconfig.json` `include`, the `biome.jsonc` source override,
`tools/redos/check.ts` `SOURCES`, `packages/kernel/haraka/test/listen-tcp.test.ts` and the bundle `Dockerfile`.

## TypeScript

- `tsconfig.json` is the check config: strict, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`,
  `noEmit`, `allowImportingTsExtensions` with `rewriteRelativeImportExtensions` (so `./x.ts` imports emit as `./x.js`).
  `tsconfig.build.json` plus one `tsconfig.build.json` per package each emit `dist/`.
- `npm pack` and `npm publish` of a package run its `prepack`, `postpack` and `postpublish` scripts,
  `tools/prepack.ts`: the package's build, then the published package.json (entry points in `dist/`, `*` workspace
  dependencies pinned) for the pack only (docs/plans/publishing.md, Packaging). A new package copies these scripts and
  a `files` list; `test/upgrade/npm-install.upgrade.ts` fails a published package whose tarball has no `dist/` or names `src/`.
- **TypeScript 7.0.** Only the `tsc` CLI is used (type-check and emit); no tooling is built on the TypeScript compiler
  API, which 7.0 does not ship.
- `@types/node` is pinned to 24.x, the engine floor, so code cannot use APIs newer than Node 24.22.
- Build gap: a package that imports another workspace package resolves the other's `src/*.ts`, which is outside its
  `rootDir`. When the first such import lands, add an exports condition (`"types"`/`"default"` to `dist`, a
  development condition to `src`).

### Type stripping through workspace symlinks (verified)

`node_modules/@haraka/core` is a symlink to `packages/kernel/core`. Node resolves the realpath, so the importer gets
`packages/kernel/haraka/src/core/index.ts`, outside `node_modules`, and strips its types.
`test/workspace-resolution.test.ts` checks this for every package. With `--preserve-symlinks` the path stays under
`node_modules` and Node refuses with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`; the same test asserts that, so
nobody turns that flag on.

## Biome

Biome lints and formats (`biome.jsonc`). It parses TypeScript itself and never loads the TypeScript compiler, so it
does not limit the TypeScript version. A full lint or format check takes about 20 ms.

- **Lint rules:** Biome's recommended preset, plus `noExplicitAny`, `useImportType`, `noUnusedVariables`,
  `noUnusedImports`, and for package `src/`: `noConsole` (00 §3.2.14) and `noRestrictedImports` for `worker_threads`
  (08 §11.3). `noConfusingVoidType` is off: hook handler types return `X | undefined | void` on purpose.
- **Suppressions:** `// biome-ignore lint/<group>/<rule>: <why>`, or a `biome-ignore-start`/`biome-ignore-end` pair
  around code the formatter may split across lines.
- **Format:** the family style (single quotes, no semicolons, width 120, trailing commas). Markdown is not formatted:
  Biome's Markdown formatter rewrites list items that hold link definitions.

This differs from the rest of the Haraka family, which uses `@haraka/eslint-config` and Prettier. ESLint was dropped for
speed and because typescript-eslint cannot run on TypeScript 7; Prettier was dropped so one fast tool does both jobs.

## Coverage gate (00 §3.2.13)

`coverage.config.json` is the one file: test globs, measured sources (`include`/`exclude`), the 95/95/95 threshold and
the `full` (100%) list. `tools/coverage/run.ts` runs `node --test` with Node's own thresholds, then checks what Node has
no flag for:

- each package, and each of `tools`, `bench`, `conformance`, on its own at the threshold;
- each `full` glob at 100% (a glob matching no file yet is reported `pending`);
- every `node:coverage ignore next`/`disable` has a WHY comment on the line above or after it; the total is printed.

`test/import-all.test.ts` imports every measured file, because Node only counts files a test loads.

CI runs the suite in shards (`.github/workflows/ci.yml`): each shard runs `run.ts --shard <i>/<n> --raw <dir>`, which
keeps every test process's V8 coverage file, and the `coverage` job runs
`node --expose-internals tools/coverage/run.ts --merge <dir>` on all of them. The merge is Node's own report code
(`internal/test_runner/coverage`) over every shard's files, so its numbers are those of one unsharded run, and the gate
above applies to it unchanged. `run.ts --shard <i>/<n> --no-coverage` runs a shard's tests alone.

The tests' Docker images are pinned by digest in `conformance/lib/test-images.json`. CI pulls them from
`ghcr.io/haraka/test-images` (`HARAKA_TEST_REGISTRY`), as Docker Hub limits pulls from shared runner addresses;
`.github/workflows/test-images.yml` copies them there when the list changes on `v4`, or on demand. Without the
variable the tests pull from Docker Hub.

## Licence gate (07 §3)

`tools/licences/check.ts` walks the installed tree (`node_modules/.package-lock.json`, licences read from each
package.json on disk) and evaluates SPDX expressions (`OR` = either, `AND` = both, `WITH` judged on the base).

- `licences.policy.json`: `allow` = MIT, MIT-0, ISC, BSD-2-Clause, BSD-3-Clause, Apache-2.0, 0BSD, CC0-1.0, Unlicense,
  BlueOak-1.0.0, PostgreSQL. `devOnly` = Python-2.0 (argparse-style tooling) and CC-BY-4.0 (data such as caniuse-lite):
  both are permissive but are not licences we want in shipped code, so they pass only for dev-only packages.
  Out: GPL/AGPL/LGPL/EUPL/SSPL/BUSL/MPL-2.0 and anything not listed.
- `licences.exceptions.json`: reviewed `{ name, licence, reason, reviewed }` entries. An exception matches the exact
  licence string, so a licence change voids it.
- `licences.record.json`: every package name with the licences reviewed for it. A new package or a changed licence
  fails until `npm run licences:update` rewrites the record; the diff shows the change in review. This is what catches
  a relicensing on upgrade (07 §3.4); `--update` refuses to record a disallowed licence.

`bench/v3` (Haraka v3 and its plugins) is outside the workspace and outside the gate: it is never imported.

## Log-ID harness (00 §3.2.14), `tools/log-ids`

- **Adapter.** The harness needs one thing from a logger: every line it writes. A `LogSource` is
  `{ name, attach(write) => detach }`. Built in: `writerSource()` (hand its `write` to a text/JSON/logfmt logger),
  `recordSource()` (its `sink` is shaped like `LogSink`, `core/log.ts`) and `stdioSource()` (captures
  `process.stdout`/`stderr`, so `console.*` and stray writes are caught).
- **Session marks.** `capture.sessionStart(conn)`, `txnStart(conn, n)`, `txnEnd`, `sessionEnd`, `deliveryStart(queue)`,
  or `marksFromChannels(capture, names)` from `diagnostics_channel` (default names `haraka:session:start` …; bind
  the core's channel names there).
- **Check.** `assertLogIds(capture)` walks the timeline: every non-empty line must carry an allowed scope marker
  (`ProcessScope`) or the ID of a session/transaction/delivery that has started. It flags `[-]`, empty slots,
  unparsable lines (console output), unknown connections, transactions that never started, and a transaction ID used
  after a later transaction of the same connection opened (a missed MAIL/RSET rebind). Stack-trace lines are checked
  one by one. `assertLineIds(capture, /pattern/, { conn, txn })` checks that a given line has the right ID.
- Formats: v3 text `[LEVEL] [<conn>.<txn>] [origin] msg` (optional timestamp), JSON and logfmt with
  `conn_id`/`txn_id`/`queue_id`/`scope`.

## Benchmarks (05 §8.4), `bench/`

- `bench/smtpgen/` — the research load generator in TypeScript (`node bench/smtpgen/cli.ts port=2525 conns=50 …`),
  forked processes for load, `bench/smtpgen/idle.ts` for idle-session RSS.
- `bench/scenarios.json` — the 05 §8.4 scenarios; `bench/run.ts` runs each per target: warm-up, measured run, CPU, RSS
  and ELD read from the server's own once-a-second samples (`stats-<pid>.jsonl`, the `perfstats` plugin).
- Targets (`bench/lib/targets.ts`): `v3` = Haraka 3.4.2 pinned in `bench/v3/package.json`, instances written by
  `npm run bench:setup` into `bench/v3/work/` (plugin sets none, noop50, real, tls; TLS key made with openssl). `v4`
  reports "not built yet" until its server command is filled in.
- Report: v4/v3 ratios oriented so that ≥ 1.0 means v4 is as good; the run fails on any ratio < 1.0, on a failed
  scenario, or (with `--baseline <result.json>…`) when CPU ms/msg or KB/conn is > 5% above the median of earlier runs.
- `bench/micro/*.bench.ts` (mitata), each file in its own process; `--baseline` fails on a > 10% p50 regression.
- Gaps: no `taskset` pinning of server vs generator, no `--cpu-prof` rerun on regression, no trend page.

## Upgrade tests, `test/upgrade/`

`npm run test:upgrade` (CI job `upgrade`, Node 24) installs from the npm registry, so it stays out of `npm test` and
`npm run ci`; its files end in `.upgrade.ts`. Without the registry each suite skips and names the reason.

- `v4.upgrade.ts` — `haraka-suite@next` writes a quickstart install and fills it over SMTP, IMAP, ManageSieve, JMAP and
  the admin API; this checkout then runs on the same config and data and must keep every message, flag, attachment,
  queued message, Sieve script, calendar event, contact, app password and list.
- `v3.upgrade.ts` — the latest `haraka@3`, a dependency of its own install, queues mail with common v3 plugins; this
  checkout runs that directory, passes `config check` and delivers the v3 queue.
- `npm-install.upgrade.ts` — packs every published package and installs the tarballs into empty projects in each
  supported way, then runs the installed commands.

## Conformance (08 §8, 07 §10a), `conformance/`

Reusable runners that take a server command; the spike's store is not ported. A server under test reports readiness
with `{"ready":true,"imapPort":…,"lmtpPort":…}` over IPC or as a stdout line.

- `crash/loop.ts` — generic kill -9 loop (`start`, `workload`, `check`). `crash/imap.ts` — the trial build's
  IMAP+LMTP workload (2 LMTP loops, APPEND, MOVE both ways) and `ImapLedger` (every acknowledged message exactly once,
  at the acknowledged place; UIDNEXT above every UID seen; HIGHESTMODSEQ not below any MODSEQ seen), with an optional
  `--verify` command after each kill:
  `npm run conformance:crash -- --iterations 300 --verify "haraka store verify" -- node server.ts --data dir`.
- `model/run.ts` — fast-check model scaffolding over any system (a server, or an `AccountStore` from a factory: supply
  `start`, `snapshot`, `apply`, `check`). `model/imap.ts` — the trial build's IMAP invariants and concurrent-session step
  generator; `lib/system.ts` turns a server command into a restartable system.
- `imaptest/run.ts` — `dovecot/imaptest` container; fetches imaptest's `src/tests` (MIT, inputs only) by sparse clone;
  compliance summary and stress error classes; `--max-failed` gates.
- `dovecot/diff.ts` — delivers one corpus over LMTP to both servers, replays `dovecot/script.ts`, normalises volatile
  values, then canonicalises RFC-permitted differences; `--expected` lists documented differences, any other fails.
  `--start-dovecot` runs `dovecot/dovecot` with `dovecot/dovecot.conf` as a black box.
- Self-tests use `test/support/mini-imap.ts`, a tiny persisting IMAP+LMTP server with planted bugs: acknowledging
  before the write (caught by the crash loop), reusing a UID (caught by the model test), reordering FETCH items
  (caught by the differential replay).

Re-run against real containers (proved 2026-11-28; containers removed afterwards):

```sh
docker pull dovecot/dovecot:latest dovecot/imaptest:latest
node --input-type=module -e "import { startDovecot } from './conformance/dovecot/diff.ts'; await startDovecot(31143, 31024)"
npm run conformance:imaptest -- --port 31143 --output conformance/work/imaptest-dovecot.out
npm run conformance:imaptest -- --port 31143 --mode stress --secs 10
npm run conformance:diff -- --ours 31143,31024 --user diffa --reference-user diffb --tests conformance/work/imaptest-src/src/tests
docker rm -f haraka-v4-dovecot-diff
```

On macOS the container reaches the host as `host.docker.internal` (the default); on Linux CI use
`--network host --host 127.0.0.1`.
