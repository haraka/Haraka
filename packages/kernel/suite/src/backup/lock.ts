import { randomBytes } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

/**
 * The files that keep the blob garbage collection out of a backup's window, between its database copies and the end
 * of its blob copies. Every process of an install (the server's jobs, `haraka store gc` through the server, `haraka
 * backup`) looks in `<root>/.backup-lock`. Each side creates its marker, then looks for the other's: whichever
 * creates second sees the first, so they never both proceed. A marker is kept fresh by touching it; one nobody
 * touched for `STALE_MS` belongs to a process that died.
 */
const BACKUP = 'backup'
const GC_PREFIX = 'gc-'
const BEAT_MS = 10_000
export const STALE_MS = 120_000
const POLL_MS = 500

export const lockDirOf = (root: string): string => path.join(root, '.backup-lock')

async function fresh(file: string, now: number): Promise<boolean> {
  const stat = await fsp.stat(file).catch(() => null)
  return stat !== null && now - stat.mtimeMs < STALE_MS
}

async function create(file: string, note: object): Promise<boolean> {
  try {
    await fsp.writeFile(file, JSON.stringify({ pid: process.pid, ...note }), { flag: 'wx', mode: 0o600 })
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
  }
}

/** Keeps `file` fresh until the returned step runs, which also removes it. */
function hold(file: string): () => Promise<void> {
  const timer = setInterval(() => void fsp.utimes(file, new Date(), new Date()).catch(() => undefined), BEAT_MS)
  timer.unref()
  return async () => {
    clearInterval(timer)
    await fsp.rm(file, { force: true })
  }
}

async function runningGcs(dir: string, now: number): Promise<string[]> {
  const names = (await fsp.readdir(dir)).filter((n) => n.startsWith(GC_PREFIX))
  const live: string[] = []
  for (const n of names) {
    if (await fresh(path.join(dir, n), now)) live.push(n)
    else await fsp.rm(path.join(dir, n), { force: true })
  }
  return live
}

export interface BackupLockOptions {
  readonly now?: () => number
  /** Longest wait for a running GC to end. */
  readonly waitMs?: number
  readonly signal?: AbortSignal
  readonly onWait?: (what: string) => void
}

/**
 * Pins the garbage collection for a backup: resolves once none is running and none can start. Throws when another
 * backup holds the pin, or a GC outlasts `waitMs`.
 */
export async function pinGc(root: string, o: BackupLockOptions = {}): Promise<() => Promise<void>> {
  const now = o.now ?? Date.now
  const dir = lockDirOf(root)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const pin = path.join(dir, BACKUP)
  if (!(await create(pin, { since: now() }))) {
    if (await fresh(pin, now())) throw new Error('another backup is running (or died less than two minutes ago)')
    await fsp.rm(pin, { force: true })
    if (!(await create(pin, { since: now() }))) throw new Error('another backup is running')
  }
  const release = hold(pin)
  try {
    const deadline = now() + (o.waitMs ?? 30 * 60_000)
    let waited = false
    while ((await runningGcs(dir, now())).length > 0) {
      if (now() > deadline) throw new Error('a blob garbage collection is still running: backup stopped waiting for it')
      if (!waited) o.onWait?.('a blob garbage collection is running; waiting for it to end')
      waited = true
      await sleep(POLL_MS, undefined, o.signal ? { signal: o.signal } : {})
    }
    return release
  } catch (err) {
    await release()
    throw err
  }
}

/**
 * The garbage collection's side: the step that ends the run, or null while a backup holds the pin (the GC must not
 * run then; its next tick tries again).
 */
export async function enterGc(root: string, now: () => number = Date.now): Promise<(() => Promise<void>) | null> {
  const dir = lockDirOf(root)
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  const marker = path.join(dir, `${GC_PREFIX}${randomBytes(6).toString('hex')}`)
  await create(marker, { since: now() })
  const release = hold(marker)
  if (await fresh(path.join(dir, BACKUP), now())) {
    await release()
    return null
  }
  return release
}
