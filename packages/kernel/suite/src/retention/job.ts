import type { AccountId, BlobId, Cancellable, Modseq } from 'haraka/core'
import type { FilesService, FilesToken } from '#files'
import type { SyncToken } from '#groupware'
import {
  type AccountStore,
  type ChangeOrigin,
  type GroupwareDriver,
  type MailboxInfo,
  type MailStoreDriver,
  type MessageMeta,
  purgeOlder,
  type StoreService,
} from '#store'
import { type ArchiveStore, listAll, segment, writeJson } from './archive.ts'
import { heldPrefix, type HoldGuard, readAll } from './hold.ts'
import { RUN_ITEMS, type Policy, type RunItem, type RunReport } from './model.ts'
import { type Owner, policyFor } from './resolve.ts'
import { type Checkpoints, newId, type RetentionState, stamp } from './state.ts'

const DAY_MS = 86_400_000
export const RETENTION_ORIGIN: ChangeOrigin = { protocol: 'admin', session: null }

export interface RetentionJobOptions {
  readonly store: StoreService
  /** Accounts and their change logs (tombstone trimming). */
  readonly driver: MailStoreDriver
  readonly groupware?: GroupwareDriver
  readonly files?: Pick<FilesService, 'accounts' | 'open' | 'trimTombstones'>
  readonly state: RetentionState
  readonly archive: ArchiveStore
  readonly holds: HoldGuard
  readonly owner: (account: AccountId, signal?: Cancellable) => Promise<Owner | null>
  /** Messages per commit. */
  readonly pageSize: number
  /** Change-log entries older than this are trimmed; 0 keeps them all. */
  readonly tombstoneMaxAgeMs: number
  readonly now: () => number
  readonly onDeleted?: (messages: number, bytes: number) => void
  readonly onArchived?: (messages: number) => void
  readonly onTrimmed?: (entries: number) => void
}

interface Tally {
  messages: number
  bytes: number
  archived: number
  held: number
  heldCopiesPurged: number
  tombstones: number
  items: RunItem[]
  errors: string[]
}

/** One archived message: its file and what the mailbox said about it. */
interface ManifestEntry {
  readonly file: string
  readonly policy: string
  readonly mailbox: string
  readonly specialUse: readonly string[]
  readonly uidValidity: number
  readonly uid: number
  readonly emailId: string | undefined
  readonly internalDate: number | undefined
  readonly saveDate: number | null | undefined
  readonly flags: readonly string[] | undefined
  readonly size: number | undefined
}

async function archivePage(
  store: AccountStore,
  archive: ArchiveStore,
  base: string,
  mailbox: MailboxInfo,
  policy: Policy,
  page: readonly MessageMeta[],
  manifest: ManifestEntry[],
  signal?: Cancellable,
) {
  for (const m of page) {
    const file = `${base}/${segment(mailbox.id)}/${mailbox.uidValidity}-${m.uid}.eml`
    const bytes = await readAll(
      await store.openPart({ blob: m.blob as BlobId, start: 0, end: m.size as number }, signal),
    )
    await archive.put(file, bytes, signal)
    manifest.push({
      file,
      policy: policy.id,
      mailbox: mailbox.name,
      specialUse: mailbox.specialUse,
      uidValidity: mailbox.uidValidity,
      uid: m.uid,
      emailId: m.emailId,
      internalDate: m.internalDate,
      saveDate: m.saveDate,
      flags: m.flags,
      size: m.size,
    })
  }
}

/**
 * Change-log checkpoints: where the log stood now is recorded, and the log is trimmed below the newest checkpoint
 * older than the bound. Changes then are kept at least `maxAge`, and a client that last synced before that does the
 * full resync RFC 7162 (§3.2.5.1, a VANISHED superset), RFC 8620 (`cannotCalculateChanges`) and RFC 6578 (an
 * invalid sync token) already define.
 */
function checkpoint<T extends { at: number }>(list: readonly T[], now: number, maxAge: number, entry: T) {
  const due = list.filter((c) => c.at <= now - maxAge).at(-1)
  return { due, kept: [...list.filter((c) => c.at > now - maxAge || c === due), entry] }
}

async function trimAccount(
  o: RetentionJobOptions,
  account: AccountId,
  groupware: GroupwareDriver | null,
  files: boolean,
  dryRun: boolean,
  t: Tally,
  signal?: Cancellable,
) {
  const now = o.now()
  const maxAge = o.tombstoneMaxAgeMs
  const saved = await o.state.checkpoints(account, signal)
  const d = await o.driver.open(account, signal)
  const next: { -readonly [K in keyof Checkpoints]: Checkpoints[K] } = { ...saved }
  try {
    const mail = checkpoint(saved.mail, now, maxAge, { at: now, modseq: String(await d.highestModseq(signal)) })
    if (mail.due && !dryRun) t.tombstones += await d.trimTombstones((BigInt(mail.due.modseq) + 1n) as Modseq, signal)
    next.mail = mail.kept
  } finally {
    await d.close()
  }
  if (groupware) {
    const g = await groupware.open(account, null, signal)
    const gw = checkpoint(saved.groupware, now, maxAge, { at: now, token: String(await g.token(signal)) })
    if (gw.due && !dryRun) t.tombstones += await g.trimTombstones((BigInt(gw.due.token) + 1n) as SyncToken, signal)
    next.groupware = gw.kept
  }
  if (files && o.files) {
    const token = await (await o.files.open(account, signal)).token(signal)
    const f = checkpoint(saved.files, now, maxAge, { at: now, token: String(token) })
    if (f.due && !dryRun)
      t.tombstones += await o.files.trimTombstones(account, (BigInt(f.due.token) + 1n) as FilesToken, signal)
    next.files = f.kept
  }
  if (!dryRun) await o.state.putCheckpoints(account, next, signal)
}

async function idSet(pages: AsyncIterable<readonly AccountId[]>): Promise<Set<AccountId>> {
  const ids = new Set<AccountId>()
  for await (const page of pages) for (const id of page) ids.add(id)
  return ids
}

async function purgeAccount(
  o: RetentionJobOptions,
  account: AccountId,
  policies: readonly Policy[],
  owner: Owner | null,
  run: { id: string; startedAt: number; dryRun: boolean },
  t: Tally,
  signal?: Cancellable,
) {
  const store = await o.store.open(account, signal)
  const base = `archive/${segment(account)}/${stamp(run.startedAt)}-${run.id}`
  const manifest: ManifestEntry[] = []
  try {
    for (const mailbox of await store.mailboxes(signal)) {
      const policy = mailbox.selectable ? policyFor(policies, owner, mailbox) : null
      if (!policy) continue
      const r = await purgeOlder(
        store,
        mailbox.id,
        run.startedAt - policy.days * DAY_MS,
        {
          origin: RETENTION_ORIGIN,
          pageSize: o.pageSize,
          dryRun: run.dryRun,
          ...(policy.archive
            ? { beforeExpunge: (page) => archivePage(store, o.archive, base, mailbox, policy, page, manifest, signal) }
            : {}),
        },
        signal,
      )
      if (!r.messages) continue
      t.messages += r.messages
      t.bytes += r.bytes
      if (t.items.length < RUN_ITEMS)
        t.items.push({ account, mailbox: mailbox.name, policy: policy.id, messages: r.messages, bytes: r.bytes })
      if (!run.dryRun) o.onDeleted?.(r.messages, r.bytes)
    }
  } finally {
    // what was archived before a failure is listed too
    if (manifest.length) {
      await writeJson(
        o.archive,
        `${base}/manifest.json`,
        { account, run: run.id, at: run.startedAt, messages: manifest },
        signal,
      )
      t.archived += manifest.length
      o.onArchived?.(manifest.length)
    }
    await store.close()
  }
}

/**
 * One retention run over every account: each mailbox's policy (`policyFor`) deletes what is older, archiving first
 * when the policy says so; an account on hold is skipped whole; the copies a released hold kept are deleted; with a
 * tombstone bound, change logs are trimmed. A failing account is reported and the run goes on.
 */
export async function runRetention(
  o: RetentionJobOptions,
  opts: {
    readonly trigger: RunReport['trigger']
    readonly dryRun: boolean
    readonly signal?: Cancellable
    readonly id?: string
    readonly startedAt?: number
  },
): Promise<RunReport> {
  const { dryRun, signal } = opts
  const run = { id: opts.id ?? newId(), startedAt: opts.startedAt ?? o.now(), dryRun }
  const t: Tally = {
    messages: 0,
    bytes: 0,
    archived: 0,
    held: 0,
    heldCopiesPurged: 0,
    tombstones: 0,
    items: [],
    errors: [],
  }
  const policies = await o.state.policies(signal)
  await o.holds.refresh(signal)
  // only accounts with groupware rows: opening another would seed its default calendars
  const withGroupware = o.tombstoneMaxAgeMs > 0 && o.groupware ? await idSet(o.groupware.accounts(signal)) : new Set()
  // likewise: opening the files of another account would seed its root and Trash
  const withFiles = o.tombstoneMaxAgeMs > 0 && o.files ? await idSet(o.files.accounts(signal)) : new Set()
  let accounts = 0
  for await (const page of o.driver.accounts(signal))
    for (const account of page) {
      accounts++
      try {
        const owner = await o.owner(account, signal)
        if ((await o.holds.on(account, signal)).length) t.held++
        else {
          if (policies.length) await purgeAccount(o, account, policies, owner, run, t, signal)
          const copies = await listAll(o.archive, heldPrefix(account), signal)
          const kept = copies.filter((k) => k.endsWith('.json')).length
          if (copies.length && !dryRun) {
            for (const key of copies) await o.archive.delete(key, signal)
            await o.state.audit(
              { at: o.now(), actor: 'retention', action: 'held-purge', target: account, detail: `${kept} copies` },
              signal,
            )
          }
          t.heldCopiesPurged += kept
        }
        if (o.tombstoneMaxAgeMs > 0)
          await trimAccount(
            o,
            account,
            withGroupware.has(account) ? (o.groupware as GroupwareDriver) : null,
            withFiles.has(account),
            dryRun,
            t,
            signal,
          )
      } catch (err) {
        signal?.throwIfAborted()
        t.errors.push(`${account}: ${(err as Error).message}`)
      }
    }
  o.onTrimmed?.(t.tombstones)
  const report: RunReport = { ...run, trigger: opts.trigger, finishedAt: o.now(), accounts, ...t }
  await o.state.putRun(report, signal)
  return report
}
