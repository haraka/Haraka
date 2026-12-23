import fsp from 'node:fs/promises'
import { backup, DatabaseSync } from 'node:sqlite'

const MAGIC = Buffer.from('SQLite format 3\0')

export async function isSqliteFile(file: string): Promise<boolean> {
  const handle = await fsp.open(file, 'r')
  try {
    const head = Buffer.alloc(MAGIC.length)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    return bytesRead === head.length && head.equals(MAGIC)
  } finally {
    await handle.close()
  }
}

/** The sidecars a live SQLite database keeps: a copy of the database has none, and copying them would corrupt it. */
export const isSqliteSidecar = (name: string): boolean => /-(wal|shm|journal)$/.test(name)

/** `PRAGMA integrity_check` of `file`; the problems it reports, none when it says ok. */
export function sqliteProblems(file: string): string[] {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file)
    const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]
    return rows.map((r) => r.integrity_check).filter((line) => line !== 'ok')
  } catch (err) {
    // damage that stops the check itself is damage
    return [(err as Error).message]
  } finally {
    db?.close()
  }
}

/**
 * A consistent copy of a database that may be in use, by SQLite's online backup API in one step: the copy is a
 * snapshot, and a writer in another process cannot restart it. Copying the file with `cp` could take half a
 * transaction.
 */
export async function copySqlite(source: string, target: string): Promise<void> {
  const db = new DatabaseSync(source, { readOnly: true, timeout: 30_000 })
  try {
    await backup(db, target, { rate: 2 ** 30 })
  } finally {
    db.close()
  }
  const problems = sqliteProblems(target)
  await Promise.all([fsp.rm(`${target}-wal`, { force: true }), fsp.rm(`${target}-shm`, { force: true })])
  if (problems.length) throw new Error(`the copy of ${source} is damaged: ${problems.slice(0, 3).join('; ')}`)
}
