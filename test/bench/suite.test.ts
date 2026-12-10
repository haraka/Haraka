import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { unusedPort } from '../../conformance/auth/ports.ts'
import type { Target } from '../../bench/lib/targets.ts'
import {
  type AreaRunner,
  type Context,
  execText,
  formatSummary,
  imapRunner,
  imapSamples,
  imaptestRunner,
  machineInfo,
  mailboxRunner,
  main,
  nodeOutput,
  order,
  outboundRunner,
  parseStress,
  runSuite,
  type Sample,
  smtpRunner,
  startImapServer,
  stat,
  summarise,
  type SuiteOptions,
} from '../../bench/suite.ts'
import { Sink, tmpDir } from '../support/tmp.ts'

const fakeServer = path.join(import.meta.dirname, '..', 'support', 'fake-smtp.ts')

const options = (outDir: string, more: Partial<SuiteOptions> = {}): SuiteOptions => ({
  reps: 2,
  areas: ['smtp', 'outbound', 'mailbox', 'imap', 'imaptest'],
  outDir,
  smtp: { warmup: 0, duration: 0.3, scenarios: [{ name: 's', plugins: 'none', load: { conns: 2, msgs: 2 } }] },
  outboundMessages: 10,
  mailboxSeconds: 1,
  imapMessages: 100,
  imapData: path.join(outDir, 'imap'),
  imaptestSecs: 2,
  ...more,
})

const ctx = (outDir: string): Context => ({ opt: options(outDir), log: new Sink() })

const STRESS = `Logi List
 10 5 10/ 10
Totals:
Logi List
100%  50%
                          30%
 1200 300
Error: imaptest[12]: user1: FETCH 12 failed
Error: user2: BAD reply
`

describe('bench suite: statistics and report', () => {
  it('takes the median, min and max', () => {
    assert.deepEqual(stat([3, 1, 2]), { median: 2, min: 1, max: 3, n: 3 })
    assert.deepEqual(stat([4, 1, 2, 3]), { median: 2.5, min: 1, max: 4, n: 4 })
  })

  it('groups samples per area, scenario, target and metric, skipping non-finite values', () => {
    const samples: Sample[] = [
      { area: 'smtp', scenario: 'a', target: 'v3', rep: 0, metrics: { x: 1, y: Number.NaN } },
      { area: 'smtp', scenario: 'a', target: 'v3', rep: 1, metrics: { x: 3 } },
      { area: 'smtp', scenario: 'a', target: 'v4', rep: 0, metrics: { x: 0.5 } },
      { area: 'smtp', scenario: 'b', target: 'v4', rep: 0, metrics: {}, error: 'boom\nstack' },
    ]
    const rows = summarise(samples)
    assert.deepEqual(rows, [
      { area: 'smtp', scenario: 'a', target: 'v3', metric: 'x', median: 2, min: 1, max: 3, n: 2 },
      { area: 'smtp', scenario: 'a', target: 'v4', metric: 'x', median: 0.5, min: 0.5, max: 0.5, n: 1 },
    ])
    const md = formatSummary(
      [...rows, { ...(rows[1] as (typeof rows)[0]), metric: 'big', median: 1234, min: 1000, max: 2000 }],
      samples,
      [{ load: 1 }],
    )
    assert.match(md, /\| smtp \| a \| x \| 2\.00 \(1\.00–3\.00, n=2\) \| 0\.500 \(0\.500–0\.500, n=1\) \|/)
    assert.match(md, /\| smtp \| a \| big \| {2}\| 1234 \(1000–2000, n=1\) \|/)
    assert.match(md, /## Errors\n\n- smtp b v4 rep 0: boom\n/)
    assert.doesNotMatch(formatSummary(rows, samples.slice(0, 1), []), /Errors/)
  })

  it('records load, the busiest processes and containers', () => {
    const info = machineInfo((cmd) => (cmd === 'ps' ? ' 99.0 node\n 1.0 sh\n\n' : 'pg\n'))
    assert.deepEqual(info.top, ['99.0 node', '1.0 sh'])
    assert.deepEqual(info.containers, ['pg'])
    assert.equal(typeof info.loadavg, 'object')
    assert.ok(Array.isArray(machineInfo().top))
    assert.equal(execText('haraka-no-such-command', []), '')
  })

  it('alternates which target goes first', () => {
    assert.deepEqual(order(['v3', 'v4'], 0), ['v3', 'v4'])
    assert.deepEqual(order(['v3', 'v4'], 1), ['v4', 'v3'])
  })

  it('counts imaptest stress commands and errors', () => {
    assert.deepEqual(parseStress(STRESS, 10), { commands: 1500, commands_per_s: 150, errors: 2 })
    assert.deepEqual(parseStress('nothing', 10), { commands: 0, commands_per_s: 0, errors: 0 })
  })
})

describe('bench suite: areas', () => {
  it('runs each SMTP scenario on every target, and reports unavailable ones', async () => {
    const port = await unusedPort()
    const fake: Target = {
      name: 'fake',
      prepare: (_plugins, statsDir) => ({
        port,
        command: { command: process.execPath, args: [fakeServer, String(port)], env: { PERFSTATS_DIR: statsDir } },
      }),
    }
    const missing: Target = { name: 'gone', prepare: () => ({ unavailable: 'not here' }) }
    const out = await smtpRunner(() => [fake, missing]).run(ctx(tmpDir('suite-smtp')), 1)
    assert.deepEqual(
      out.map((s) => [s.target, s.error]),
      [
        ['gone', 'not here'],
        ['fake', undefined],
      ],
    )
    assert.ok((out[1]?.metrics.msgs_per_s as number) > 0)
  })

  it('runs outbound v3, v4 FS queue and v4 memory queue, and records failures', async () => {
    const seen: string[][] = []
    const runner = outboundRunner(async (argv) => {
      seen.push(argv)
      if (argv.includes('memory')) throw new Error('sink down')
      if (argv.includes('v3')) return []
      return [{ target: 'v4', messages: 10, ms: 10, msgPerSec: 1000, cpuMsPerMsg: 0.2, connections: 1 }]
    })
    const out = await runner.run(ctx(tmpDir('suite-out')), 0)
    assert.equal(seen.length, 4)
    assert.deepEqual(
      out.map((s) => [s.scenario, s.target, s.metrics.msgs_per_s, s.error]),
      [
        ['fs-queue', 'v4', 1000, undefined],
        ['fs-queue-nofsync', 'v4', 1000, undefined],
        ['memory-queue', 'v4', undefined, 'sink down'],
      ],
    )
  })

  it('runs the mailbox bench for 1 and 8 accounts', async () => {
    const runner = mailboxRunner(async (o) => {
      if (o.accounts === 8) throw new Error('store down')
      return {
        accounts: 1,
        nodes: 0,
        storeProcesses: 2,
        search: 'none',
        accepted: 10,
        delivered: 10,
        smtp_msgs_per_s: 20,
        delivered_msgs_per_s: 10,
        cpu_ms_per_msg: 1,
        drain_ms: 5,
        errors: 0,
      }
    }, 1)
    const out = await runner.run(ctx(tmpDir('suite-mbx')), 0)
    assert.deepEqual(
      out.map((s) => [s.scenario, s.metrics.delivered_msgs_per_s, s.error]),
      [
        ['1-account', 10, undefined],
        ['1-account-queue-nofsync', 10, undefined],
        ['8-account', undefined, 'store down'],
        ['8-account-queue-nofsync', undefined, 'store down'],
      ],
    )
  })

  it('turns an IMAP perf report into samples, flags missed budgets and keeps the raw report', async () => {
    const report = {
      commands: [
        {
          name: 'select',
          runs: [
            { ms: 5, cpuMs: 4, loop: { lagMaxMs: 2 } },
            { ms: 7, cpuMs: 6, loop: { lagMaxMs: 3 } },
          ],
        },
      ],
      memory: { idlePerSession: { rssBytes: 10240, heapBytes: 2048 } },
      budgets: [
        { name: 'SELECT', pass: true },
        { name: 'FETCH', pass: false },
      ],
    }
    const s = imapSamples(report)
    assert.deepEqual(
      s.map((x) => [x.scenario, x.rep]),
      [
        ['select', 0],
        ['select', 1],
        ['idle-session', 0],
        ['budgets', 0],
      ],
    )
    assert.deepEqual(s[2]?.metrics, { rss_kb: 10, heap_kb: 2 })
    assert.equal(s[3]?.error, 'budgets missed: FETCH')
    assert.equal(imapSamples({ ...report, budgets: [] })[3]?.error, undefined)

    const dir = tmpDir('suite-imap')
    let args: string[] = []
    const ok = await imapRunner(async (a) => {
      args = a
      return JSON.stringify(report)
    }).run(ctx(dir), 0)
    assert.equal(ok.length, 4)
    assert.ok(args.includes('--keep'))
    assert.ok(fs.existsSync(path.join(dir, 'imap-perf.json')))
    const failed = await imapRunner(async () => {
      throw new Error('build failed')
    }).run(ctx(dir), 0)
    assert.equal(failed[0]?.error, 'build failed')
  })

  it('runs imaptest stress against a server and always stops it', async () => {
    const dir = tmpDir('suite-imaptest')
    let stops = 0
    const start = async () => ({ port: 1, stop: async () => void stops++ })
    const ok = await imaptestRunner({ start, stress: async () => STRESS }).run(ctx(dir), 0)
    assert.deepEqual(ok[0]?.metrics, { commands: 1500, commands_per_s: 750, errors: 2 })
    const failed = await imaptestRunner({
      start,
      stress: async () => {
        throw new Error('no docker')
      },
    }).run(ctx(dir), 0)
    assert.equal(failed[0]?.error, 'no docker')
    assert.equal(stops, 2)
  })

  it('starts the conformance IMAP server on a free port', async () => {
    const server = await startImapServer()
    assert.ok(server.port > 0)
    await server.stop()
  })

  it('returns a script stdout, or its exit code and stderr', async () => {
    assert.equal(await nodeOutput(['-e', 'process.stdout.write("hi")']), 'hi')
    await assert.rejects(nodeOutput(['-e', 'console.error("bad"); process.exit(3)']), /exited 3: bad/)
  })
})

describe('bench suite: run', () => {
  const fake = (perRep: boolean, calls: string[], name: string): AreaRunner => ({
    perRep,
    run: async (_ctx, rep) => {
      calls.push(`${name}${rep}`)
      return [{ area: 'smtp', scenario: name, target: 'v4', rep, metrics: { x: rep } }]
    },
  })

  it('runs repetitions outermost, the once-only areas last, and writes the result files', async () => {
    const dir = path.join(tmpDir('suite-run'), 'out')
    const calls: string[] = []
    const runners = {
      smtp: fake(true, calls, 'smtp'),
      outbound: fake(true, calls, 'out'),
      mailbox: fake(true, calls, 'mbx'),
      imap: fake(false, calls, 'imap'),
      imaptest: fake(false, calls, 'test'),
    }
    const r = await runSuite(options(dir, { areas: ['smtp', 'outbound', 'imap'] }), runners, new Sink(), () => ({
      m: 1,
    }))
    assert.deepEqual(calls, ['smtp0', 'out0', 'smtp1', 'out1', 'imap0'])
    assert.equal(r.machine.length, 2)
    for (const f of ['samples.json', 'summary.json', 'summary.md', 'machine.json'])
      assert.ok(fs.existsSync(path.join(dir, f)), f)

    const log = new Sink()
    const out = tmpDir('suite-main')
    const m = await main(
      ['--reps', '1', '--areas', 'smtp,imaptest', '--only', '2k-1msg-c50', '--out', out],
      log,
      runners,
    )
    assert.equal(m.samples.length, 2)
    assert.match(log.text, /summary\.md/)
    await assert.rejects(main(['--areas', 'nope'], log, runners), /unknown area nope/)
  })
})
