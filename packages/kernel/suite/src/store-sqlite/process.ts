import type net from 'node:net'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createPackBlobStore, type PackBlobStoreOptions } from '#blob-pack'
import { createSqliteDriver } from './driver.ts'
import { serveDriver, shardOf } from './rpc.ts'

export type StorePackOptions = Pick<
  PackBlobStoreOptions,
  'dir' | 'segmentBytes' | 'spoolBytes' | 'batchBytes' | 'compactBelow' | 'pageSize'
>

export interface StoreProcessOptions {
  readonly dir: string
  readonly socket: string
  readonly index: number
  readonly count: number
  readonly groupCommitMs?: number
  readonly pageSize?: number
  readonly fullfsync?: boolean
  readonly fsync?: boolean
  /** Exclusive blob-pack shard `<pack.dir>/shard-<index>/`, owned by this store process. */
  readonly pack?: StorePackOptions
  /** store.ini `max_message_size`; see `ServeDriverOptions.maxMessageSize`. */
  readonly maxMessageSize?: number
}

/**
 * A store process (08 §6.2): owns the accounts of one shard, one writer per account file, group commit, and serves
 * them (and optionally its exclusive blob-pack shard) on a unix socket. Returns a stop function that commits open
 * groups and closes every file.
 */
export async function runStoreProcess(o: StoreProcessOptions): Promise<() => Promise<void>> {
  const driver = createSqliteDriver({
    dir: o.dir,
    owns: (account) => shardOf(account, o.count) === o.index,
    ...(o.groupCommitMs === undefined ? {} : { groupCommitMs: o.groupCommitMs }),
    ...(o.pageSize === undefined ? {} : { pageSize: o.pageSize }),
    ...(o.fullfsync ? { fullfsync: true } : {}),
    ...(o.fsync === false ? { fsync: false } : {}),
    log: (line) => process.stderr.write(`store process ${o.index}: ${line}\n`),
  })
  // before the socket exists: a supervisor takes the process as ready once it listens
  await driver.migrate()
  const blobs = o.pack
    ? await createPackBlobStore({
        ...o.pack,
        dir: path.join(o.pack.dir, `shard-${o.index}`),
        sync: (file) => driver.syncFile(file),
        ...(o.fsync === false ? { fsync: false } : {}),
        exclusive: true,
      })
    : undefined
  const server = await serveDriver(driver, o.socket, {
    ...(blobs ? { blobs } : {}),
    ...(o.maxMessageSize === undefined ? {} : { maxMessageSize: o.maxMessageSize }),
  })
  const clients = new Set<net.Socket>()
  server.on('connection', (s: net.Socket) => {
    clients.add(s)
    s.once('close', () => clients.delete(s))
  })
  return async () => {
    // server.close() waits for every connection to end, and a protocol process keeps its connection open
    const closed = new Promise((r) => server.close(r))
    for (const s of clients) s.end(() => s.destroy())
    await closed
    await blobs?.close()
    await driver.close()
  }
}

export function parseStoreProcessArgs(argv: readonly string[]): StoreProcessOptions {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      dir: { type: 'string' },
      socket: { type: 'string' },
      index: { type: 'string', default: '0' },
      count: { type: 'string', default: '1' },
      'group-commit-ms': { type: 'string' },
      'page-size': { type: 'string' },
      fullfsync: { type: 'boolean', default: false },
      'no-fsync': { type: 'boolean', default: false },
      'pack-dir': { type: 'string' },
      'pack-segment-bytes': { type: 'string' },
      'pack-spool-bytes': { type: 'string' },
      'pack-batch-bytes': { type: 'string' },
      'pack-compact-below': { type: 'string' },
      'max-message-size': { type: 'string' },
    },
  })
  if (!values.dir || !values.socket)
    throw new Error('usage: process.ts --dir <data> --socket <path> [--index n --count n]')
  const pack: StorePackOptions | undefined = values['pack-dir']
    ? {
        dir: path.resolve(values['pack-dir']),
        ...(values['pack-segment-bytes'] === undefined ? {} : { segmentBytes: Number(values['pack-segment-bytes']) }),
        ...(values['pack-spool-bytes'] === undefined ? {} : { spoolBytes: Number(values['pack-spool-bytes']) }),
        ...(values['pack-batch-bytes'] === undefined ? {} : { batchBytes: Number(values['pack-batch-bytes']) }),
        ...(values['pack-compact-below'] === undefined ? {} : { compactBelow: Number(values['pack-compact-below']) }),
      }
    : undefined
  return {
    dir: path.resolve(values.dir),
    socket: path.resolve(values.socket),
    index: Number(values.index),
    count: Number(values.count),
    ...(values['group-commit-ms'] === undefined ? {} : { groupCommitMs: Number(values['group-commit-ms']) }),
    ...(values['page-size'] === undefined ? {} : { pageSize: Number(values['page-size']) }),
    ...(values.fullfsync ? { fullfsync: true } : {}),
    ...(values['no-fsync'] ? { fsync: false } : {}),
    ...(pack ? { pack } : {}),
    ...(values['max-message-size'] === undefined ? {} : { maxMessageSize: Number(values['max-message-size']) }),
  }
}

if (import.meta.main) {
  const opts = parseStoreProcessArgs(process.argv.slice(2))
  const stop = await runStoreProcess(opts).catch((err: unknown) => {
    process.stderr.write(`store process ${opts.index}: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
  const exit = () => void stop().then(() => process.exit(0))
  process.once('SIGTERM', exit)
  // The protocol process that forked this one is gone (killed, crashed): nobody can reach these accounts any more.
  process.once('disconnect', exit)
  // the supervisor forks store processes, so the IPC channel is always there
  process.send?.({ ready: true, socket: opts.socket, pid: process.pid })
}
