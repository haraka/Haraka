import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'
import { closedPort } from '@haraka/testing'
import { main } from '../../bench/outbound/run.ts'
import { cpuSeconds, parseCpuTime, parseProcStat, v3QueueFile } from '../../bench/outbound/v3.ts'
import { runV4 } from '../../bench/outbound/v4.ts'

const fake = path.join(import.meta.dirname, 'fixtures', 'fake-v3-outbound.ts')
const failing = path.join(import.meta.dirname, 'fixtures', 'fake-v4-fails.ts')
const CLI = path.join(import.meta.dirname, '..', '..', 'bench', 'outbound', 'run.ts')

describe('outbound benchmark', () => {
  it('drains the same queue through v4 and a v3 stand-in to one sink, and compares', async () => {
    const results = await main(['--messages', '6', '--size', '200', '--concurrency', '2'], fake)
    assert.deepEqual(
      results.map((r) => [r.target, r.messages]),
      [
        ['v4', 6],
        ['v3', 6],
      ],
    )
    assert.ok(results.every((r) => r.msgPerSec > 0 && r.cpuMsPerMsg > 0))
    assert.ok((results[0]?.connections ?? 0) <= 2)
    const only = await main(['--messages', '2', '--only', 'v4', '--queue', 'memory', '--shaping'])
    assert.equal(only.length, 1)
    const events = await main(['--messages', '2', '--only', 'v4', '--events'])
    assert.equal(events[0]?.messages, 2)
    const webhook = await main(['--messages', '2', '--only', 'v4', '--events', '--event-sink', 'webhook'])
    assert.equal(webhook[0]?.messages, 2)
  })

  it('runs v4 as several workers on one partitioned FS queue, draining or relaying', async () => {
    for (const mode of ['drain', 'relay']) {
      const [r] = await main(['--messages', '6', '--size', '200', '--only', 'v4', '--workers', '2', '--mode', mode])
      assert.equal(r?.messages, 6)
      assert.ok((r?.msgPerSec ?? 0) > 0 && (r?.cpuMsPerMsg ?? 0) > 0)
    }
  })

  it('reports a v3 that exits, a v3 that delivers nothing in time, and a failing v4 run', async () => {
    const env = (v: string) => {
      process.env.FAKE_V3 = v
    }
    try {
      env('crash')
      await assert.rejects(main(['--messages', '2', '--only', 'v3'], fake), /v3 exited 3: fake v3: cannot start/)
      env('idle')
      await assert.rejects(
        main(['--messages', '2', '--only', 'v3', '--v3-limit', '300'], fake),
        /v3 delivered 0 of 2 in 300 ms/,
      )
    } finally {
      delete process.env.FAKE_V3
    }
    await assert.rejects(main(['--messages', '1', '--only', 'v4'], fake, failing), /v4 exited 2/)
  })

  it('throws when v4 cannot deliver everything', async () => {
    await assert.rejects(
      runV4({ port: await closedPort(), messages: 1, size: 10, concurrency: 1, queue: 'memory' }),
      /v4 delivered 0 of 1/,
    )
  })

  it('runs as a command', async () => {
    const out = await promisify(execFile)(process.execPath, [
      CLI,
      '--messages',
      '2',
      '--only',
      'v4',
      '--queue',
      'memory',
    ])
    assert.match(out.stdout, /^v4 {2}2 msgs/)
  })

  it('writes v3 queue files and reads CPU time', () => {
    const f = v3QueueFile(3, 100, 1_700_000_000_000)
    assert.match(f.name, /^1700000000000_1700000000000_0_\d+_[0-9a-f]{8}_3_bench$/)
    const len = f.bytes.readUInt32BE(0)
    const todo = JSON.parse(f.bytes.subarray(4, 4 + len).toString())
    assert.equal(todo.rcpt_to[0].original, '<u3@bench.test>')
    assert.match(f.bytes.subarray(4 + len).toString(), /^From: <bench@src\.test>/)
    assert.ok(cpuSeconds(process.pid) >= 0)
    assert.ok(cpuSeconds(process.pid, false) >= 0)
    assert.equal(parseProcStat('42 (a b) c) S 1 42 42 0 -1 4194304 1 0 0 0 250 75 0 0 20 0 1 0'), 3.25)
    assert.equal(parseCpuTime(' 1:02.50\n'), 62.5)
    assert.equal(parseCpuTime('1-02:03:04.5'), 86400 + 7384.5)
  })
})
