import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { generateMessage, main, summarizeProfile } from '../../../../../conformance/imap/perf.ts'
import { forkedClient } from '../../../../../conformance/imap/perf-client.ts'

/** CI-sized runs of the 08 §10 M4 measurement; the bounds are generous, the 100k numbers are in docs/BENCHMARKS.md. */
it('measures SELECT, FETCH FLAGS, header SEARCH and session memory over store-sqlite + blob-fs', async () => {
  const messages = 1000
  const r = await main(['--messages', `${messages}`, '--repeat', '1', '--idle-sessions', '50', '--port', '0'])
  const cmd = (name: string) => r.commands.find((c) => c.name === name)
  assert.equal(r.build.messages, messages)
  assert.equal(cmd('fetch-flags')?.runs[0]?.lines, messages + 1)
  assert.match(cmd('search-message-id')?.head[0] ?? '', new RegExp(`^\\* SEARCH ${messages / 2}$`))
  assert.match(cmd('select')?.head.join('\n') ?? '', /\* FLAGS/)
  assert.ok((cmd('select')?.medianMs ?? Infinity) < 1000)
  assert.ok((cmd('search-subject')?.medianMs ?? Infinity) < 5000)
  assert.ok((cmd('fetch-flags')?.maxBlockMs ?? Infinity) < 250)
  assert.ok(r.memory.idlePerSession.heapBytes < 200 * 1024)
  assert.equal(r.budgets.length, 9)
  assert.match(cmd('search-body-rare')?.head[0] ?? '', new RegExp(`^\\* SEARCH ${messages / 2}$`))
  assert.equal(r.memory.examineFirstPerSession.sessions, 10)
})

it('answers BODY and TEXT through the FTS5 index once it caught up, in process and in its own process', async () => {
  for (const search of ['fts5-inline', 'fts5']) {
    for (const store of ['sqlite', 'memory']) {
      const r = await main([
        '--messages',
        '200',
        '--repeat',
        '1',
        '--idle-sessions',
        '2',
        '--selected-sessions',
        '1',
        '--port',
        '0',
        '--store',
        store,
        '--search',
        search,
      ])
      const cmd = (name: string) => r.commands.find((c) => c.name === name)
      assert.match(cmd('search-body-rare')?.head[0] ?? '', /^\* SEARCH 100$/)
      assert.match(cmd('search-text-rare')?.head[0] ?? '', /^\* SEARCH 100$/)
      assert.ok('catchUpMs' in r.build)
    }
  }
})

it('reuses a kept data directory, runs the memory store in-process, and profiles each command', async () => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-imap-perf-test-'))
  const profile = path.join(data, 'profiles')
  try {
    const small = ['--messages', '300', '--repeat', '1', '--idle-sessions', '5', '--selected-sessions', '1']
    const first = await main([...small, '--data', data, '--keep', '--port', '0'])
    assert.equal(first.build.reused, false)
    const again = await main([...small, '--data', data, '--keep', '--port', '0'])
    assert.equal(again.build.reused, true)
    await assert.rejects(main(['--messages', '301', '--data', data, '--port', '0']), /holds 300 messages/)
    const mem = await main([...small, '--store', 'memory', '--client', 'inline', '--profile', profile, '--port', '0'])
    assert.ok(mem.commands.every((c) => c.profile !== undefined))
    assert.ok(mem.commands.some((c) => (c.profile?.top.length ?? 0) > 0))
    assert.ok(fs.readdirSync(profile).includes('memory-fetch-flags.cpuprofile'))
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
  await assert.rejects(main(['--store', 'postgres']), /sqlite or memory/)
  await assert.rejects(main(['--search', 'lucene']), /none, fts5 or fts5-inline/)
  await assert.rejects(main(['--client', 'remote']), /fork or inline/)
})

it('generates the same message for the same number, and sums self time per function', () => {
  assert.deepEqual(generateMessage(7, 100), generateMessage(7, 100))
  assert.match(generateMessage(7, 100).bytes.toString(), /^Message-ID: <7\.perf@example\.test>\r$/m)
  const summary = summarizeProfile({
    nodes: [
      { id: 1, callFrame: { functionName: 'a', url: 'file:///x/a.ts', lineNumber: 0 } },
      { id: 2, callFrame: { functionName: '', url: '', lineNumber: 4 } },
      { id: 3, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
      { id: 5, callFrame: { functionName: 'post', url: 'node:inspector', lineNumber: 114 } },
    ],
    samples: [1, 2, 3, 1, 1, 1, 4, 5, 1],
    timeDeltas: [1000, 500, 9000, 1000, 1000, 1000, 1, 50000, 1000],
  })
  assert.deepEqual(summary.top, [
    { fn: '(idle) :0', selfMs: 9 },
    { fn: 'a a.ts:1', selfMs: 5 },
    { fn: '(anonymous) :5', selfMs: 0.5 },
  ])
  assert.deepEqual(summary.longestBusy, { ms: 3, top: [{ fn: 'a a.ts:1', selfMs: 3 }] })
  assert.deepEqual(summarizeProfile({ nodes: [] }), { top: [], longestBusy: { ms: 0, top: [] } })
})

it('passes a client error back from the child process', async () => {
  const client = await forkedClient(1)
  await assert.rejects(client.run(3, 'NOOP'), /no connection 3/)
  await client.close()
})
