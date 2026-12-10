import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createLogger, textSink } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { supervise } from '../src/supervisor.ts'

describe('queue hints across supervised workers', () => {
  let dir = ''
  after(async () => {
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  })

  it("one worker's hintQueue reaches every worker's store, its own included", async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-v4-queue-hint-sup-'))
    const worker = path.join(dir, 'worker.mjs')
    const queue = new URL('../../../storage/queue/src/index.ts', import.meta.url).href
    const sup = new URL('../src/supervisor.ts', import.meta.url).href
    // worker 1 sends a hint on SIGHUP; each worker's store appends the targets it is hinted
    await fs.writeFile(
      worker,
      `
      import fs from 'node:fs'
      import { hintQueue } from ${JSON.stringify(queue)}
      import { listenForQueueHints, WORKER_READY } from ${JSON.stringify(sup)}
      const n = process.env.HARAKA_WORKER
      const store = { hint: async (t) => fs.appendFileSync(${JSON.stringify(dir)} + '/w' + n, t + '\\n') }
      const off = listenForQueueHints((t) => store.hint(t), () => {})
      process.on('SIGHUP', () => {
        if (n === '1') void hintQueue(store, 42)
      })
      process.on('SIGTERM', () => {
        off()
        process.exit(0)
      })
      process.send?.(WORKER_READY)
      setInterval(() => {}, 1000)
      `,
    )
    const lines: string[] = []
    const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'info' }, { scope: 'boot' })
    const s = supervise({ workers: 2, exec: worker, args: [], drainMs: 2000, log, mode: 'reuseport' })
    const read = (n: number) => fs.readFile(path.join(dir, `w${n}`), 'utf8').catch(() => '')
    try {
      await waitFor(() => lines.filter((l) => /worker \d ready/.test(l)).length === 2, 'two ready workers')
      s.reload()
      assert.equal(await waitFor(async () => (await read(2)) || undefined, 'worker 2 is hinted'), '42\n')
      assert.equal(await waitFor(async () => (await read(1)) || undefined, 'worker 1 is hinted'), '42\n')
    } finally {
      await s.stop()
    }
  })

  it('a failing hint goes to the error callback', async () => {
    const { EventEmitter } = await import('node:events')
    const { listenForQueueHints } = await import('../src/supervisor.ts')
    const { QUEUE_HINT } = await import('@haraka/queue')
    const channel = new EventEmitter()
    const errors: string[] = []
    const off = listenForQueueHints(
      async () => Promise.reject(new Error('db down')),
      (e) => void errors.push(e.message),
      channel as never,
    )
    channel.emit('message', { type: QUEUE_HINT, target: '*' })
    channel.emit('message', { type: 'other' })
    await waitFor(() => errors.length > 0, 'the error')
    assert.deepEqual(errors, ['db down'])
    off()
    assert.equal(channel.listenerCount('message'), 0)
  })
})
