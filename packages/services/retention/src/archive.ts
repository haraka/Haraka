import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Cancellable } from '@haraka/core'
import type { S3Client } from '@haraka/blob-s3'

/**
 * Named objects for retention: archived and exported mail, the copies a legal hold keeps, and the retention state.
 * A key is `/`-separated segments of `[A-Za-z0-9._=-]`; `segment` encodes any string into one.
 */
export interface ArchiveStore {
  /** Where the keys live, for operators: a directory, or an `s3://` URL. */
  readonly location: string
  /** Durable before it resolves; replaces an object with the same key. */
  put(key: string, bytes: Uint8Array, signal?: Cancellable): Promise<void>
  /** Null when there is none. */
  get(key: string, signal?: Cancellable): Promise<Uint8Array | null>
  /** The keys below `prefix` (empty, or ending in `/`), sorted, in pages. */
  list(prefix: string, signal?: Cancellable): AsyncIterable<readonly string[]>
  delete(key: string, signal?: Cancellable): Promise<void>
}

const SEGMENT = /^[A-Za-z0-9_=-][A-Za-z0-9._=-]*$/
const PAGE = 1000

/**
 * One key segment for any string: bytes outside `[A-Za-z0-9._-]` become `=XX`, and a leading dot is encoded too, so
 * no segment is `.`, `..` or hidden and none holds a separator.
 */
export function segment(value: string): string {
  let out = ''
  for (const byte of Buffer.from(value))
    out +=
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x5f ||
      byte === 0x2d ||
      (byte === 0x2e && out !== '')
        ? String.fromCharCode(byte)
        : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`
  return out || '='
}

/** The key, or a throw for one that could name a path outside the store (`..`, absolute, empty segments). */
export function checkKey(key: string): string {
  if (!key.split('/').every((s) => SEGMENT.test(s))) throw new Error(`invalid archive key ${JSON.stringify(key)}`)
  return key
}

function checkPrefix(prefix: string): string {
  if (prefix !== '') checkKey(prefix.replace(/\/$/, ''))
  if (prefix !== '' && !prefix.endsWith('/')) throw new Error(`archive prefix ${JSON.stringify(prefix)} must end in /`)
  return prefix
}

function* paged(keys: readonly string[]): Generator<readonly string[]> {
  for (let i = 0; i < keys.length; i += PAGE) yield keys.slice(i, i + PAGE)
}

export function createMemoryArchive(): ArchiveStore & { readonly objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>()
  return {
    location: 'memory',
    objects,
    async put(key, bytes) {
      objects.set(checkKey(key), Uint8Array.from(bytes))
    },
    async get(key) {
      return objects.get(checkKey(key)) ?? null
    },
    async *list(prefix) {
      checkPrefix(prefix)
      yield* paged([...objects.keys()].filter((k) => k.startsWith(prefix)).sort())
    },
    async delete(key) {
      objects.delete(checkKey(key))
    },
  }
}

const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** Objects as files under `dir`: written to a temporary name, synced, then renamed into place. */
export function createFsArchive(opts: { readonly dir: string; readonly fsync?: boolean }): ArchiveStore {
  const root = path.resolve(opts.dir)
  const file = (key: string) => path.join(root, ...checkKey(key).split('/'))
  async function walk(dir: string, prefix: string, out: string[]): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((err: unknown) => {
      if (missing(err)) return []
      throw err
    })
    for (const e of entries) {
      if (e.isDirectory()) await walk(path.join(dir, e.name), `${prefix}${e.name}/`, out)
      // a temporary file of a put in flight, or one a crash left
      else if (!e.name.includes('.tmp-')) out.push(`${prefix}${e.name}`)
    }
  }
  return {
    location: root,
    async put(key, bytes) {
      const target = file(key)
      await fs.mkdir(path.dirname(target), { recursive: true })
      const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`
      const handle = await fs.open(tmp, 'w')
      try {
        await handle.writeFile(bytes)
        if (opts.fsync !== false) await handle.sync()
      } finally {
        await handle.close()
      }
      await fs.rename(tmp, target)
    },
    async get(key) {
      return fs.readFile(file(key)).catch((err: unknown) => {
        if (missing(err)) return null
        throw err
      })
    },
    async *list(prefix) {
      const out: string[] = []
      await walk(path.join(root, ...checkPrefix(prefix).split('/').filter(Boolean)), prefix, out)
      yield* paged(out.sort())
    },
    async delete(key) {
      const target = file(key)
      await fs.rm(target, { force: true })
      // empty parents go too, so released holds leave no directories behind; a non-empty one stops the walk
      for (let dir = path.dirname(target); dir !== root; dir = path.dirname(dir))
        if (
          !(await fs.rmdir(dir).then(
            () => true,
            () => false,
          ))
        )
          break
    },
  }
}

/** Objects in an S3 bucket below `prefix` (empty, or ending in `/`), through `@haraka/blob-s3`'s client. */
export function createS3Archive(
  client: S3Client,
  opts: { readonly bucket: string; readonly prefix: string },
): ArchiveStore {
  const prefix = checkPrefix(opts.prefix)
  return {
    location: `s3://${opts.bucket}/${prefix}`,
    async put(key, bytes, signal) {
      const res = await client.request('PUT', `${prefix}${checkKey(key)}`, {
        body: bytes,
        ...(signal ? { signal } : {}),
      })
      await res.body?.cancel()
    },
    async get(key, signal) {
      const res = await client.request('GET', `${prefix}${checkKey(key)}`, {
        accept: [404],
        ...(signal ? { signal } : {}),
      })
      if (res.status === 404) {
        await res.body?.cancel()
        return null
      }
      return new Uint8Array(await res.arrayBuffer())
    },
    async *list(sub, signal) {
      let next: string | null = null
      do {
        const page = await client.listPage(`${prefix}${checkPrefix(sub)}`, next, PAGE, signal)
        yield page.objects.map((o) => o.key.slice(prefix.length))
        next = page.next
      } while (next !== null)
    },
    async delete(key, signal) {
      const res = await client.request('DELETE', `${prefix}${checkKey(key)}`, {
        accept: [404],
        ...(signal ? { signal } : {}),
      })
      await res.body?.cancel()
    },
  }
}

export async function readJson<T>(archive: ArchiveStore, key: string, signal?: Cancellable): Promise<T | null> {
  const bytes = await archive.get(key, signal)
  return bytes && (JSON.parse(Buffer.from(bytes).toString('utf8')) as T)
}

export const writeJson = (archive: ArchiveStore, key: string, value: unknown, signal?: Cancellable) =>
  archive.put(key, Buffer.from(`${JSON.stringify(value, null, 2)}\n`), signal)

export async function listAll(archive: ArchiveStore, prefix: string, signal?: Cancellable): Promise<string[]> {
  const out: string[] = []
  for await (const page of archive.list(prefix, signal)) out.push(...page)
  return out
}
