import { beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { closedPort, waitFor } from '@haraka/testing'
import { readSamples, rssAt, usageBetween, type Sample } from '../../bench/lib/perfstats.ts'
import { startServer, waitForBanner } from '../../bench/lib/server.ts'
import { IMAP_PERF_PORT, MAILBOX_PORT } from '../../bench/lib/ports.ts'
import { v3Target, v4Target, type Target } from '../../bench/lib/targets.ts'
import { instances, setup, writeInstance, noopCount, realTools } from '../../bench/lib/v3.ts'
import { v4Port } from '../../bench/lib/v4.ts'
import { formatRun, ratio, ratios, regressions, verdict, type RunResult } from '../../bench/lib/report.ts'
import { knownTargets, machine, main, runScenario, type Scenario } from '../../bench/run.ts'
import { Sink, tmpDir, writeTree } from '../support/tmp.ts'

const fakeServer = path.join(import.meta.dirname, '..', 'support', 'fake-smtp.ts')
/** Released by the kernel just now: a fixed port can be some other connection's ephemeral port on Linux. */
let ports: number[] = []
let dead = 0
beforeEach(async () => {
  dead = await closedPort()
  const servers = Array.from({ length: 6 }, () => net.createServer())
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.listen(0, '127.0.0.1', r))))
  ports = servers.map((s) => (s.address() as net.AddressInfo).port)
  await Promise.all(servers.map((s) => new Promise((r) => s.close(r))))
})
const fakeTarget = (name = 'fake'): Target => ({
  name,
  prepare: (plugins, statsDir) => {
    if (plugins === 'missing') return { unavailable: 'no such plugin set' }
    const port = plugins === 'dead' ? dead : (ports.shift() as number)
    const args = plugins === 'dead' ? ['-e', ''] : [fakeServer, String(port)]
    return { port, command: { command: process.execPath, args, env: { PERFSTATS_DIR: statsDir } } }
  },
})

const sample = (t: number, pid: number, rss: number, cpu = 10): Sample => ({
  t,
  pid,
  user_ms: cpu,
  sys_ms: 1,
  rss,
  eld_p99_ms: 12,
})

describe('perfstats samples', () => {
  it('reads stats-<pid>.jsonl files in time order and sums usage in a window', () => {
    const dir = tmpDir('ps')
    writeTree(dir, {
      'stats-1.jsonl': `${JSON.stringify(sample(3000, 1, 2 ** 20))}\n${JSON.stringify(sample(1000, 1, 2 ** 21))}\n`,
      'stats-2.jsonl': `${JSON.stringify(sample(2000, 2, 2 ** 20))}\n`,
      'other.txt': 'ignored',
    })
    const samples = readSamples(dir)
    assert.deepEqual(
      samples.map((s) => s.t),
      [1000, 2000, 3000],
    )
    assert.deepEqual(usageBetween(samples, 1000, 3000), { samples: 2, cpu_ms: 22, rss_max_mb: 2, eld_p99_ms: 2 })
    assert.equal(usageBetween(samples, 5000, 6000).eld_p99_ms, 0)
    assert.equal(rssAt(samples, 2500), 2 ** 21 + 2 ** 20)
    assert.deepEqual(readSamples(path.join(dir, 'missing')), [])
  })
})

describe('server process', () => {
  it('times out waiting for a greeting, and stops a server that already exited', async () => {
    await assert.rejects(waitForBanner(1, 150), /no greeting on 127.0.0.1:1/)
    const s = startServer({ command: process.execPath, args: ['-e', 'console.log("hi")'] })
    await new Promise((r) => s.child.once('exit', r))
    await s.stop()
    assert.match(s.output(), /hi/)
  })

  it('treats a non-SMTP greeting and a silent server as not ready', async () => {
    const net = await import('node:net')
    const http = net.createServer((c) => c.end('HTTP/1.1 400\r\n'))
    const silent = net.createServer(() => {})
    await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r))
    await assert.rejects(waitForBanner((http.address() as { port: number }).port, 150))
    await assert.rejects(waitForBanner((silent.address() as { port: number }).port, 900))
    http.close()
    silent.close()
  })

  it('escalates to SIGKILL when SIGTERM is ignored', async () => {
    const s = startServer({
      command: process.execPath,
      args: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); console.log("up")'],
    })
    await waitFor(() => s.output().includes('up'), 'the child to start')
    await s.stop()
    assert.equal(s.child.signalCode, 'SIGKILL')
  })
})

describe('targets', () => {
  it('starts v3 from an instance dir, or says why it cannot', () => {
    const root = tmpDir('v3t')
    const bin = path.join(root, 'haraka')
    assert.match(JSON.stringify(v3Target(root, bin).prepare('nope', '/s')), /no v3 instance for plugin set/)
    assert.match(JSON.stringify(v3Target(root, bin).prepare('none', '/s')), /bench:setup/)
    writeTree(root, { haraka: '', 'none/config/plugins': '' })
    const prepared = v3Target(root, bin).prepare('none', '/stats')
    assert.ok('command' in prepared)
    assert.equal(prepared.port, 24525)
    assert.deepEqual(prepared.command.args, [bin, '-c', path.join(root, 'none')])
    assert.equal(prepared.command.env?.PERFSTATS_DIR, '/stats')
    assert.deepEqual(v4Target.prepare('none', '/s'), { unavailable: 'the v4 server is not built yet' })
  })

  it('writes each v3 instance: config, plugins, no-op copies and a TLS key', () => {
    const root = tmpDir('v3i')
    const calls: string[][] = []
    const exec = (command: string, args: string[]) => calls.push([command, ...args])
    const dirs = setup(root, { exec }, path.join(root, 'missing-bin'))
    assert.equal(calls[0]?.[0], 'npm')
    assert.equal(dirs.length, instances.length)
    const noop = path.join(root, 'noop50')
    assert.equal(fs.readdirSync(path.join(noop, 'plugins')).filter((f) => f.startsWith('noop_')).length, noopCount)
    assert.match(fs.readFileSync(path.join(root, 'real', 'config', 'helo.checks.ini'), 'utf8'), /forward_dns=false/)
    assert.match(fs.readFileSync(path.join(root, 'tls', 'config', 'smtp.ini'), 'utf8'), /listen=127.0.0.1:24528/)
    assert.ok(calls.some((c) => c[0] === 'openssl' && c.includes(path.join(root, 'tls', 'config', 'tls_key.pem'))))
    assert.ok(fs.existsSync(path.join(root, 'none', 'plugins', 'queue_drain.js')))
    calls.length = 0
    setup(root, { exec }, fakeServer)
    assert.ok(!calls.some((c) => c[0] === 'npm'))
    assert.equal(writeInstance(instances[0] as (typeof instances)[0], root, { exec }), path.join(root, 'none'))
    realTools.exec(process.execPath, ['-e', ''])
    assert.throws(() => realTools.exec(process.execPath, ['-e', 'process.exit(2)']))
  })

  it('knows the v3 and v4 targets and records the machine', () => {
    assert.deepEqual(
      Object.values(knownTargets).map((make) => make().name),
      ['v3', 'v4'],
    )
    assert.equal(typeof machine().nproc, 'number')
  })

  it('keeps every fixed port below the ephemeral range, inside the range the EC2 user-data reserves', () => {
    const fixed = [...instances.map((i) => i.port), ...instances.map(v4Port), MAILBOX_PORT, IMAP_PERF_PORT]
    for (const port of fixed) assert.ok(port < 32768, `port ${port} is inside the ephemeral range 32768–60999`)
    const userData = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'bench', 'ec2', 'user-data.sh'), 'utf8')
    const reserved = /ip_local_reserved_ports = (\d+)-(\d+)/.exec(userData)
    assert.ok(reserved, 'user-data.sh reserves a port range')
    const [from, to] = reserved.slice(1).map(Number) as [number, number]
    for (const port of fixed) assert.ok(port >= from && port <= to, `port ${port} is outside ${from}-${to}`)
  })
})

const run = (results: RunResult['results']): RunResult => ({ started: 's', machine: { nproc: 1 }, results })

describe('report', () => {
  it('orients every ratio so that >= 1 means v4 is at least as good', () => {
    assert.equal(ratio('msgs_per_s', 200, 100), 2)
    assert.equal(ratio('cpu_ms_per_msg', 0.1, 0.2), 2)
    const r = run([
      { scenario: 'a', target: 'v3', metrics: { msgs_per_s: 100, cpu_ms_per_msg: 0.2, p99_ms: 0 } },
      { scenario: 'a', target: 'v4', metrics: { msgs_per_s: 50, cpu_ms_per_msg: 0.1 } },
      { scenario: 'b', target: 'v3', metrics: { msgs_per_s: 1 } },
      { scenario: 'b', target: 'v4', unavailable: 'later' },
    ])
    assert.deepEqual(
      ratios(r).map((x) => [x.scenario, x.metric, x.ratio]),
      [
        ['a', 'msgs_per_s', 0.5],
        ['a', 'cpu_ms_per_msg', 2],
      ],
    )
    const v = verdict(r, [])
    assert.equal(v.ok, false)
    assert.match(v.reasons[0] as string, /a msgs_per_s: v4\/v3 ratio 0.500 < 1.0/)
    const text = formatRun(r)
    assert.match(text, /^b +v4 +skipped: later$/m)
    assert.match(text, /v4\/v3 ratios \(>= 1.0/)
  })

  it('flags a >5% CPU or RSS regression against the median of earlier runs', () => {
    const at = (cpu: number, kb?: number) =>
      run([{ scenario: 'a', target: 'v4', metrics: { cpu_ms_per_msg: cpu, rss_per_conn_kb: kb } }])
    const previous = [at(1), at(2), at(10), at(1, 10), run([])]
    const found = regressions(at(1.5, 10.4), previous.slice(0, 3))
    assert.deepEqual(found, [])
    assert.deepEqual(
      regressions(at(2.2, 11), previous).map((r) => [r.metric, r.baseline]),
      [
        ['cpu_ms_per_msg', 1.5],
        ['rss_per_conn_kb', 10],
      ],
    )
    const failed = run([{ scenario: 'x', target: 'v3', error: 'boom' }])
    assert.deepEqual(verdict(failed, []).reasons, ['v3 x failed: boom'])
    assert.match(formatRun(failed), /ERROR: boom/)
    assert.match(formatRun(run([])), /ratios: none/)
    assert.match(verdict(at(3), previous).reasons.join(), /above the median/)
  })
})

describe('scenario runner', () => {
  const opt = () => ({ warmup: 0.2, duration: 0.5, outDir: tmpDir('bench'), settleMs: 250 })

  it('measures a load scenario inside the server', async () => {
    const r = await runScenario(
      fakeTarget(),
      { name: 'load', plugins: 'none', load: { conns: 2, msgs: 5, procs: 1 } },
      opt(),
    )
    assert.equal(r.error, undefined)
    assert.ok((r.metrics?.msgs_per_s ?? 0) > 0)
    assert.ok((r.metrics?.cpu_ms_per_msg ?? 0) > 0)
    assert.ok(r.metrics?.p99_ms !== undefined)
  })

  it('measures RSS per idle connection', async () => {
    const r = await runScenario(fakeTarget(), { name: 'idle', plugins: 'none', idle: { n: 50, hold: 0.3 } }, opt())
    assert.equal(r.error, undefined)
    assert.equal(typeof r.metrics?.rss_per_conn_kb, 'number')
  })

  it('reports unavailable targets and servers that never answer', async () => {
    const scenario: Scenario = { name: 's', plugins: 'missing', load: {} }
    assert.equal((await runScenario(fakeTarget(), scenario, opt())).unavailable, 'no such plugin set')
    const dead = await runScenario(fakeTarget(), { ...scenario, plugins: 'dead' }, { ...opt(), bannerTimeoutMs: 100 })
    assert.match(dead.error ?? '', /no greeting/)
    const idleDead = await runScenario(
      fakeTarget(),
      { name: 'i', plugins: 'dead', idle: { n: 1, hold: 0 } },
      { ...opt(), bannerTimeoutMs: 100 },
    )
    assert.match(idleDead.error ?? '', /no greeting/)
  })

  it('runs the CLI over a scenario file and gates on earlier runs', async () => {
    const dir = tmpDir('benchcli')
    const scenarios = path.join(dir, 'scenarios.json')
    fs.writeFileSync(
      scenarios,
      JSON.stringify({
        warmup: 0,
        duration: 0.3,
        scenarios: [
          { name: 'a', plugins: 'none', load: { conns: 1, msgs: 2 } },
          { name: 'b', plugins: 'missing' },
        ],
      }),
    )
    const baseline = path.join(dir, 'baseline.json')
    fs.writeFileSync(
      baseline,
      JSON.stringify(run([{ scenario: 'a', target: 'v4', metrics: { cpu_ms_per_msg: 1e-9 } }])),
    )
    const targets = { v3: () => fakeTarget('v3'), v4: () => fakeTarget('v4') }
    const out = new Sink()
    const args = ['--scenarios', scenarios, '--out', dir, '--only', 'a,b']
    assert.equal(await main([...args, '--targets', 'v3', '--warmup', '0', '--duration', '0.3'], out, targets), 0)
    assert.match(out.text, /bench: ok/)
    assert.equal(await main([...args, '--baseline', baseline], out, targets), 1)
    assert.match(out.text, /bench: FAILED/)
    await assert.rejects(main([...args, '--targets', 'v9'], out, targets), /unknown target v9/)
  })
})
