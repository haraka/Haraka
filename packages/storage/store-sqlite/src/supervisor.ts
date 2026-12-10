import { type ChildProcess, fork } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { SQLITE_CAPABILITIES } from './driver.ts'
import type { StorePackOptions } from './process.ts'
import { createStoreClient, type StoreClient } from './rpc.ts'

const PROCESS = path.join(import.meta.dirname, `process${path.extname(import.meta.filename)}`)

export interface StoreProcessesOptions {
  readonly dir: string
  readonly socketDir: string
  /** 08 §11 open item 2: the default is the operator's (store.ini `processes.count`). */
  readonly count: number
  readonly groupCommitMs?: number
  readonly pageSize?: number
  /** See `SqliteDriverOptions.fullfsync`. */
  readonly fullfsync?: boolean
  /** See `SqliteDriverOptions.fsync`. */
  readonly fsync?: boolean
  /** Exclusive blob-pack shard `<pack.dir>/shard-<i>/` inside each store process. */
  readonly pack?: StorePackOptions
  /** store.ini `max_message_size`; see `ServeDriverOptions.maxMessageSize`. */
  readonly maxMessageSize?: number
  /** Restart a store process that died (default true). */
  readonly restart?: boolean
}

export interface StoreProcesses {
  readonly sockets: readonly string[]
  /** The live child for each shard. */
  children(): readonly ChildProcess[]
  /** A client driver for this process; protocol processes make their own with `createStoreClient`. */
  client(): StoreClient
  /** Resolves when every shard has a ready process again (after a crash). */
  ready(): Promise<void>
  close(): Promise<void>
}

/** The socket of each shard: what a client in another process (a worker of the server's supervisor) connects to. */
export const storeSockets = (socketDir: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => path.join(socketDir, `store-${i}.sock`))

/** Forks and supervises the store processes; a dead one is restarted on the same socket. */
export async function startStoreProcesses(o: StoreProcessesOptions): Promise<StoreProcesses> {
  fs.mkdirSync(o.socketDir, { recursive: true, mode: 0o700 })
  const sockets = storeSockets(o.socketDir, o.count)
  const children: ChildProcess[] = []
  const starting: Promise<void>[] = []
  let closing = false

  const spawn = (i: number): Promise<void> => {
    const args = ['--dir', o.dir, '--socket', sockets[i] as string, '--index', `${i}`, '--count', `${o.count}`]
    if (o.groupCommitMs !== undefined) args.push('--group-commit-ms', `${o.groupCommitMs}`)
    if (o.pageSize !== undefined) args.push('--page-size', `${o.pageSize}`)
    if (o.fullfsync) args.push('--fullfsync')
    if (o.fsync === false) args.push('--no-fsync')
    if (o.maxMessageSize !== undefined) args.push('--max-message-size', `${o.maxMessageSize}`)
    if (o.pack) {
      args.push('--pack-dir', o.pack.dir)
      if (o.pack.segmentBytes !== undefined) args.push('--pack-segment-bytes', `${o.pack.segmentBytes}`)
      if (o.pack.spoolBytes !== undefined) args.push('--pack-spool-bytes', `${o.pack.spoolBytes}`)
      if (o.pack.batchBytes !== undefined) args.push('--pack-batch-bytes', `${o.pack.batchBytes}`)
      if (o.pack.compactBelow !== undefined) args.push('--pack-compact-below', `${o.pack.compactBelow}`)
    }
    const child = fork(PROCESS, args, { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    children[i] = child
    let up = false
    const ready = new Promise<void>((resolve, reject) => {
      child.once('message', () => {
        up = true
        resolve()
      })
      child.once('exit', (code, signal) =>
        reject(new Error(`store process ${i} exited (${code ?? signal}) before ready`)),
      )
    })
    // only a process that came up is restarted: one that cannot start would crash-loop
    child.once('exit', () => {
      if (!up || closing || o.restart === false) return
      starting[i] = spawn(i).catch(() => undefined)
    })
    starting[i] = ready
    return ready
  }

  await Promise.all(sockets.map((_, i) => spawn(i)))
  return {
    sockets,
    children: () => children,
    client: () => createStoreClient({ sockets, capabilities: SQLITE_CAPABILITIES, blobs: o.pack !== undefined }),
    ready: async () => void (await Promise.all(starting)),
    async close() {
      closing = true
      await Promise.all(
        children.map(
          (c) =>
            new Promise<void>((resolve) => {
              if (c.exitCode !== null || c.signalCode !== null) return resolve()
              c.once('exit', () => resolve())
              c.kill('SIGTERM')
            }),
        ),
      )
    },
  }
}
