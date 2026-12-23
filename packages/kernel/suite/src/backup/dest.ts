import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream, openAsBlob } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createS3Client, type S3Client } from 'haraka/blob-s3'
import type { Cancellable } from 'haraka/core'

/** Where backups go: a directory or an S3 bucket. Keys are `/`-separated and relative to its root. */
export interface Dest {
  readonly location: string
  /** Stores the first `size` bytes of `file`; fails when the file is shorter. */
  putFile(key: string, file: string, size: number, signal?: Cancellable): Promise<void>
  putBytes(key: string, bytes: Uint8Array, signal?: Cancellable): Promise<void>
  getBytes(key: string, signal?: Cancellable): Promise<Uint8Array | null>
  /** Writes the object to `target`, which is complete or absent afterwards; resolves to the size. */
  getFile(key: string, target: string, mode: number, signal?: Cancellable): Promise<number>
  /** Every key below `prefix` (empty, or ending in `/`) with its size. */
  list(prefix: string, signal?: Cancellable): Promise<Map<string, number>>
  delete(key: string, signal?: Cancellable): Promise<void>
  /** A private directory for staged copies, with the step that removes it. */
  scratch(): Promise<{ readonly dir: string; remove(): Promise<void> }>
}

export interface S3Settings {
  readonly endpoint?: string | null
  readonly region: string
  readonly access_key_id?: string | null
  readonly secret_access_key?: string | null
  readonly session_token?: string | null
  readonly force_path_style: boolean
}

const COPY_BYTES = 1 << 20
const TMP = '.tmp-'
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

function checkKey(key: string): string {
  if (key.split('/').some((s) => s === '' || s === '.' || s === '..' || s.includes('\\') || s.includes('\0')))
    throw new Error(`invalid backup key ${JSON.stringify(key)}`)
  return key
}

/** Copies the first `size` bytes of `source` to `target`, synced. */
async function copyBytes(source: string, target: string, size: number, mode: number): Promise<void> {
  const from = await fsp.open(source, 'r')
  try {
    const to = await fsp.open(target, 'wx', mode)
    try {
      const buffer = Buffer.allocUnsafe(Math.min(COPY_BYTES, Math.max(size, 1)))
      for (let done = 0; done < size; ) {
        const { bytesRead } = await from.read(buffer, 0, Math.min(buffer.length, size - done), done)
        if (bytesRead === 0) throw new Error(`${source} has ${done} bytes, not ${size}`)
        await to.write(buffer, 0, bytesRead)
        done += bytesRead
      }
      await to.sync()
    } finally {
      await to.close()
    }
  } finally {
    await from.close()
  }
}

/** Objects as files under `dir`, created 0700 and 0600: a backup holds the install's secrets. */
export function createFsDest(dir: string): Dest {
  const root = path.resolve(dir)
  const file = (key: string) => path.join(root, checkKey(key))
  async function walk(at: string, prefix: string, out: Map<string, number>) {
    const entries = await fsp.readdir(at, { withFileTypes: true }).catch((err: unknown) => {
      if (missing(err)) return []
      throw err
    })
    for (const e of entries) {
      if (e.isDirectory()) await walk(path.join(at, e.name), `${prefix}${e.name}/`, out)
      else if (e.isFile() && !e.name.includes(TMP))
        out.set(`${prefix}${e.name}`, (await fsp.stat(path.join(at, e.name))).size)
    }
  }
  const place = async (key: string, write: (tmp: string) => Promise<void>) => {
    const target = file(key)
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}${TMP}${randomBytes(6).toString('hex')}`
    try {
      await write(tmp)
      await fsp.rename(tmp, target)
    } catch (err) {
      await fsp.rm(tmp, { force: true })
      throw err
    }
  }
  return {
    location: root,
    putFile: (key, source, size) => place(key, (tmp) => copyBytes(source, tmp, size, 0o600)),
    async putBytes(key, bytes) {
      await place(key, async (tmp) => {
        const handle = await fsp.open(tmp, 'wx', 0o600)
        try {
          await handle.writeFile(bytes)
          await handle.sync()
        } finally {
          await handle.close()
        }
      })
    },
    async getBytes(key) {
      return fsp.readFile(file(key)).catch((err: unknown) => {
        if (missing(err)) return null
        throw err
      })
    },
    async getFile(key, target, mode) {
      const source = file(key)
      const size = (await fsp.stat(source)).size
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 })
      const tmp = `${target}${TMP}${randomBytes(6).toString('hex')}`
      try {
        await copyBytes(source, tmp, size, mode)
        await fsp.chmod(tmp, mode)
        await fsp.rename(tmp, target)
      } catch (err) {
        await fsp.rm(tmp, { force: true })
        throw err
      }
      return size
    },
    async list(prefix) {
      const out = new Map<string, number>()
      await walk(path.join(root, prefix), prefix, out)
      return out
    },
    async delete(key) {
      const target = file(key)
      await fsp.rm(target, { force: true })
      for (let at = path.dirname(target); at !== root; at = path.dirname(at))
        if (
          !(await fsp.rmdir(at).then(
            () => true,
            () => false,
          ))
        )
          break
    },
    async scratch() {
      await fsp.mkdir(root, { recursive: true, mode: 0o700 })
      const dir = await fsp.mkdtemp(path.join(root, '.scratch-'))
      return { dir, remove: () => fsp.rm(dir, { recursive: true, force: true }) }
    },
  }
}

/** Bodies up to this size are read into memory; bigger ones stream from the file. */
const MEMORY_BYTES = 8 << 20

/** Objects in a bucket below `prefix` (empty, or ending in `/`), through the store's S3 client. */
export function createS3Dest(client: S3Client, o: { readonly bucket: string; readonly prefix: string }): Dest {
  const full = (key: string) => `${o.prefix}${checkKey(key)}`
  return {
    location: `s3://${o.bucket}/${o.prefix}`,
    async putFile(key, source, size, signal) {
      let body: Uint8Array | Blob
      let payloadHash: string | undefined
      if (size <= MEMORY_BYTES) {
        const bytes = Buffer.alloc(size)
        const handle = await fsp.open(source, 'r')
        try {
          const { bytesRead } = await handle.read(bytes, 0, size, 0)
          if (bytesRead !== size) throw new Error(`${source} has ${bytesRead} bytes, not ${size}`)
        } finally {
          await handle.close()
        }
        body = bytes
      } else {
        const blob = (await openAsBlob(source)).slice(0, size)
        if (blob.size !== size) throw new Error(`${source} has ${blob.size} bytes, not ${size}`)
        const hash = createHash('sha256')
        for await (const chunk of blob.stream()) hash.update(chunk)
        body = blob
        payloadHash = hash.digest('hex')
      }
      const res = await client.request('PUT', full(key), {
        body,
        ...(payloadHash ? { payloadHash } : {}),
        ...(signal ? { signal } : {}),
      })
      await res.body?.cancel()
    },
    putBytes: async (key, bytes, signal) => {
      const res = await client.request('PUT', full(key), { body: bytes, ...(signal ? { signal } : {}) })
      await res.body?.cancel()
    },
    async getBytes(key, signal) {
      const res = await client.request('GET', full(key), { accept: [404], ...(signal ? { signal } : {}) })
      if (res.status === 404) {
        await res.body?.cancel()
        return null
      }
      return new Uint8Array(await res.arrayBuffer())
    },
    async getFile(key, target, mode, signal) {
      const res = await client.request('GET', full(key), signal ? { signal } : {})
      await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o750 })
      const tmp = `${target}${TMP}${randomBytes(6).toString('hex')}`
      try {
        await pipeline(Readable.fromWeb(res.body as never), createWriteStream(tmp, { mode, flags: 'wx' }))
        await fsp.chmod(tmp, mode)
        await fsp.rename(tmp, target)
      } catch (err) {
        await fsp.rm(tmp, { force: true })
        throw err
      }
      return (await fsp.stat(target)).size
    },
    async list(prefix, signal) {
      const out = new Map<string, number>()
      let next: string | null = null
      do {
        const page: Awaited<ReturnType<S3Client['listPage']>> = await client.listPage(
          `${o.prefix}${prefix}`,
          next,
          1000,
          signal,
        )
        for (const obj of page.objects) out.set(obj.key.slice(o.prefix.length), obj.size)
        next = page.next
      } while (next !== null)
      return out
    },
    async delete(key, signal) {
      const res = await client.request('DELETE', full(key), { accept: [404], ...(signal ? { signal } : {}) })
      await res.body?.cancel()
    },
    async scratch() {
      const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'haraka-backup-'))
      return { dir, remove: () => fsp.rm(dir, { recursive: true, force: true }) }
    },
  }
}

/** `s3://bucket/prefix` (the connection comes from store.ini `[s3]`) or a directory. */
export function openDest(spec: string, s3: S3Settings): Dest {
  if (!spec.startsWith('s3://')) return createFsDest(spec)
  if (!s3.endpoint || !s3.access_key_id || !s3.secret_access_key)
    throw new Error('an s3:// destination needs store.ini [s3] endpoint, access_key_id and secret_access_key')
  const slash = spec.indexOf('/', 5)
  const bucket = spec.slice(5, slash < 0 ? undefined : slash)
  let end = spec.length
  while (end > 5 && spec[end - 1] === '/') end--
  const prefix = slash < 0 ? '' : spec.slice(slash + 1, Math.max(end, slash + 1))
  return createS3Dest(
    createS3Client({
      endpoint: s3.endpoint,
      bucket,
      region: s3.region,
      accessKeyId: s3.access_key_id,
      secretAccessKey: s3.secret_access_key,
      ...(s3.session_token ? { sessionToken: s3.session_token } : {}),
      forcePathStyle: s3.force_path_style,
    }),
    { bucket, prefix: prefix === '' ? '' : `${prefix}/` },
  )
}
