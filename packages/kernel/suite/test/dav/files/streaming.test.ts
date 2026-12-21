import assert from 'node:assert/strict'
import { type ChildProcess, fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { withoutCoverage } from '../../../../../../conformance/lib/spawn.ts'

const MIB = 1024 * 1024
const CHILD = new URL('./stream-child.ts', import.meta.url)
const AUTH = `Basic ${Buffer.from('alice@t1.example:secret').toString('base64')}`

interface Memory {
  readonly rss: number
  /** Heap and array buffers still referenced after a collection. */
  readonly retained: number
}

interface Peaks {
  readonly rss: number
  readonly retained: number
}

/** The server in a child process: the test and its client are not counted. */
async function serverProcess(env: Record<string, string>): Promise<{
  port: number
  child: ChildProcess
  sample(): Promise<Memory>
}> {
  const child = fork(CHILD, [], {
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
    execArgv: ['--expose-gc'],
    env: withoutCoverage({ ...process.env, ...env }),
  })
  let waiting: ((m: Memory) => void) | null = null
  const port = await new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.on('message', (m: { port?: number } & Partial<Memory>) => {
      if (m.port !== undefined) resolve(m.port)
      else waiting?.(m as Memory)
    })
  })
  const sample = () =>
    new Promise<Memory>((resolve) => {
      waiting = resolve
      child.send('mem')
    })
  return { port, child, sample }
}

/** Runs `work` while sampling the server: the growth of its peaks over what it held before. */
async function growthDuring(sample: () => Promise<Memory>, work: () => Promise<void>): Promise<Peaks> {
  const base = await sample()
  let rss = base.rss
  let retained = base.retained
  let running = true
  const sampler = (async () => {
    while (running) {
      const m = await sample()
      rss = Math.max(rss, m.rss)
      retained = Math.max(retained, m.retained)
      await new Promise((r) => setTimeout(r, 20))
    }
  })()
  try {
    await work()
  } finally {
    running = false
    await sampler
  }
  return { rss: rss - base.rss, retained: retained - base.retained }
}

/** PUT then GET of `mib` MiB, generated and checked chunk by chunk: the peak growth of the server for each. */
async function transfer(mib: number, blob: 'fs' | 'memory') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dav-stream-'))
  const server = await serverProcess(blob === 'fs' ? { BLOB_DIR: dir } : {})
  try {
    const url = `http://127.0.0.1:${server.port}/dav/files/alice/big.bin`
    const chunk = Buffer.alloc(MIB, 7)
    const sent = createHash('sha256')
    let count = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count === mib) return controller.close()
        count++
        sent.update(chunk)
        controller.enqueue(chunk)
      },
    })
    let status = 0
    const put = await growthDuring(server.sample, async () => {
      status = (
        await fetch(url, { method: 'PUT', headers: { authorization: AUTH }, body, duplex: 'half' } as RequestInit)
      ).status
    })
    assert.equal(status, 201)
    const received = createHash('sha256')
    let bytes = 0
    const get = await growthDuring(server.sample, async () => {
      const res = await fetch(url, { headers: { authorization: AUTH } })
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        received.update(part)
        bytes += part.byteLength
      }
    })
    assert.equal(bytes, mib * MIB)
    assert.equal(received.digest('hex'), sent.digest('hex'))
    return { put, get }
  } finally {
    server.child.send('stop')
    await new Promise((resolve) => server.child.once('exit', resolve))
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const mb = (n: number) => `${Math.round(n / MIB)} MiB`

describe('F37 and E22: a big file streams through the server', () => {
  // the budget is an eighth of the file: a body held in memory shows as the whole file
  const FILE = 768
  const RETAINED = 96 * MIB
  const RSS = 192 * MIB

  it('PUT and GET of 768 MiB leave the server process within a small budget', async () => {
    const { put, get } = await transfer(FILE, 'fs')
    const report = `PUT grew rss ${mb(put.rss)}, retained ${mb(put.retained)}; GET grew rss ${mb(get.rss)}, retained ${mb(get.retained)}`
    assert.ok(put.retained < RETAINED && get.retained < RETAINED, `the server holds the body: ${report}`)
    assert.ok(put.rss < RSS && get.rss < RSS, `the server's memory follows the file: ${report}`)
  })

  it('the measurement sees a body that is kept: the memory blob store holds the whole file', async () => {
    const { put } = await transfer(2 * (RETAINED / MIB), 'memory')
    assert.ok(put.retained > RETAINED, `retained ${mb(put.retained)}`)
  })
})
