import fsp from 'node:fs/promises'
import path from 'node:path'
import { fromName, toName } from './names.ts'
import { copySqlite, isSqliteFile, isSqliteSidecar, sqliteProblems } from './sqlite.ts'
import type { BackupContext, BackupContributor, BackupSink, BackupSource } from './types.ts'

const gone = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** The regular files below `dir` (symlinks, sockets and excluded paths are left out), in no particular order. */
export async function listFiles(dir: string, sink: Pick<BackupSink, 'excluded'>): Promise<string[]> {
  const out: string[] = []
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
    if (gone(err)) return []
    throw err
  })
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (sink.excluded(full)) continue
    if (e.isDirectory()) for (const f of await listFiles(full, sink)) out.push(f)
    else if (e.isFile()) out.push(full)
  }
  return out
}

/** Copies one file: a SQLite database through the online backup API, anything else as it is. A file that vanishes is skipped. */
export async function backupFile(ctx: BackupContext, sink: BackupSink, file: string): Promise<void> {
  const name = toName(ctx.root, file)
  const stat = await fsp.stat(file).catch((err: unknown) => {
    if (gone(err)) return null
    throw err
  })
  if (!stat) return
  if (!(await isSqliteFile(file).catch(() => false))) {
    await sink.file(name, file, stat.mode & 0o777).catch((err: unknown) => {
      if (!gone(err)) throw err
    })
    return
  }
  const copy = path.join(sink.scratch, `${Buffer.from(name).toString('hex').slice(-64)}-${Date.now()}.sqlite`)
  try {
    await copySqlite(file, copy)
    await sink.file(name, copy, stat.mode & 0o777)
  } finally {
    await fsp.rm(copy, { force: true })
  }
}

/**
 * Every file below `dir`, the databases first: a queue's message bodies are written before the row that names them,
 * so bodies copied after the database are a superset of what its rows need.
 */
export async function backupTree(ctx: BackupContext, sink: BackupSink, dir: string): Promise<number> {
  const all = await listFiles(dir, sink)
  sink.exclude(dir)
  const present = new Set(all)
  const ownedElsewhere = (f: string) => {
    const base = f.replace(/-(wal|shm|journal)$/, '')
    return present.has(base) || sink.excluded(base)
  }
  const files = all.filter((f) => !(isSqliteSidecar(f) && ownedElsewhere(f)))
  const flags = await Promise.all(files.map((f) => isSqliteFile(f).catch(() => false)))
  const order = [...files.filter((_, i) => flags[i]), ...files.filter((_, i) => !flags[i])]
  for (const file of order) await backupFile(ctx, sink, file)
  return order.length
}

export interface TreeContributorOptions {
  readonly name: string
  readonly version?: number
  readonly phase: BackupContributor['phase']
  readonly covers?: readonly string[]
  readonly fallback?: boolean
  /** The directories and files this contributor owns, resolved from config; ones that do not exist are skipped. */
  paths(ctx: BackupContext): Promise<readonly string[]>
  /** Extra paths the generic file contributors must leave alone (a store's search index, its sockets). */
  exclude?(ctx: BackupContext): Promise<readonly string[]>
}

/** Restores what `backupTree` wrote: each file to the path its name gives, then checks every database among them. */
export async function restoreFiles(ctx: BackupContext, source: BackupSource): Promise<void> {
  for (const file of source.files()) await source.readFile(file.name, fromName(ctx.root, file.name))
}

export async function verifyFiles(ctx: BackupContext, source: BackupSource): Promise<string[]> {
  const problems: string[] = []
  for (const file of source.files()) {
    const target = fromName(ctx.root, file.name)
    const stat = await fsp.stat(target).catch(() => null)
    if (!stat) problems.push(`${file.name} is missing`)
    else if (stat.size !== file.size) problems.push(`${file.name} has ${stat.size} bytes, not ${file.size}`)
    else if (await isSqliteFile(target)) for (const p of sqliteProblems(target)) problems.push(`${file.name}: ${p}`)
  }
  return problems
}

/** A contributor for stores that are directories or files on disk. */
export function treeContributor(o: TreeContributorOptions): BackupContributor {
  const existing = async (ctx: BackupContext) => {
    const out: string[] = []
    for (const p of await o.paths(ctx))
      if (
        await fsp.stat(p).then(
          () => true,
          () => false,
        )
      )
        out.push(p)
    return out
  }
  return {
    name: o.name,
    version: o.version ?? 1,
    phase: o.phase,
    ...(o.fallback ? { fallback: true } : {}),
    covers: o.covers ?? [],
    targets: (ctx) => o.paths(ctx),
    async backup(ctx, sink) {
      for (const p of (await o.exclude?.(ctx)) ?? []) sink.exclude(p)
      for (const p of await existing(ctx)) {
        if ((await fsp.stat(p)).isDirectory()) await backupTree(ctx, sink, p)
        else {
          sink.exclude(p)
          await backupFile(ctx, sink, p)
        }
      }
    },
    restore: (ctx, source) => restoreFiles(ctx, source),
    verify: (ctx, source) => verifyFiles(ctx, source),
  }
}
