import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createLogger, textSink } from '#core'
import { waitFor } from '@haraka/testing'
import { suite } from 'haraka-suite'
import { checkConfig, configDir, guardProcess, main, runDaemon, stopOnSignals, unreadable } from '../src/cli.ts'
import { SUITE_COMMANDS } from '../src/extension.ts'
import { processTitle, supervise, WORKER_READY, WORKER_SEMI_SPACE_MB, workerExecArgv } from '../src/supervisor.ts'
import { Client } from './support.ts'

const versionOf = (dir: string): string => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
const work = path.join(import.meta.dirname, '..', '..', '..', '..', '.work')
const lines: string[] = []
const log = createLogger({ sinks: [textSink((l) => void lines.push(l))], level: 'debug' }, { scope: 'boot' })

const io = () => {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (t: string) => void out.push(t),
      err: (t: string) => void err.push(t),
      fetch: (async (url: string) =>
        String(url).endsWith('/known')
          ? new Response('{"id":"known"}')
          : String(url).endsWith('/broken')
            ? new Response('x', { status: 500 })
            : new Response('', { status: 404 })) as typeof fetch,
    },
  }
}

describe('the haraka CLI', () => {
  let root: string
  before(() => {
    fs.mkdirSync(work, { recursive: true })
    root = fs.mkdtempSync(path.join(work, 'cli-'))
    fs.mkdirSync(path.join(root, 'config'))
    fs.mkdirSync(path.join(root, 'plugins'))
    fs.writeFileSync(path.join(root, 'plugins', 'present.js'), 'exports.hook_rcpt = (next) => next()\n')
    fs.writeFileSync(path.join(root, 'config', 'smtp.ini'), '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
    fs.writeFileSync(path.join(root, 'config', 'http.ini'), '[main]\nenabled=false\n[admin]\ntoken=t\n')
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'present\n')
  })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  it("hands the suite's auth and blob subcommands to their packages", async () => {
    const a = io()
    assert.equal(await main(['blob', 'nope'], a.io, [suite]), 2)
    assert.match(a.err.join(''), /usage: haraka blob /)
    const pack = fs.mkdtempSync(path.join(work, 'pack-'))
    try {
      assert.equal(await main(['blob', 'verify', pack], a.io, [suite]), 0)
      assert.match(a.out.join(''), /blobs 0/)
    } finally {
      fs.rmSync(pack, { recursive: true, force: true })
    }
    assert.equal(await main(['auth', 'frobnicate'], a.io, [suite]), 2)
    assert.match(a.err.join(''), /usage: haraka auth /)
    // without the suite each names what runs it
    for (const command of SUITE_COMMANDS) {
      const mta = io()
      assert.equal(await main([command, '-c', root], mta.io), 2)
      assert.match(
        mta.err.join(''),
        new RegExp(`^haraka ${command} is a haraka-suite command: install haraka-suite and run the haraka command`),
      )
    }
  })

  it('usage texts name the command that ran', async () => {
    const usages = [['--help'], ['nope'], ['-p', '--help'], ['-t', '--help'], ['shaping'], ['shaping', 'classify']]
    for (const argv of [...usages, ['store'], ['quickstart', '--help']]) {
      const a = io()
      await main(argv, { ...a.io, command: 'haraka-suite' }, [suite])
      const text = a.out.join('') + a.err.join('')
      assert.match(text, /usage:( |\n {2})haraka-suite /, argv.join(' '))
      assert.doesNotMatch(text, /\bharaka /, argv.join(' '))
    }
  })

  it('--version, --help, unknown commands', async () => {
    const a = io()
    const pkg = path.join(import.meta.dirname, '..')
    assert.equal(await main(['--version'], a.io), 0)
    assert.equal(a.out.join(''), `haraka ${versionOf(pkg)}\n`)
    const withSuite = io()
    assert.equal(await main(['--version'], withSuite.io, [suite]), 0)
    assert.equal(
      withSuite.out.join(''),
      `haraka ${versionOf(pkg)}\nharaka-suite ${versionOf(path.join(pkg, '..', 'suite'))}\n`,
    )
    assert.equal(await main(['--help'], a.io), 0)
    assert.match(a.out.join(''), /haraka config check/)
    assert.equal(await main(['frobnicate'], a.io), 2)
    assert.match(a.err.join(''), /unknown command frobnicate/)
    const option = io()
    assert.equal(await main(['--graceful', '-c', root], option.io), 2)
    assert.match(option.err.join(''), /^Unknown option '--graceful'.*\nusage:\n/s)
    // v3's long form of -c
    assert.equal(await main(['config', 'check', '--configs', root], a.io), 0)
    // as v3, no arguments print the usage and start nothing; the server needs -c
    const none = io()
    assert.equal(await main([], none.io), 2)
    assert.match(none.err.join(''), /^usage:\n {2}haraka -c <dir>/)
    // the default io writes to the process's own stdout and stderr
    assert.equal(await main(['--version']), 0)
    assert.equal(await main(['frobnicate']), 2)
  })

  it('a fresh process prints nothing before --version, --help, config check and the queue flags', () => {
    const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts')
    const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
    const version = run('--version')
    assert.equal(version.stdout, `haraka ${versionOf(path.join(import.meta.dirname, '..'))}\n`)
    assert.equal(version.stderr, '')
    assert.match(run('--help').stdout, /^usage:\n {2}haraka -c <dir>/)
    assert.equal(run('config', 'check', '-c', root).stdout, `config OK (${path.join(root, 'config')})\n`)
    assert.equal(run('--qlist', '-c', root).stdout, '')
  })

  it('config check passes a good config and names every problem in a bad one', async () => {
    const a = io()
    assert.equal(await main(['config', 'check', '-c', root], a.io), 0)
    assert.match(a.out.join(''), /config OK/)
    assert.equal(configDir(root), path.join(root, 'config'))
    assert.equal(configDir(path.join(root, 'config')), path.join(root, 'config'))
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'present\nmissing_plugin\n[bogus:x]\n')
    const b = io()
    assert.equal(await main(['config', 'check', '-c', root], b.io), 1)
    assert.match(b.err.join(''), /plugins: config\/plugins line 3/)
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'present\nmissing_plugin\nmax_unrecognized_commands\n')
    const missing = (await checkConfig(path.join(root, 'config'))).problems.join('\n')
    assert.match(missing, /plugin missing_plugin: .*not found/)
    // v3's renamed names are checked under the new name, which haraka installs (haraka-plugin-limit)
    assert.doesNotMatch(missing, /plugin (limit|max_unrecognized_commands):/)
    fs.writeFileSync(path.join(root, 'config', 'smtp.ini'), '[main]\nnodes=many\n[listener:mx]\nport=x\n')
    const { problems } = await checkConfig(path.join(root, 'config'))
    assert.match(problems.join('\n'), /nodes must be/)
    assert.match(problems.join('\n'), /listener:mx/)
    fs.writeFileSync(path.join(root, 'config', 'smtp.ini'), '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'present\n')
  })

  it('config check accepts the built-in plugins quickstart writes', async () => {
    fs.writeFileSync(path.join(root, 'config', 'plugins'), 'spf\ndkim\ndkim_sign\nimip\npresent\n')
    try {
      assert.deepEqual((await checkConfig(path.join(root, 'config'), [suite])).problems, [])
      // imip is the suite's: the MTA alone names what runs it, unless the install has its own
      assert.match(
        (await checkConfig(path.join(root, 'config'))).problems.join('\n'),
        /plugin imip: config\/plugins names imip, a haraka-suite plugin: install haraka-suite/,
      )
      fs.writeFileSync(path.join(root, 'plugins', 'imip.js'), 'exports.hook_rcpt = (next) => next()\n')
      assert.deepEqual((await checkConfig(path.join(root, 'config'))).problems, [])
    } finally {
      fs.rmSync(path.join(root, 'plugins', 'imip.js'), { force: true })
      fs.writeFileSync(path.join(root, 'config', 'plugins'), 'present\n')
    }
  })

  it('config check refuses a directory that does not exist, instead of passing an empty config', async () => {
    const a = io()
    const missing = path.join(root, 'nowhere')
    assert.equal(await main(['config', 'check', '-c', missing], a.io), 1)
    assert.match(a.err.join(''), new RegExp(`${missing}.*does not exist`))
    assert.equal(a.out.join(''), '')
  })

  it('config check on a directory without any config file says so, instead of OK', async () => {
    const a = io()
    const empty = fs.mkdtempSync(path.join(work, 'empty-'))
    try {
      assert.equal(await main(['config', 'check', '-c', empty], a.io), 1)
      assert.equal(a.err.join(''), `config directory ${empty} has no config files (haraka -i ${empty} writes one)\n`)
      assert.equal(a.out.join(''), '')
      fs.writeFileSync(path.join(empty, '.DS_Store'), '')
      fs.mkdirSync(path.join(empty, 'dkim'))
      assert.equal(await main(['config', 'check', '-c', empty], a.io), 1, 'a dot file or a directory is no config')
      fs.writeFileSync(path.join(empty, 'me'), 'x\n')
      assert.equal(await main(['config', 'check', '-c', empty], a.io), 0)
    } finally {
      fs.rmSync(empty, { recursive: true, force: true })
    }
  })

  it('-c <dir> that does not exist fails before anything is made', async () => {
    const a = io()
    const missing = path.join(root, 'nowhere')
    assert.equal(await main(['-c', missing], a.io), 1)
    assert.equal(a.err.join(''), `config directory ${missing} does not exist (haraka -i ${missing} writes one)\n`)
    assert.equal(fs.existsSync(missing), false)
    const withSuite = io()
    assert.equal(await main(['-c', missing], withSuite.io, [suite]), 1)
    assert.match(withSuite.err.join(''), / \(haraka -i \S+ or haraka quickstart <domain> writes one\)\n$/)
    assert.equal(fs.existsSync(missing), false)
  })

  it('an install the user may not read: one line naming config/, exit 1', {
    skip: process.getuid?.() === 0 && 'root reads anywhere',
  }, async () => {
    const locked = fs.mkdtempSync(path.join(work, 'locked-'))
    fs.mkdirSync(path.join(locked, 'config'))
    fs.writeFileSync(path.join(locked, 'config', 'me'), 'x\n')
    const denied = (p: string) => `cannot read ${p}: permission denied (run as the service user, e.g. sudo -u haraka)\n`
    try {
      // the install root unreadable (mode 750, another user): config/ cannot even be seen
      fs.chmodSync(locked, 0o000)
      assert.equal(configDir(locked), path.join(locked, 'config'))
      for (const argv of [
        ['config', 'check', '-c', locked],
        ['-c', locked],
      ]) {
        const a = io()
        assert.equal(await main(argv, a.io), 1)
        assert.equal(a.err.join(''), denied(path.join(locked, 'config')))
      }
      // the root readable, config/ not
      fs.chmodSync(locked, 0o755)
      fs.chmodSync(path.join(locked, 'config'), 0o000)
      const b = io()
      assert.equal(await main(['config', 'check', '-c', locked], b.io), 1)
      assert.equal(b.err.join(''), denied(path.join(locked, 'config')))
    } finally {
      fs.chmodSync(locked, 0o755)
      fs.chmodSync(path.join(locked, 'config'), 0o755)
      fs.rmSync(locked, { recursive: true, force: true })
    }
  })

  it('unreadable: one line for a missing or forbidden path, null for anything else', () => {
    const missing = path.join(root, 'nowhere')
    const enoent = (() => {
      try {
        fs.readFileSync(missing)
      } catch (err) {
        return err
      }
    })()
    assert.equal(unreadable(enoent), `cannot read ${missing}: no such file or directory`)
    assert.equal(unreadable(new Error('boom')), null)
  })

  it('explain asks the admin API with the operator token', async () => {
    const a = io()
    assert.equal(await main(['explain', 'known', '-c', root], a.io), 0)
    assert.equal(a.out.join(''), '{"id":"known"}')
    assert.equal(await main(['explain', 'unknown', '-c', root], a.io), 1)
    assert.match(a.err.join(''), /no record of unknown/)
    assert.equal(await main(['explain', 'broken', '-c', root], a.io), 1)
    assert.match(a.err.join(''), /answered 500/)
  })

  it('the process guard logs dropped rejections and exits on an uncaught exception', () => {
    const exits: number[] = []
    const guard = guardProcess(log, (code) => void exits.push(code))
    guard.rejected(new Error('dropped'))
    guard.rejected('plain')
    guard.uncaught(new Error('broken'))
    guard.off()
    assert.deepEqual(exits, [1])
    assert.ok(lines.some((l) => /unhandled rejection: Error: dropped/.test(l)))
    assert.ok(lines.some((l) => /uncaught exception, exiting: broken/.test(l)))
  })

  it('runs the daemon in one process (nodes=0) and drains on stop', async () => {
    const before = new Set([...process.listeners('SIGHUP'), ...process.listeners('SIGUSR2')])
    const seen = lines.length
    const daemon = await runDaemon(path.join(root, 'config'), log, 'unused', [], () => 0)
    assert.deepEqual(
      lines
        .slice(seen)
        .filter((l) => /root/.test(l))
        .map((l) => l.replace(/^.*?running/, 'running')),
      [
        'running as root: run Haraka as an unprivileged user (https://harakamail.com/start/mail-server#run-it-as-a-service)',
      ],
    )
    // call the handlers: a real SIGUSR2 also triggers node's diagnostic report (--report-signal)
    for (const sig of ['SIGHUP', 'SIGUSR2'] as const)
      for (const l of process.listeners(sig)) if (!before.has(l)) (l as () => void)()
    assert.ok(lines.some((l) => /SIGUSR2 ignored/.test(l)))
    await daemon.stop()
    for (const sig of ['SIGHUP', 'SIGUSR2'] as const)
      for (const l of process.listeners(sig)) if (!before.has(l)) process.off(sig, l)
  })
})

const until = (done: () => boolean, what: string) => waitFor(done, what, { timeoutMs: 30_000 })
const isReady = (pid: number) => lines.some((l) => l.includes(`ready pid=${pid}`))

describe('the supervisor (00 §3.2.6)', () => {
  let script: string
  let flag: string
  // Workers are killed mid-run; one writing its V8 coverage file as it dies leaves an empty file that voids the report.
  const coverage = process.env.NODE_V8_COVERAGE
  before(() => {
    delete process.env.NODE_V8_COVERAGE
    fs.mkdirSync(work, { recursive: true })
    script = path.join(work, `worker-${process.pid}.mjs`)
    flag = path.join(work, `crashed-${process.pid}`)
    fs.writeFileSync(
      script,
      `import fs from 'node:fs'
const flag = process.argv[2]
if (process.env.HARAKA_WORKER === '1' && (!fs.existsSync(flag) || fs.readFileSync(flag, 'utf8').length < 2)) { fs.appendFileSync(flag, 'x'); process.exit(3) }
process.on('SIGHUP', () => fs.appendFileSync(flag + '.hup', process.env.HARAKA_WORKER + (process.env.HARAKA_REUSEPORT ?? '')))
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
process.send(${JSON.stringify(WORKER_READY)})
`,
    )
  })
  after(() => {
    if (coverage !== undefined) process.env.NODE_V8_COVERAGE = coverage
    for (const f of [script, flag, `${flag}.hup`]) fs.rmSync(f, { force: true })
  })

  for (const mode of ['reuseport', 'cluster'] as const) {
    it(`${mode}: starts N workers, restarts a crashed one, reloads and stops them`, async () => {
      fs.rmSync(flag, { force: true })
      fs.rmSync(`${flag}.hup`, { force: true })
      const sup = supervise({
        workers: 2,
        exec: script,
        args: [flag],
        drainMs: 100,
        log,
        restartDelayMs: 20,
        ...(mode === 'reuseport' ? { platform: 'linux' } : { mode }),
      })
      // a failed assertion must still stop the workers: they inherit the test's stdout and would hold the runner open
      try {
        // worker 1 crashed twice; then both run and handle SIGHUP
        await until(() => sup.pids().length === 2 && sup.pids().every(isReady), 'two ready workers')
        assert.equal(fs.readFileSync(flag, 'utf8'), 'xx')
        sup.reload()
        // each worker appends its id, and in reuseport mode HARAKA_REUSEPORT too
        const hupLength = mode === 'reuseport' ? 4 : 2
        await until(
          () => fs.readFileSync(`${flag}.hup`, { flag: 'a+' }).length >= hupLength,
          'every worker to handle SIGHUP',
        )
        const hup = fs.readFileSync(`${flag}.hup`, 'utf8')
        assert.match(hup, /1/)
        assert.match(hup, /2/)
        if (mode === 'reuseport') assert.match(hup, /11|21/)
        const old = sup.pids()
        // restart() resolves once the last worker has exited, and an exit starts its replacement synchronously
        await sup.restart()
        assert.equal(sup.pids().length, 2)
        assert.ok(sup.pids().every((p) => !old.includes(p)))
        assert.ok(lines.some((l) => /worker 2 restarting/.test(l)))
      } finally {
        await sup.stop()
      }
      assert.equal(sup.pids().length, 0)
      assert.ok(lines.some((l) => /\[supervisor\].*worker 1 exited code=3/.test(l)))
    })
  }

  it("caps each worker's young generation unless the operator set it", async () => {
    const argv = path.join(work, `argv-${process.pid}.mjs`)
    const out = path.join(work, `argv-${process.pid}.json`)
    fs.writeFileSync(
      argv,
      // written aside and renamed, so the test never reads a half-written file
      "import fs from 'node:fs'\nconst out = process.argv[2]\nfs.writeFileSync(out + '.tmp', JSON.stringify(process.execArgv))\nfs.renameSync(out + '.tmp', out)\nprocess.on('SIGTERM', () => process.exit(0))\nsetInterval(() => {}, 1000)\n",
    )
    try {
      const sup = supervise({ workers: 1, exec: argv, args: [out], drainMs: 100, log, platform: 'linux' })
      try {
        await until(() => fs.existsSync(out), 'the worker to write its execArgv')
        assert.ok(JSON.parse(fs.readFileSync(out, 'utf8')).includes(`--max-semi-space-size=${WORKER_SEMI_SPACE_MB}`))
      } finally {
        await sup.stop()
      }
    } finally {
      for (const f of [argv, out]) fs.rmSync(f, { force: true })
    }
    assert.deepEqual(workerExecArgv(['--x'], '--max_semi_space_size=16'), ['--x'])
    assert.deepEqual(workerExecArgv(['--max-semi-space-size=2']), ['--max-semi-space-size=2'])
  })

  it('holds a reload for a starting worker until it is ready', async () => {
    fs.writeFileSync(flag, 'xx')
    fs.rmSync(`${flag}.hup`, { force: true })
    const sup = supervise({ workers: 2, exec: script, args: [flag], drainMs: 100, log, mode: 'cluster' })
    try {
      const pids = sup.pids()
      // the workers are still starting: SIGHUP now would end them (its default action)
      sup.reload()
      await until(() => fs.readFileSync(`${flag}.hup`, { flag: 'a+' }).length >= 2, 'both workers to handle SIGHUP')
      assert.deepEqual([...fs.readFileSync(`${flag}.hup`, 'utf8')].sort(), ['1', '2'])
      assert.deepEqual(sup.pids(), pids)
    } finally {
      await sup.stop()
    }
  })

  it('runDaemon supervises workers when nodes > 0', async () => {
    const dir = fs.mkdtempSync(path.join(work, 'nodes-'))
    fs.writeFileSync(path.join(dir, 'smtp.ini'), '[main]\nnodes=1\ndrain_timeout=100ms\n')
    fs.writeFileSync(path.join(dir, 'services'), 'store\n')
    fs.writeFileSync(path.join(dir, 'store.ini'), '[main]\nsearch=none\n[processes]\ncount=1\n')
    // this worker gets the daemon's own arguments (-c <dir>), so it must not write files named after them
    const quiet = path.join(work, `quiet-${process.pid}.mjs`)
    fs.writeFileSync(
      quiet,
      "process.on('SIGTERM', () => process.exit(0))\nprocess.on('SIGHUP', () => {})\nsetInterval(() => {}, 1000)\n",
    )
    const before = new Set([...process.listeners('SIGHUP'), ...process.listeners('SIGUSR2')])
    const daemon = await runDaemon(dir, log, quiet, [suite])
    // the supervisor runs the store processes and the notifier hub its workers share
    for (const socket of ['store-0.sock', 'notifier.sock'])
      assert.ok(fs.existsSync(path.join(dir, 'store', 'sockets', socket)), socket)
    // the handlers, called directly: a real SIGUSR2 also triggers node's diagnostic report (--report-signal)
    for (const sig of ['SIGHUP', 'SIGUSR2'] as const)
      for (const l of process.listeners(sig)) if (!before.has(l)) (l as () => void)()
    assert.ok(lines.some((l) => /worker 1 restarting/.test(l)))
    await daemon.stop()
    for (const sig of ['SIGHUP', 'SIGUSR2'] as const)
      for (const l of process.listeners(sig)) if (!before.has(l)) process.off(sig, l)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(quiet, { force: true })
  })

  it('stop kills a worker that does not drain in time', async () => {
    const stubborn = path.join(work, `stubborn-${process.pid}.mjs`)
    const termed = path.join(work, `stubborn-${process.pid}.term`)
    fs.writeFileSync(
      stubborn,
      `import fs from 'node:fs'
process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(termed)}, ''))
setInterval(() => {}, 1000)
process.send(${JSON.stringify(WORKER_READY)})
`,
    )
    try {
      const sup = supervise({ workers: 1, exec: stubborn, args: [], drainMs: 0, log, platform: 'linux' })
      const [pid] = sup.pids() as [number]
      await until(() => isReady(pid), 'the worker to ignore SIGTERM')
      await sup.stop()
      assert.ok(fs.existsSync(termed), 'the worker got SIGTERM first')
      assert.equal(sup.pids().length, 0)
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally {
      for (const f of [stubborn, termed]) fs.rmSync(f, { force: true })
    }
  })

  it('haraka -c <dir> returns the daemon; SIGTERM drains it and exits 0', async () => {
    const dir = fs.mkdtempSync(path.join(work, 'main-'))
    try {
      fs.writeFileSync(
        path.join(dir, 'smtp.ini'),
        '[main]\ndrain_timeout=100ms\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      )
      fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
      fs.writeFileSync(path.join(dir, 'log.ini'), '[main]\nlevel=emerg\n')
      const a = io()
      const daemon = await main(['-c', dir], a.io)
      assert.notEqual(typeof daemon, 'number')
      const exited = new Promise<number>((resolve) => stopOnSignals(daemon as never, resolve))
      process.emit('SIGTERM')
      assert.equal(await exited, 0)
      const failing = new Promise<number>((resolve) =>
        stopOnSignals({ server: null, stop: () => Promise.reject(new Error('x')) }, resolve),
      )
      process.emit('SIGINT')
      process.emit('SIGTERM')
      assert.equal(await failing, 1)
      for (const l of process.listeners('SIGHUP')) process.off('SIGHUP', l)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a single-process server answers SMTP through runDaemon', async () => {
    const dir = fs.mkdtempSync(path.join(work, 'daemon-'))
    fs.writeFileSync(path.join(dir, 'smtp.ini'), '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
    fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
    fs.writeFileSync(path.join(dir, 'log.ini'), '[main]\nlevel=emerg\n')
    const seen = lines.length
    const title = process.title
    const daemon = await runDaemon(dir, log, 'unused', [], () => 1000)
    // Node 24 names the main thread MainThread, which `ss -p` and `top` show on Linux until the title is set
    assert.equal(process.title, 'haraka')
    process.title = title
    assert.ok(!lines.slice(seen).some((l) => /running as root/.test(l)))
    const c = await Client.connect(daemon.server?.listeners[0]?.port as number)
    assert.match(await c.read(), /^220 /)
    c.close()
    await daemon.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it("v3's process_title plugin still sets its own title under runDaemon", async () => {
    const dir = fs.mkdtempSync(path.join(work, 'daemon-'))
    fs.writeFileSync(path.join(dir, 'smtp.ini'), '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
    fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=false\n')
    fs.writeFileSync(path.join(dir, 'log.ini'), '[main]\nlevel=emerg\n')
    fs.writeFileSync(path.join(dir, 'plugins'), 'process_title\n')
    const title = process.title
    const daemon = await runDaemon(dir, log, 'unused', [], () => 1000)
    try {
      await waitFor(() => /^Haraka cn=/.test(process.title), 'the process_title title')
    } finally {
      await daemon.stop()
      process.title = title
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('titles a supervised worker with its number', () => {
    assert.equal(processTitle({}), 'haraka')
    assert.equal(processTitle({ HARAKA_WORKER: '2' }), 'haraka worker 2')
  })
})
