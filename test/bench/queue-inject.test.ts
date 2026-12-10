import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'
import { type InjectReport, run } from '../../bench/queue/inject.ts'

const CLI = path.join(import.meta.dirname, '..', '..', 'bench', 'queue', 'inject.ts')

describe('queue injection benchmark', () => {
  it('enqueues from several processes into one SQLite queue and reports rate and CPU', async () => {
    const r = await run({ processes: 2, messages: 30, concurrency: 4, fsync: false })
    assert.deepEqual([r.processes, r.messages, r.failed], [2, 30, 0])
    assert.ok(r.perSec > 0 && r.cpuMsPerMessage > 0)
    assert.ok(r.walPeakMb < 16)
  })

  it('runs as a command', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--messages', '5', '--concurrency', '2'])
    const r = JSON.parse(stdout) as InjectReport
    assert.deepEqual([r.processes, r.messages, r.fsync, r.failed], [1, 5, true, 0])
  })
})
