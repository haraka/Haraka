# @haraka/retention

Retention policies, legal holds, archiving and mailbox exports for the mail store. The suite's `store` service runs it
when `retention.ini [main] enabled` is true; without that the store asks no hold and nothing is deleted or trimmed.

## What it does

- Policies: delete messages older than N days, per install, tenant or principal, for all mailboxes, the mailboxes with
  a special use (`\Trash`, `\Junk`, any RFC 6154 role) or one mailbox by name. A mailbox gets the policy that names it
  most precisely (name, then role, then all), and among those the narrowest scope (principal, tenant, install): a
  tenant's "Trash after 30 days" still applies to a principal whose own policy keeps all mail 7 years. Age is the
  message's SAVEDATE (when it was put in that mailbox), else its INTERNALDATE.
- Archiving: a policy with `archive` writes each message as `.eml` to the archive store before deleting it, with a
  `manifest.json` per account and run (mailbox, flags, dates, size, EMAILID per file):
  `archive/<account>/<time>-<run>/<mailbox id>/<uidvalidity>-<uid>.eml`.
- The job: a scheduled run every `interval` (counted from the last run of any node; a dry run does not count), and runs on demand, both with a
  dry run that reports per account and mailbox what would go. It skips held accounts, deletes the copies released
  holds kept, and trims change logs when `[tombstones] max_age` is set. A failing account is reported, the run goes on.
- One runner: the first process of an install schedules; across a cluster a lease object in the shared archive store
  picks one node. Two nodes that race within the lease's settle time may both run; every step is safe to repeat.
- Legal hold on a principal or a tenant: every removal of its messages and calendar or contact objects (EXPUNGE,
  REPLACE, MOVE out of a shared account, mailbox, object and collection deletes, from every protocol) first keeps a
  copy in `held/<account>/` (`.eml`, `.ics`, `.vcf`, each with a `.json` record); the user still sees the removal. A
  removal whose copy fails fails too. Retention skips held accounts; a held account cannot be deleted. Once released,
  the next run deletes its copies. Processes re-read holds every `[hold] refresh`.
- Exports (offboarding): every message, calendar and contact object and held copy of a principal, under
  `exports/<id>/` with a `manifest.json`; the account is unchanged.
- Tombstones: with `[tombstones] max_age`, each run records where every change log stands and trims the log back to
  the newest record older than the bound. A client last synced before that does a full resync: IMAP QRESYNC gets a
  VANISHED superset (RFC 7162 §3.2.5.1), JMAP `cannotCalculateChanges`, CalDAV/CardDAV an invalid sync token
  (RFC 6578). Unset, nothing is trimmed.
- Audit: policy changes, holds and releases (with who), held-copy deletions, exports and runs, under `state/audit/`.
- State (policies, holds, audit, exports, the last 50 run reports, change-log checkpoints, the lease) lives in the
  archive store under `state/`, one object per record, so a cluster on S3 shares it.

## Admin API

`/api/v1/retention`, operators only (the admin token or an operator's session); JSON bodies, RFC 9457 errors.

| Route | |
| --- | --- |
| `GET /status` | archive location, interval, last run, next run, counts |
| `GET, POST /policies`; `GET, PUT, DELETE /policies/:id` | `{ scope, mailbox, days, archive }`; scope `{type:'install'}`, `{type:'tenant',tenant}`, `{type:'principal',principal}` (id, login or address); mailbox `{type:'all'}`, `{type:'role',role:'Trash'}`, `{type:'name',name}`; one policy per scope and mailbox (409) |
| `GET, POST /holds`; `GET /holds/:id`; `POST /holds/:id/release` | `{ scope, reason }`, scope tenant or principal |
| `GET /audit?limit=` | newest first |
| `GET, POST /runs` | `POST {dryRun}` runs now and answers the report (409 while one runs) |
| `GET, POST /exports`; `GET /exports/:id` | `POST {principal}` answers 202; the record shows progress |

CLI: `haraka store retention [--dry-run]`, `haraka store export <login>` (haraka-suite).

## Public API

- `createRetention(options)` → `Retention` (`hold`, `attach`, `handle`, `run`, `start`, `stop`, `state`).
- Archive stores: `ArchiveStore`, `createFsArchive`, `createS3Archive` (over `haraka/blob-s3`'s client),
  `createMemoryArchive`; `segment`, `checkKey`, `readJson`, `writeJson`, `listAll`.
- Parts: `createHoldGuard`, `runRetention`, `exportAccount`, `createScheduler`, `createRetentionState`,
  `retentionHandler`, `policyFor`, `purgeOlder` comes from `haraka-suite/store`.
- `retentionConfigShape`, `RetentionConfig`; types `Policy`, `Hold`, `AuditEvent`, `ExportRecord`, `RunReport`.

## Configuration

`retention.ini`:

| Key | Default |
| --- | --- |
| `[main] enabled` | `false` |
| `[main] interval` | `24h` |
| `[archive] store` | `fs`; `s3` uses store.ini `[s3]` endpoint and credentials |
| `[archive] dir` | `store/archive` (fs, under the install root) |
| `[archive] bucket` | store.ini `[s3] bucket` (s3) |
| `[archive] prefix` | `retention/` (s3) |
| `[hold] refresh` | `10s`: a hold set on another node applies within this |
| `[tombstones] max_age` | `0s` (keep all) |

A cluster needs `store = s3` (or a directory every node shares).

## Metrics

`haraka_retention_messages_deleted_total`, `haraka_retention_deleted_bytes_total`,
`haraka_retention_messages_archived_total`, `haraka_retention_held_copies_total{kind}`,
`haraka_retention_tombstones_trimmed_total`, `haraka_retention_runs_total{mode,result}`,
`haraka_retention_exports_total{result}` (docs/METRICS.md).

## Depends on / used by

- Depends on: `haraka/core`, `haraka-suite/store`, `haraka-suite/groupware`, `haraka/blob-s3`, `@haraka/config`.
- Used by: `haraka-suite` (the `store` service).

## Tests

```sh
timeout 120 npm run test:file -- packages/services/retention/test/*.test.ts   # the S3 cases start adobe/s3mock (Docker)
```

`holdTests` and `groupwareHoldTests` in `conformance/store/hold-kit.ts` run the store side on every driver.

## Limits and gaps

- An overwrite (a PUT replacing a calendar object, a MOVE onto an existing name) is not a removal: a hold keeps no
  earlier version.
- An export cut off by a restart stays `running` with an `updatedAt` that stopped; start it again.
- Archived and exported files are not encrypted by this package; use the object store's encryption.
