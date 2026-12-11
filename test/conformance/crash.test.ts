import { spawnSync } from 'node:child_process'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { killHard, spawnServer } from '../../conformance/lib/spawn.ts'
import { runCrashLoop } from '../../conformance/crash/loop.ts'
import { ImapLedger, imapCrashTest, main } from '../../conformance/crash/imap.ts'
import { Sink, tmpDir } from '../support/tmp.ts'

const mini = path.join(import.meta.dirname, '..', 'support', 'mini-imap.ts')
const miniCommand = (dir: string, bug?: string) => ({
  command: process.execPath,
  args: [mini, path.join(dir, 'state.json'), ...(bug ? [bug] : [])],
})
const node = (code: string) => ({ command: process.execPath, args: ['-e', code] })

describe('spawnServer', () => {
  it('takes the ready message over IPC or as a JSON line on stdout', async () => {
    const ipc = await spawnServer<{ imapPort: number }>(miniCommand(tmpDir('spawn')))
    assert.equal(typeof ipc.endpoints.imapPort, 'number')
    await killHard(ipc.child)
    await killHard(ipc.child)
    const stdout = await spawnServer<{ port: number }>(
      node(
        'console.log("{not json"); console.log(JSON.stringify({ ready: true, port: 7 })); setInterval(() => {}, 1000)',
      ),
    )
    assert.deepEqual(stdout.endpoints, { port: 7 })
    assert.match(stdout.output(), /not json/)
    await killHard(stdout.child)
  })

  it('fails when the server exits, never gets ready, or cannot start', async () => {
    await assert.rejects(
      spawnServer(node('console.error("bad config"); process.exit(3)')),
      /server exited \(3\) before ready: bad config/,
    )
    await assert.rejects(spawnServer(node('setInterval(() => {}, 1000)'), 200), /not ready after 200 ms/)
    await assert.rejects(spawnServer({ command: path.join(tmpDir('x'), 'missing'), args: [] }), /ENOENT/)
  })
})

describe('crash loop', () => {
  it('stops at the first failing check and reports the mean kill time', async () => {
    let checks = 0
    const result = await runCrashLoop({
      iterations: 5,
      killAfterMs: [10, 20],
      random: () => 0.5,
      start: () => spawnServer(node('process.send({ ready: true }); setInterval(() => {}, 1000)')),
      workload: async () => {
        throw new Error('the server died under me')
      },
      check: async (i) => (++checks === 2 ? [`iteration ${i}: broken`] : []),
    })
    assert.deepEqual(result, { iterations: 2, meanKillMs: 15, failures: ['iteration 1: broken'] })
  })

  it('names a server that died before the kill: its exit and its last output', async () => {
    const result = await runCrashLoop({
      iterations: 3,
      killAfterMs: [200, 201],
      start: () =>
        spawnServer(
          node('process.send({ ready: true }); console.error("disk full"); setTimeout(() => process.exit(7), 20)'),
        ),
      workload: async () => undefined,
      check: async () => [],
    })
    assert.equal(result.failures.length, 1)
    assert.match(
      result.failures[0] as string,
      /^iteration 0: died before the kill: server pid \d+ exited \(7\); its last output:\ndisk full$/,
    )
  })

  it('a test process that exits mid-iteration writes where it was to stderr', () => {
    const loop = new URL('../../conformance/crash/loop.ts', import.meta.url).href
    const spawn = new URL('../../conformance/lib/spawn.ts', import.meta.url).href
    const script = `const { runCrashLoop } = await import(${JSON.stringify(loop)})
const { spawnServer } = await import(${JSON.stringify(spawn)})
let child
await runCrashLoop({
  iterations: 1,
  start: async () => {
    const s = await spawnServer({ command: process.execPath, args: ['-e', 'process.send({ ready: true }); setInterval(() => {}, 1000)'] })
    child = s.child
    return s
  },
  workload: async () => {
    child.kill('SIGKILL')
    process.exit(3)
  },
  check: async () => [],
})`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    assert.equal(r.status, 3)
    assert.match(r.stderr, /^crash loop: the process exits in iteration 0; server pid \d+ running$/m)
  })

  it('finds nothing wrong with a server that persists before it acknowledges', async () => {
    const dir = tmpDir('crash-ok')
    const result = await imapCrashTest({
      server: miniCommand(dir),
      user: 'u',
      pass: 'p',
      rcpt: 'u@x',
      other: 'Archive',
      iterations: 4,
      killAfterMs: [40, 120],
    })
    assert.deepEqual(result.failures, [])
    assert.ok(result.counts.lmtp >= result.iterations, JSON.stringify(result.counts))
  })

  it('catches a server that acknowledges before the write is durable', async () => {
    const dir = tmpDir('crash-bug')
    const result = await imapCrashTest({
      server: miniCommand(dir, 'ack-before-write'),
      user: 'u',
      pass: 'p',
      rcpt: 'u@x',
      other: 'Archive',
      iterations: 40,
      killAfterMs: [40, 160],
    })
    assert.ok(result.failures.length > 0, 'the planted bug survived 40 kills')
    assert.match(result.failures[0] as string, /^iteration \d+: /)
  })

  it('runs the verify command after each kill', async () => {
    const dir = tmpDir('crash-verify')
    const seen: number[] = []
    const result = await imapCrashTest({
      server: miniCommand(dir),
      user: 'u',
      pass: 'p',
      rcpt: 'u@x',
      other: 'Archive',
      iterations: 3,
      verify: node('process.exit(1)'),
      onIteration: (i) => seen.push(i),
    })
    assert.deepEqual(seen, [0])
    assert.match(result.failures[0] as string, /iteration 0: verify failed/)
  })

  it('runs from the command line', async () => {
    const dir = tmpDir('crash-cli')
    const out = new Sink()
    const cmd = miniCommand(dir)
    assert.equal(
      await main(['--iterations', '1', '--verify', `${process.execPath} -e 0`, '--', cmd.command, ...cmd.args], out),
      0,
    )
    assert.match(out.text, /"iterations": 1/)
    const failing = miniCommand(tmpDir('crash-cli2'))
    assert.equal(
      await main(
        [
          '--iterations',
          '1',
          '--verify',
          `${process.execPath} -e process.exit(2)`,
          '--',
          failing.command,
          ...failing.args,
        ],
        out,
      ),
      1,
    )
    await assert.rejects(main([], out), /give the server command/)
  })
})

describe('ledger', () => {
  it('reports lost, moved, duplicated and unknown messages and dropped counters', () => {
    const l = new ImapLedger()
    for (const id of ['1', '2', '3', '4']) l.ack(l.newId() && id, { box: 'INBOX', uid: Number(id) }, 'lmtp')
    l.inflight.set('4', 'Archive')
    l.seeModseq(['* 1 FETCH (MODSEQ (9))', '* OK [HIGHESTMODSEQ 12]'])
    const found = new Map([
      ['2', [{ box: 'INBOX', uid: 9 }]],
      [
        '3',
        [
          { box: 'INBOX', uid: 3 },
          { box: 'Archive', uid: 1 },
        ],
      ],
      ['4', [{ box: 'Archive', uid: 1 }]],
      ['77', [{ box: 'INBOX', uid: 5 }]],
      [
        '88',
        [
          { box: 'INBOX', uid: 6 },
          { box: 'INBOX', uid: 7 },
        ],
      ],
    ])
    l.unacked.add('88')
    const failures = l.reconcile(found, { INBOX: { uidnext: 4, hms: 10 } })
    assert.deepEqual(failures, [
      'acknowledged message 1 found 0 times []',
      'message 2 at {"box":"INBOX","uid":9}, last acknowledged at {"box":"INBOX","uid":2}',
      'acknowledged message 3 found 2 times [{"box":"INBOX","uid":3},{"box":"Archive","uid":1}]',
      'unknown message 77 at [{"box":"INBOX","uid":5}]',
      'message 88 duplicated [{"box":"INBOX","uid":6},{"box":"INBOX","uid":7}]',
      'INBOX UIDNEXT 4 not above UID 4 a client saw',
      'HIGHESTMODSEQ 10 below MODSEQ 12 a client saw',
    ])
    assert.deepEqual(l.acked.get('4'), { box: 'Archive', uid: 1 })
    assert.equal(l.inflight.size, 0)
  })
})
