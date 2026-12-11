# haraka-suite

Haraka with the mailbox suite: `haraka` (the MTA) plus the store, local delivery, Sieve, the account directory, IMAP,
POP3, JMAP, CalDAV/CardDAV, ManageSieve, the webmail, the admin UI, onboarding (DNS, ACME, DKIM keys), MCP and
OpenTelemetry. It is the equivalent of a git checkout and is released in lockstep with `haraka` (docs/plans/publishing.md).
It extends `haraka` through its extension seam; `haraka` imports nothing from here.

## What it does

- `suite` (`HarakaExtension`): the services `store`, `deliver`, `lists`, `bulk-events` and `bulk-inject` and the `@haraka/dav` factory (with the recurrence
  expander), the hook-table entries of IMAP, the store, local delivery and iMIP (`SuiteHooks`), the built-in plugins
  `junk_classify`, `imip` and `rspamd_learn`, the CLI commands below, and the shared store processes a supervisor
  (`smtp.ini nodes` > 0) starts before its workers. Each service and plugin loads its packages when the config names it.
- The `store` service (`store.ini`): mail store, blob store, search index, change notifier, groupware store and the
  sharing service (`sharingServiceRef`, also `haraka`'s `sendRightsRef`) with `store.ini [sharing]`, its share index in
  `sharing.sqlite` on SQLite; Postgres + S3 for a cluster. It publishes `storeDriversExtensionPoint` for plugins
  (`extends: ['haraka']`) adding store drivers. With `nodes` > 0 the supervisor runs the SQLite store processes and the
  hub of the `in-process` notifier once; the workers connect to them (`startSharedStore`). `driver = memory` and
  `[processes] count = 0` are refused with `nodes` > 0.
- The `deliver` service (`deliver.ini`): the local delivery step (`@haraka/deliver`) with Sieve, IMAP Sieve, shared
  folders, ARC sealing of forwards (`arc.ini [seal]`), optional LMTP-in; it provides `@haraka/queue`'s
  `recipientCheckRef` and `directDeliverRef` to the SMTP session.
- `createServer(options)`: `haraka`'s with the suite, plus the library-mode `store` option (injected drivers).
- `rspamd_learn`: a move into `\Junk` learns spam, out of it (not to `\Trash`) ham (`@haraka/rspamd` `learn`).
- The `bulk-events` service (`bulk-events.ini`, `@haraka/bulk-events`): delivery event export to a webhook, S3 or an
  NDJSON file. Each process records its events in `<[main] dir>/<worker>` and ships them, the first process also
  the logs of worker indexes no longer running; without a sink it records nothing.
- The `bulk-inject` service (`bulk-inject.ini`, `@haraka/bulk-inject`): `POST /api/v1/inject` with tenant-scoped
  tokens. Each recipient's copy is rendered, signed with the From domain's DKIM key and queued; the suppression list and
  the directory are used when the install has them.
- Retention (`retention.ini [main] enabled`, `@haraka/retention`): the `store` service passes the legal hold to the
  mail and groupware stores, mounts `/api/v1/retention` and, in the first process, schedules the retention job.

## Public API

- `createServer`, `SuiteServerOptions`, `suite`, `SuiteHooks`, `suiteHookTable`, `rspamdLearn`.
- `haraka-suite/cli`: `run()`, the CLI with the suite.
- Bin `haraka-suite`, this CLI: `haraka`'s CLI with the suite (and `haraka`'s `haraka` bin runs it when haraka-suite is installed):

```
haraka mcp [-c <dir>]           MCP operator tools over stdio (HARAKA_TOKEN, or HARAKA_USER/HARAKA_PASSWORD)
haraka auth -c <dir> <command>  users, domains, aliases, passwords (a bad command opens nothing)
haraka blob verify|repair|rebuild <dir>
haraka store verify [--repair] [account...] [-c <dir>]   also reports accounts without a principal
haraka store orphans [--delete [--yes]] [-c <dir>]   those accounts; --delete asks, then deletes (holds kept)
haraka store retention [--dry-run] [-c <dir>]   run the retention policies now
haraka store export <login> [-c <dir>]          export a principal's mailbox to the archive store
haraka quickstart <domain>      write a working suite install (@haraka/bundle)
```

and every command of `haraka`, with the same `-c`, `HARAKA` and exit codes; its usage texts name the command that ran
(`haraka-suite …`). `npm i -g haraka-suite` installs the full
server as the `haraka-suite` command; `haraka` is its dependency, pinned at the same version, and npm links no bin of a
dependency in a global install. Installed globally next to it, `haraka` runs this CLI too: its bin finds a
haraka-suite in the same `node_modules`. In a project, `npx haraka` and `npx haraka-suite` both run it;
`npx haraka-suite quickstart <domain>` works without an install. haraka-suite declares no `haraka` bin: npm refuses to
link a bin that another global package owns (EEXIST), so `npm i -g haraka-suite` would fail next to an installed
`haraka`. `test/npm-install.test.ts` installs the packed tarballs in each of these ways.

## Configuration

| File | Keys (defaults) |
| --- | --- |
| `store.ini [main]` | see `@haraka/store`. `driver`: `sqlite`, `postgres`, `memory`; `blob`: `fs`, `pack`, `s3`, `memory`; `search`: `fts5`, `fts5-inline`, `postgres`, `none`; `notifier`: `in-process`, `postgres`; any other name: a driver a plugin registered through `storeDriversExtensionPoint`, given its own `[<name>]` section |
| `store.ini` driver sections | `[sqlite] dir` (`store/accounts`), `fullfsync`; `[fs] dir` (`store/blobs`); `[pack]`; `[search] dir` (`store/search`), `url` (default `[postgres] url`), `schema` (`haraka_search`), `ranking` (`tsvector`; `bm25`); `[postgres] url`, `schema` (`haraka_store`), `pool_max` (10), `channel` (`haraka_store`); `[s3] endpoint`, `bucket`, `region` (`us-east-1`), `access_key_id`, `secret_access_key`, `session_token`, `prefix`, `force_path_style` (false), `spool_dir` |
| `deliver.ini` | `[main] concurrency` (32), `direct_local` (false), `max_in_memory` (1MB: messages up to it are held in memory and stored in one RPC; larger ones are streamed from the queue file or spool, and Sieve reads them through that stream), `max_expansion` (10000), `[srs] secret`, `[vacation] unverified` (`inherit`\|`drop`\|`send`), optional `[listener:lmtp]` |
| `arc.ini [seal]` | `enabled` (true), `domain` (unset: nothing is sealed), `authserv_id` (`config/me`), `timeout` (`20s`): the deliver service seals every alias, list and Sieve redirect copy with ARC as `domain`, signed with its first DKIM key (`@haraka/mailauth` `createArcSealer`; the `[main]`/`[skip]` keys are the `arc` check's) |
| `dav.ini` | groupware limits and default collection names (see `@haraka/dav`) |
| `bulk-events.ini` | delivery event export (see `@haraka/bulk-events`); off unless `bulk-events` is in config/services and a sink is set |
| `bulk-inject.ini` | HTTP injection: limits, `[store]`, `[token:<name>]` sections (see `@haraka/bulk-inject`); off unless `bulk-inject` is in config/services |
| `retention.ini` | retention policies, legal holds, archiving, exports, tombstone trimming (see `@haraka/retention`); off by default |

## Depends on / used by

- Depends on: `haraka` and every suite package (`auth`, `bulk-events`, `bulk-inject`, `store`, `store-sqlite`, `blob-pack`,
  `blob-s3`, `search-fts5`, `notify`, `groupware`, `retention`, `deliver`, `sieve`, `imap`, `pop3`,
  `jmap`, `dav`, `managesieve`, `webmail`, `admin-ui`, `autoconfig`, `onboard`, `mcp`, `otel`, `bundle`);
  `@haraka/postgres` when installed (an optional peer, loaded only when `store.ini` selects Postgres).
- Used by: installs of the full server, the tests of the suite packages.

## Tests

```sh
timeout 120 npm run test:file -- packages/kernel/suite/test/*.test.ts
npm run dev:suite                  # run examples/suite
```
