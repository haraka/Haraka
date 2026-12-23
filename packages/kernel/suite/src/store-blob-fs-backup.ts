import fsp from 'node:fs/promises'
import path from 'node:path'
import { type BackupContext, type BackupContributor, fromName, toName } from 'haraka/backup'
import { storeSettings } from './backup/settings.ts'

const AREA = 'blobs'
const HASH = /^[0-9a-f]{64}$/

async function fsDir(ctx: BackupContext): Promise<string | null> {
  const cfg = await storeSettings(ctx.config)
  return cfg.main.blob === 'fs' ? path.resolve(ctx.root, cfg.fs.dir) : null
}

/** The blob files of the fs store (`<dir>/<ab>/<sha256>`). Content-addressed and never rewritten: each is sent once. */
export const blobFsBackup: BackupContributor = {
  name: 'blob-fs',
  version: 1,
  phase: 'blob',
  covers: ['store.blob:fs'],
  async targets(ctx) {
    const dir = await fsDir(ctx)
    return dir ? [dir] : []
  },
  async backup(ctx, sink) {
    const dir = await fsDir(ctx)
    if (!dir) return
    sink.exclude(dir)
    sink.note('dir', toName(ctx.root, dir))
    for (const shard of await fsp.readdir(dir).catch(() => [])) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue
      for (const name of await fsp.readdir(path.join(dir, shard))) {
        if (!HASH.test(name)) continue
        await sink.shared(AREA, `${shard}/${name}`, path.join(dir, shard, name)).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        })
      }
    }
  },
  async restore(ctx, source) {
    if (typeof source.notes.dir !== 'string') return
    const dir = fromName(ctx.root, source.notes.dir)
    await fsp.mkdir(dir, { recursive: true, mode: 0o750 })
    for (const s of source.shared()) await source.readShared(AREA, s.name, path.join(dir, s.name))
  },
  async verify(ctx, source) {
    if (typeof source.notes.dir !== 'string') return []
    const dir = fromName(ctx.root, source.notes.dir)
    const problems: string[] = []
    for (const s of source.shared()) {
      const stat = await fsp.stat(path.join(dir, s.name)).catch(() => null)
      if (!stat) problems.push(`${s.name} is missing`)
      else if (stat.size < s.size) problems.push(`${s.name} has ${stat.size} bytes, not ${s.size}`)
    }
    return problems
  },
}
