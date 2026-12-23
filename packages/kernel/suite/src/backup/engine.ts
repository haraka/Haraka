import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  type BackupContext,
  type BackupContributor,
  type BackupFileInfo,
  type BackupSharedInfo,
  type BackupSink,
  type BackupSource,
  fromName,
  inRunOrder,
  toName,
} from 'haraka/backup'
import type { Cancellable, JsonValue, Logger } from 'haraka/core'
import type { Dest } from './dest.ts'
import { pinGc } from './lock.ts'

const MANIFEST = 'manifest.json'
const LATEST = 'latest.txt'
const DAILY = 'daily/'
const DATE = /^\d{4}-\d{2}-\d{2}$/
const AREA = /^[A-Za-z0-9._-]+$/

export class BackupError extends Error {
  override readonly name = 'BackupError'
}

interface ManifestContributor {
  readonly name: string
  readonly version: number
  readonly phase: BackupContributor['phase']
  readonly targets: readonly string[]
  readonly files: readonly BackupFileInfo[]
  readonly shared: readonly BackupSharedInfo[]
  readonly notes: Readonly<Record<string, JsonValue>>
}

export interface Manifest {
  readonly format: 1
  readonly date: string
  readonly startedAt: string
  readonly finishedAt: string
  /** Drivers the operator backs up another way (`[backup] skip`). */
  readonly skipped: readonly string[]
  readonly contributors: readonly ManifestContributor[]
}

export interface BackupSummary {
  readonly date: string
  readonly contributors: readonly { readonly name: string; readonly files: number; readonly shared: number }[]
  readonly bytesCopied: number
  readonly sharedCopied: number
  readonly sharedSkipped: number
  readonly skipped: readonly string[]
  readonly pruned: readonly string[]
}

export interface BackupRun {
  readonly root: string
  readonly context: Pick<BackupContext, 'config' | 'log'>
  readonly dest: Dest
  readonly contributors: readonly BackupContributor[]
  /** The drivers the config selects (`store.driver:postgres`): each needs a contributor that covers it, or a skip. */
  readonly drivers: readonly string[]
  readonly skip: readonly string[]
  /** Daily sets to keep; 0 or null keeps all. */
  readonly keep: number | null
  readonly now?: () => number
  readonly signal?: Cancellable
  readonly log: Logger
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const driverName = (driver: string) => driver.slice(driver.indexOf(':') + 1)

/** The configured drivers no contributor covers and no skip names. */
export function uncovered(
  drivers: readonly string[],
  contributors: readonly BackupContributor[],
  skip: readonly string[],
): string[] {
  const covered = new Set(contributors.flatMap((c) => c.covers))
  return drivers.filter((d) => !covered.has(d) && !skip.includes(d) && !skip.includes(driverName(d)))
}

function checkName(name: string): string {
  if (name === '' || name.startsWith('/') || name.split('/').some((s) => s === '' || s === '.' || s === '..'))
    throw new BackupError(`invalid backup name ${JSON.stringify(name)}`)
  return name
}

const keyOf = (date: string, contributor: string, name: string) => `${DAILY}${date}/${contributor}/${name}`

/**
 * What a run puts at `manifest.json` before it writes anything: the set is incomplete until the real manifest replaces
 * it. A real manifest lists contributors, so it is always larger; listing the destination tells them apart without a read.
 */
const INCOMPLETE = `${JSON.stringify({ format: 1, incomplete: true })}\n`

async function readManifest(dest: Dest, date: string, signal?: Cancellable): Promise<Manifest | null> {
  const bytes = await dest.getBytes(`${DAILY}${date}/${MANIFEST}`, signal)
  const manifest = bytes && (JSON.parse(Buffer.from(bytes).toString('utf8')) as Partial<Manifest>)
  return manifest && Array.isArray(manifest.contributors) && manifest.contributors.length > 0
    ? (manifest as Manifest)
    : null
}

export interface BackupSet {
  readonly date: string
  /** The manifest of a finished run is there. */
  readonly complete: boolean
  /** The newest complete set: what `latest.txt` names. */
  readonly latest: boolean
}

/** The dated sets of `dest`, oldest first, from a listing alone (a destination may refuse reads). */
export async function listSets(dest: Dest, signal?: Cancellable): Promise<BackupSet[]> {
  const dates = new Map<string, boolean>()
  for (const [key, size] of await dest.list(DAILY, signal)) {
    const [date, ...rest] = key.slice(DAILY.length).split('/')
    if (date === undefined || !DATE.test(date)) continue
    dates.set(date, (dates.get(date) ?? false) || (rest.join('/') === MANIFEST && size > INCOMPLETE.length))
  }
  const sets = [...dates].sort(([a], [b]) => a.localeCompare(b))
  const newest = sets.filter(([, complete]) => complete).at(-1)?.[0]
  return sets.map(([date, complete]) => ({ date, complete, latest: date === newest }))
}

/** The date `latest.txt` names; null when it is absent or empty. */
async function readLatest(dest: Dest, signal?: Cancellable): Promise<string | null> {
  const bytes = await dest.getBytes(LATEST, signal)
  const text = bytes === null ? '' : Buffer.from(bytes).toString('utf8').trim()
  return DATE.test(text) ? text : null
}

/** Deletes the complete sets beyond the newest `keep`, and incomplete ones older than the oldest kept. */
async function prune(dest: Dest, keep: number, today: string, signal?: Cancellable): Promise<string[]> {
  const sets = (await listSets(dest, signal)).filter((s) => s.date !== today)
  const kept = keep > 1 ? sets.filter((s) => s.complete).slice(-(keep - 1)) : []
  const oldest = kept[0]?.date ?? today
  const doomed = sets.filter((s) => s.date < oldest && !kept.includes(s))
  for (const set of doomed)
    for (const key of (await dest.list(`${DAILY}${set.date}/`, signal)).keys()) await dest.delete(key, signal)
  return doomed.map((s) => s.date)
}

class Excluded {
  readonly #paths = new Set<string>()
  add(p: string) {
    this.#paths.add(path.resolve(p))
  }
  has(p: string): boolean {
    const target = path.resolve(p)
    for (const e of this.#paths) {
      const rel = path.relative(e, target)
      if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true
    }
    return false
  }
}

const emptyOrAbsent = async (p: string): Promise<boolean> => {
  const stat = await fsp.stat(p).catch(() => null)
  if (!stat) return true
  return stat.isDirectory() && (await fsp.readdir(p)).length === 0
}

/** One backup run now (see `BackupContributor`). Throws `BackupError` before copying anything when a driver has no contributor. */
export async function runBackup(run: BackupRun): Promise<BackupSummary> {
  const now = run.now ?? Date.now
  const { dest, root, log } = run
  const missing = uncovered(run.drivers, run.contributors, run.skip)
  if (missing[0] !== undefined) {
    const name = driverName(missing[0])
    throw new BackupError(
      `${name} has no backup contributor: install or enable one, or back it up yourself and set [backup] skip = ${name}`,
    )
  }
  const ordered = inRunOrder(run.contributors)
  if (path.isAbsolute(dest.location))
    for (const c of ordered)
      for (const target of await c.targets({ root, config: run.context.config, log })) {
        const rel = path.relative(target, dest.location)
        if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)))
          throw new BackupError(`the destination ${dest.location} is inside ${target}, which is backed up`)
      }
  const startedAt = now()
  const date = dayOf(startedAt)
  const scratch = await dest.scratch()
  const excluded = new Excluded()
  const entries: ManifestContributor[] = []
  const totals = { bytes: 0, copied: 0, skipped: 0 }
  const ctx: BackupContext = { root, config: run.context.config, log }
  let unpin: (() => Promise<void>) | null = null
  const lastPinned = ordered.findLastIndex((c) => c.phase !== 'file')
  try {
    // The run only lists and puts: the role of a server may be unable to read or delete. A finished set of today is
    // replaced: `latest.txt` first leaves it (an empty file when there is no earlier set), then its manifest becomes
    // the incomplete marker, so a restore never reads a set while it is rewritten. Objects of the earlier run that this
    // run does not overwrite stay; nothing reads them, as a restore reads what the manifest names.
    const complete = (await listSets(dest, run.signal)).filter((s) => s.complete)
    if (complete.at(-1)?.date === date)
      await dest.putBytes(LATEST, Buffer.from(complete.at(-2) ? `${complete.at(-2)?.date}\n` : ''), run.signal)
    await dest.putBytes(`${DAILY}${date}/${MANIFEST}`, Buffer.from(INCOMPLETE), run.signal)

    for (const [index, c] of ordered.entries()) {
      if (index === 0 && lastPinned >= 0)
        unpin = await pinGc(root, {
          onWait: (m) => log.info(`backup: ${m}`),
          ...(run.signal ? { signal: run.signal } : {}),
        })
      const files: BackupFileInfo[] = []
      const shared: BackupSharedInfo[] = []
      const notes: Record<string, JsonValue> = {}
      const known = new Map<string, Map<string, number>>()
      const sink: BackupSink = {
        scratch: scratch.dir,
        async file(name, source, mode) {
          const stat = await fsp.stat(source)
          const size = stat.size
          await dest.putFile(keyOf(date, c.name, checkName(name)), source, size, run.signal)
          files.push({ name, size, mode: mode ?? stat.mode & 0o777 })
          totals.bytes += size
        },
        async shared(area, name, source) {
          if (!AREA.test(area)) throw new BackupError(`invalid backup area ${JSON.stringify(area)}`)
          checkName(name)
          let held = known.get(area)
          if (!held) {
            held = new Map(
              [...(await dest.list(`${area}/`, run.signal)).entries()].map(([k, v]) => [k.slice(area.length + 1), v]),
            )
            known.set(area, held)
          }
          const size = (await fsp.stat(source)).size
          if (held.get(name) === size) {
            shared.push({ area, name, size })
            totals.skipped++
            return 'skipped'
          }
          await dest.putFile(`${area}/${name}`, source, size, run.signal)
          shared.push({ area, name, size })
          held.set(name, size)
          totals.bytes += size
          totals.copied++
          return 'copied'
        },
        note(key, value) {
          notes[key] = value
        },
        exclude: (p) => excluded.add(p),
        excluded: (p) => excluded.has(p),
      }
      try {
        await c.backup(ctx, sink, run.signal ?? new AbortController().signal)
      } catch (err) {
        throw new BackupError(`${c.name}: ${(err as Error).message}`, { cause: err })
      }
      entries.push({
        name: c.name,
        version: c.version,
        phase: c.phase,
        targets: (await c.targets(ctx)).map((t) => toName(root, t)),
        files,
        shared,
        notes,
      })
      if (index === lastPinned) await unpin?.()
      if (index === lastPinned) unpin = null
    }
    await unpin?.()
    unpin = null

    await verifySizes(dest, date, entries, run.signal)
    const manifest: Manifest = {
      format: 1,
      date,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date(now()).toISOString(),
      skipped: run.skip,
      contributors: entries,
    }
    await dest.putBytes(
      `${DAILY}${date}/${MANIFEST}`,
      Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`),
      run.signal,
    )
    await dest.putBytes(LATEST, Buffer.from(`${date}\n`), run.signal)
    const pruned = run.keep ? await pruneAfter(dest, run.keep, date, run.signal) : []
    return {
      date,
      contributors: entries.map((e) => ({ name: e.name, files: e.files.length, shared: e.shared.length })),
      bytesCopied: totals.bytes,
      sharedCopied: totals.copied,
      sharedSkipped: totals.skipped,
      skipped: run.skip,
      pruned,
    }
  } finally {
    await unpin?.()
    await scratch.remove()
  }
}

/** Prune, after `latest.txt` landed: a destination that refuses deletes fails the run, and says what to do. */
async function pruneAfter(dest: Dest, keep: number, date: string, signal?: Cancellable): Promise<string[]> {
  try {
    return await prune(dest, keep, date, signal)
  } catch (err) {
    throw new BackupError(
      `the backup ${date} is complete, but the old sets could not be deleted: ${(err as Error).message}. ` +
        'A destination that refuses deletes needs [backup] keep = 0 and a lifecycle rule on daily/ that expires old sets',
      { cause: err },
    )
  }
}

/** The destination holds every object of the run at the size the run recorded. */
async function verifySizes(dest: Dest, date: string, entries: readonly ManifestContributor[], signal?: Cancellable) {
  const held = await dest.list(`${DAILY}${date}/`, signal)
  const problems: string[] = []
  for (const e of entries)
    for (const f of e.files) {
      const size = held.get(keyOf(date, e.name, f.name).slice(0))
      if (size !== f.size)
        problems.push(`${e.name}/${f.name}: ${size ?? 'missing'} bytes at the destination, ${f.size} sent`)
    }
  for (const area of new Set(entries.flatMap((e) => e.shared.map((s) => s.area)))) {
    const there = await dest.list(`${area}/`, signal)
    for (const e of entries)
      for (const s of e.shared.filter((x) => x.area === area)) {
        const size = there.get(`${area}/${s.name}`)
        if (size === undefined || size < s.size)
          problems.push(`${area}/${s.name}: ${size ?? 'missing'} bytes at the destination, ${s.size} sent`)
      }
  }
  if (problems.length)
    throw new BackupError(`the destination does not hold what was sent: ${problems.slice(0, 5).join('; ')}`)
}

/**
 * Downloads the config files of a set into `dir/config`, so a restore into an empty install can read the config it is
 * about to restore (which plugins are installed, with their settings). Null when the set has no config.
 */
export async function stageConfig(
  dest: Dest,
  set: string | undefined,
  dir: string,
  signal?: Cancellable,
): Promise<string | null> {
  const date = set ?? (await readLatest(dest, signal))
  const manifest = date === null || !DATE.test(date) ? null : await readManifest(dest, date, signal)
  const config = manifest?.contributors.find((c) => c.name === 'config')
  if (!manifest || !config) return null
  for (const f of config.files)
    await dest.getFile(keyOf(manifest.date, 'config', f.name), path.join(dir, f.name), 0o600, signal)
  return path.join(dir, 'config')
}

export interface RestoreRun {
  readonly root: string
  readonly context: Pick<BackupContext, 'config' | 'log'>
  readonly dest: Dest
  readonly contributors: readonly BackupContributor[]
  /** A date; default the one `latest.txt` names. */
  readonly set?: string
  /** Plugins of the set's config that could not be loaded: named when a contributor of the set is missing. */
  readonly unavailable?: readonly string[]
  readonly signal?: Cancellable
  readonly log: Logger
}

export interface RestoreSummary {
  readonly date: string
  readonly contributors: readonly { readonly name: string; readonly files: number; readonly shared: number }[]
  readonly problems: readonly string[]
}

/** Restores a complete set into an empty install; refuses (changing nothing) when a target is not empty. */
export async function runRestore(run: RestoreRun): Promise<RestoreSummary> {
  const { dest, root, log } = run
  const date = run.set ?? (await readLatest(dest, run.signal))
  if (date === null) throw new BackupError(`${dest.location} holds no completed backup (no latest.txt)`)
  if (!DATE.test(date)) throw new BackupError(`${date} is not a set date (YYYY-MM-DD)`)
  const manifest = await readManifest(dest, date, run.signal)
  if (!manifest) throw new BackupError(`the set ${date} is missing or did not finish (no manifest.json)`)
  const byName = new Map(run.contributors.map((c) => [c.name, c]))
  for (const m of manifest.contributors) {
    const installed = byName.get(m.name)
    if (!installed)
      throw new BackupError(
        `the set needs the backup contributor ${m.name}, which is not installed` +
          (run.unavailable?.length
            ? `; it probably comes from a plugin in the set's config/plugins that could not be loaded (${run.unavailable.join(', ')}): install it`
            : '; install the package or plugin that provides it'),
      )
    if (installed.version < m.version)
      throw new BackupError(
        `the set was written by ${m.name} version ${m.version}; this install has version ${installed.version}`,
      )
  }
  const busy: string[] = []
  for (const m of manifest.contributors)
    for (const t of m.targets) {
      const target = fromName(root, t)
      if (!(await emptyOrAbsent(target))) busy.push(target)
    }
  if (busy.length)
    throw new BackupError(
      `not restoring: ${[...new Set(busy)].join(', ')} ${busy.length === 1 ? 'is' : 'are'} not empty`,
    )

  const ctx: BackupContext = { root, config: run.context.config, log }
  const signal = run.signal ?? new AbortController().signal
  const sources = new Map<string, BackupSource>()
  for (const m of manifest.contributors) {
    const source: BackupSource = {
      notes: m.notes,
      files: () => m.files,
      shared: () => m.shared,
      async readFile(name, target) {
        const file = m.files.find((f) => f.name === name)
        if (!file) throw new BackupError(`${m.name} has no file ${name}`)
        const size = await dest.getFile(keyOf(date, m.name, name), target, file.mode, signal)
        if (size !== file.size) throw new BackupError(`${m.name}/${name}: ${size} bytes, expected ${file.size}`)
      },
      async readShared(area, name, target) {
        const entry = m.shared.find((s) => s.area === area && s.name === name)
        if (!entry) throw new BackupError(`${m.name} has no shared file ${area}/${name}`)
        const size = await dest.getFile(`${area}/${name}`, target, 0o640, signal)
        if (size < entry.size) throw new BackupError(`${area}/${name}: ${size} bytes, expected ${entry.size}`)
      },
    }
    sources.set(m.name, source)
  }
  const ordered = inRunOrder(manifest.contributors.map((m) => byName.get(m.name) as BackupContributor))
  for (const c of ordered) {
    try {
      await c.restore(ctx, sources.get(c.name) as BackupSource, signal)
    } catch (err) {
      throw new BackupError(`restoring ${c.name} failed (the install is partly restored): ${(err as Error).message}`, {
        cause: err,
      })
    }
  }
  const problems: string[] = []
  for (const c of ordered)
    for (const p of await c.verify(ctx, sources.get(c.name) as BackupSource, signal)) problems.push(`${c.name}: ${p}`)
  return {
    date,
    contributors: manifest.contributors.map((m) => ({ name: m.name, files: m.files.length, shared: m.shared.length })),
    problems,
  }
}
