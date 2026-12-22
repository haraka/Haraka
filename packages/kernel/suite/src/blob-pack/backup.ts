import fsp from 'node:fs/promises'
import path from 'node:path'
import { type BackupContext, type BackupContributor, fromName, toName } from 'haraka/backup'
import { storeSettings } from '../backup/settings.ts'

const AREA = 'blobs-pack'
const SEGMENT = /(^|\/)segments\/\d+\.seg$/

async function segments(dir: string, prefix = ''): Promise<{ rel: string; abs: string }[]> {
  const entries = await fsp.readdir(path.join(dir, prefix), { withFileTypes: true }).catch(() => [])
  const out: { rel: string; abs: string }[] = []
  for (const e of entries) {
    const rel = `${prefix}${e.name}`
    // the index is rebuilt from the segments, and spools and moved-aside indexes are not data
    if (e.isDirectory() && e.name !== 'tmp' && !e.name.includes('.broken-'))
      for (const s of await segments(dir, `${rel}/`)) out.push(s)
    else if (e.isFile() && SEGMENT.test(rel)) out.push({ rel, abs: path.join(dir, rel) })
  }
  return out
}

async function packDir(ctx: BackupContext): Promise<string | null> {
  const cfg = await storeSettings(ctx.config)
  return cfg.main.blob === 'pack' ? path.resolve(ctx.root, cfg.pack.dir) : null
}

const packDirsOf = (dir: string, names: readonly string[]) => [
  ...new Set(names.map((n) => path.join(dir, n.split('/').slice(0, -2).join('/')))),
]

/**
 * The blob pack: its segment files, copied after the databases, into an area every set shares. Sealed segments never
 * change, so one already at the destination is not sent again; the segment a store process is still appending to
 * grows, and is sent again when its size differs. Compaction, which a garbage collection starts and which runs on
 * after the collection ends, copies live records into new segments and then deletes the old ones, so the list is
 * read again until a pass finds no segment it has not copied. The index (`index.sqlite`) is not copied: the restore
 * rebuilds it from the segments.
 */
export const blobPackBackup: BackupContributor = {
  name: 'blob-pack',
  version: 1,
  phase: 'blob',
  covers: ['store.blob:pack'],
  async targets(ctx) {
    const dir = await packDir(ctx)
    return dir ? [dir] : []
  },
  async backup(ctx, sink) {
    const dir = await packDir(ctx)
    if (!dir) return
    sink.exclude(dir)
    sink.note('dir', toName(ctx.root, dir))
    const copied = new Set<string>()
    for (;;) {
      const todo = (await segments(dir)).filter((s) => !copied.has(s.rel))
      if (todo.length === 0) return
      for (const s of todo) {
        copied.add(s.rel)
        await sink.shared(AREA, s.rel, s.abs).catch((err: unknown) => {
          // compacted away since the listing: its live records are in a segment the next pass finds
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        })
      }
    }
  },
  async restore(ctx, source) {
    if (typeof source.notes.dir !== 'string') return
    const dir = fromName(ctx.root, source.notes.dir)
    await fsp.mkdir(dir, { recursive: true, mode: 0o750 })
    const names = source.shared().map((s) => s.name)
    for (const name of names) await source.readShared(AREA, name, path.join(dir, name))
    const { createPackBlobStore } = await import('./store.ts')
    for (const pack of packDirsOf(dir, names)) await (await createPackBlobStore({ dir: pack })).close()
  },
  async verify(ctx, source) {
    if (typeof source.notes.dir !== 'string') return []
    const dir = fromName(ctx.root, source.notes.dir)
    const { createPackBlobStore } = await import('./store.ts')
    const problems: string[] = []
    for (const pack of packDirsOf(
      dir,
      source.shared().map((s) => s.name),
    )) {
      const store = await createPackBlobStore({ dir: pack })
      try {
        for (const p of (await store.verify()).problems) problems.push(`${p.code}: ${p.detail}`)
      } finally {
        await store.close()
      }
    }
    return problems
  },
}
