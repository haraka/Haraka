import { type ChildProcessByStdio, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { BlobId } from 'haraka/core'
import { waitFor } from '@haraka/testing'
import { withoutCoverage } from '../../../../../conformance/lib/spawn.ts'
import { putChunks } from '../../../../../conformance/store/blob-kit.ts'
import { createPackBlobStore } from '../../src/blob-pack/index.ts'

const dirs: string[] = []
after(async () => {
  for (const d of dirs) await fs.rm(d, { recursive: true, force: true })
})

async function tmpDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-blobpack-readcache-'))
  dirs.push(d)
  return d
}

const exists = (file: string) =>
  fs.stat(file).then(
    () => true,
    () => false,
  )

/** A second process sharing the pack dir (fixtures/reader.ts): `call` sends one command and returns its answer. */
function reader() {
  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(
    process.execPath,
    [path.join(import.meta.dirname, 'fixtures', 'reader.ts')],
    { env: withoutCoverage({ ...process.env }), stdio: ['pipe', 'pipe', 'pipe'] as const },
  )
  let stderr = ''
  child.stderr.on('data', (d: Buffer) => (stderr += d))
  const answers: ((a: { fds?: number }) => void)[] = []
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d: string) => {
    buffer += d
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      answers.shift()?.(JSON.parse(buffer.slice(0, i)) as { fds?: number })
      buffer = buffer.slice(i + 1)
    }
  })
  let exitCode: number | null = null
  const exited = new Promise<void>((resolve) =>
    child.once('exit', (code) => {
      exitCode = code
      for (const w of answers.splice(0)) w({ fds: NaN })
      resolve()
    }),
  )
  return {
    call(cmd: object): Promise<{ fds?: number }> {
      if (exitCode !== null) return Promise.reject(new Error(`reader exited ${exitCode}: ${stderr}`))
      return new Promise((resolve, reject) => {
        answers.push(resolve)
        child.stdin.once('error', reject)
        child.stdin.write(`${JSON.stringify(cmd)}\n`)
      })
    },
    async stop(): Promise<void> {
      await this.call({ cmd: 'close' })
      child.stdin.end()
      await exited
      assert.equal(stderr, '')
    },
  }
}

describe('the read handle cache across processes', () => {
  it('closes the cached handle of a segment another process retired and unlinked', async () => {
    const dir = await tmpDir()
    const a = await createPackBlobStore({ dir, segmentBytes: 4096, fsync: false })
    const db = new DatabaseSync(path.join(dir, 'index.sqlite'))
    const segmentOf = db.prepare('SELECT segment FROM blobs WHERE id = ?')
    const written: { id: BlobId; segment: number }[] = []
    // two blobs in the second segment: the first seals at 4096 bytes (500-byte blobs, 52-byte headers)
    for (let i = 0; ; i++) {
      const { id } = await putChunks(a, [Buffer.alloc(500, i + 1)])
      const segment = (segmentOf.get(Buffer.from(id, 'hex')) as { segment: number }).segment
      written.push({ id, segment })
      if (written.filter((w) => w.segment === 2).length === 2) break
    }
    const sealed = written.find((w) => w.segment === 1) as { id: BlobId }
    const active = written.filter((w) => w.segment === 2)
    const touchedAt = Date.now()
    const b = reader()
    try {
      const opened = (await b.call({ cmd: 'open', dir })).fds as number
      const readSealed = (await b.call({ cmd: 'read', id: sealed.id })).fds as number
      assert.equal(readSealed, opened + 1, 'a read leaves its segment handle in the cache')
      const readActive = (await b.call({ cmd: 'read', id: active[0]?.id })).fds as number
      assert.equal(readActive, readSealed + 1)

      // the other process's sweep drops the sealed segment's blobs, and its compaction retires and unlinks the file
      const keep = new Set(active.map((w) => w.id))
      await waitFor(() => Date.now() > touchedAt, 'the sweep grace to pass')
      const swept = await a.sweep((id) => keep.has(id), { graceMs: 0 })
      assert.equal(swept.removed, written.length - keep.size)
      const file = path.join(dir, 'segments', `${String(1).padStart(10, '0')}.seg`)
      await waitFor(async () => !(await exists(file)), 'the retired segment file to be unlinked')

      // a cache hit in the reader: the retired segment's handle is gone, the active one stays
      const again = (await b.call({ cmd: 'read', id: active[1]?.id })).fds as number
      assert.equal(again, readSealed, 'only the active segment stays cached')
    } finally {
      await b.stop()
      db.close()
      await a.close()
    }
  })
})
