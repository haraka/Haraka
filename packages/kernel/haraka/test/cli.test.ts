import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createLogger, textSink } from '#core'
import { waitFor } from '@haraka/testing'
import { suite } from 'haraka-suite'
import { checkConfig, configDir, guardProcess, main, runDaemon, stopOnSignals, unreadable } from '../src/cli.ts'
import { SUITE_COMMANDS } from '../src/extension.ts'
import { processTitle, supervise, WORKER_READY, WORKER_SEMI_SPACE_MB, workerExecArgv } from '../src/supervisor.ts'
import { createServer } from '../src/create-server.ts'
import { Client, recordSink } from './support.ts'

const user = os.userInfo().username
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
    assert.equal(
      run('config', 'check', '-c', root).stdout,
      `config OK (${path.join(root, 'config')})\nlisteners: mx 127.0.0.1:0\n`,
    )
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
    assert.match(b.out.join(''), /^error: plugins: config\/plugins line 3/m)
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
    assert.match(a.out.join(''), new RegExp(`^error: config directory ${missing} does not exist`))
    assert.equal(a.err.join(''), '')
  })

  it('config check on a directory without any config file says so, instead of OK', async () => {
    const a = io()
    const empty = fs.mkdtempSync(path.join(work, 'empty-'))
    try {
      assert.equal(await main(['config', 'check', '-c', empty], a.io), 1)
      assert.equal(
        a.out.join(''),
        `error: config directory ${empty} has no config files (haraka -i ${empty} writes one)\n`,
      )
      assert.equal(a.err.join(''), '')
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
    const denied = (p: string) =>
      `cannot read ${p}: permission denied (Haraka runs as ${user}: make it the owner, e.g. sudo chown -R ${user}: ${locked})\n`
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

  it('an install dir the server may not write: one line naming the file and the fix, exit 1; with data/ it starts', {
    skip: process.getuid?.() === 0 && 'root writes anywhere',
  }, async () => {
    const locked = fs.mkdtempSync(path.join(work, 'readonly-'))
    fs.mkdirSync(path.join(locked, 'config'))
    fs.mkdirSync(path.join(locked, 'queue'))
    fs.writeFileSync(path.join(locked, 'config', 'smtp.ini'), '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
    fs.writeFileSync(path.join(locked, 'config', 'http.ini'), '[main]\nenabled=true\nhost=127.0.0.1\nport=0\n')
    fs.writeFileSync(path.join(locked, 'config', 'log.ini'), '[main]\nlevel=emerg\n')
    fs.chmodSync(locked, 0o555)
    try {
      // its own process: a boot that fails part-way leaves the legacy plugin loader's state behind
      const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts')
      const started = spawnSync(process.execPath, [cli, '-c', locked], { encoding: 'utf8' })
      assert.equal(started.status, 1)
      const data = path.join(locked, 'data')
      assert.equal(
        started.stderr,
        `[boot] cannot write ${data}/admin.token: permission denied (give the user Haraka runs as ${data}, e.g. sudo install -d -o ${user} ${data}, or set http.ini [admin] token)\n`,
      )
      // a container's layout: the root is not the server's, data/ is
      fs.chmodSync(locked, 0o755)
      fs.mkdirSync(data)
      fs.chmodSync(locked, 0o555)
      fs.writeFileSync(path.join(locked, 'config', 'log.ini'), '[main]\nlevel=info\n')
      const child = spawn(process.execPath, [cli, '-c', locked], { env: { ...process.env, NODE_V8_COVERAGE: '' } })
      const exited = new Promise((resolve) => child.on('exit', resolve))
      let out = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (out += d))
      try {
        await waitFor(() => /listening/.test(out), 'the server listening')
        assert.match(fs.readFileSync(path.join(data, 'admin.token'), 'utf8'), /^[\w-]{43}\n$/)
      } finally {
        child.kill('SIGTERM')
        await exited
      }
    } finally {
      fs.chmodSync(locked, 0o755)
      fs.rmSync(locked, { recursive: true, force: true })
    }
  })

  it('unreadable names the operation: read, write, or access when it is unknown', {
    skip: process.getuid?.() === 0 && 'root reads anywhere',
  }, () => {
    const dir = fs.mkdtempSync(path.join(work, 'ops-'))
    const errorOf = (fn: () => unknown) => {
      try {
        fn()
      } catch (err) {
        return err
      }
      assert.fail('no error')
    }
    const hint = (owned: string) => `(Haraka runs as ${user}: make it the owner, e.g. sudo chown -R ${user}: ${owned})`
    try {
      const secret = path.join(dir, 'key.pem')
      fs.writeFileSync(secret, 'k', { mode: 0o000 })
      const hidden = path.join(dir, 'hidden')
      fs.mkdirSync(hidden, { mode: 0o000 })
      fs.chmodSync(dir, 0o555)
      const read = errorOf(() => fs.readFileSync(secret))
      assert.equal(unreadable(read, undefined, '/srv/x'), `cannot read ${secret}: permission denied ${hint('/srv/x')}`)
      assert.equal(unreadable(read, undefined, null), `cannot read ${secret}: permission denied ${hint(secret)}`)
      const created = path.join(dir, 'new')
      assert.equal(
        unreadable(
          errorOf(() => fs.writeFileSync(created, 'x')),
          undefined,
          null,
        ),
        `cannot write ${created}: permission denied ${hint(dir)}`,
      )
      assert.equal(
        unreadable(
          errorOf(() => fs.mkdirSync(created)),
          undefined,
          null,
        ),
        `cannot write ${created}: permission denied ${hint(dir)}`,
      )
      const readOnly = path.join(dir, 'read-only')
      fs.chmodSync(dir, 0o755)
      fs.writeFileSync(readOnly, 'x', { mode: 0o444 })
      fs.chmodSync(dir, 0o555)
      assert.equal(
        unreadable(
          errorOf(() => fs.writeFileSync(readOnly, 'y')),
          undefined,
          null,
        ),
        `cannot write ${readOnly}: permission denied ${hint(dir)}`,
      )
      const inside = path.join(hidden, 'file')
      assert.equal(
        unreadable(
          errorOf(() => fs.openSync(inside, 'r')),
          undefined,
          null,
        ),
        `cannot access ${inside}: permission denied ${hint(inside)}`,
      )
      // the caller knows: an access(W_OK) probe is a write
      assert.equal(
        unreadable(
          errorOf(() => fs.accessSync(dir, fs.constants.W_OK)),
          'write',
          null,
        ),
        `cannot write ${dir}: permission denied ${hint(dir)}`,
      )
    } finally {
      fs.chmodSync(dir, 0o755)
      fs.chmodSync(path.join(dir, 'hidden'), 0o755)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it("the hint names the install's user, not the login user: smtp.ini [main] user, else the owner of the install", {
    skip: process.getuid?.() === 0 && 'root reads anywhere',
  }, async () => {
    const install = fs.mkdtempSync(path.join(work, 'v3-user-'))
    fs.mkdirSync(path.join(install, 'config'))
    fs.writeFileSync(path.join(install, 'config', 'smtp.ini'), '[main]\nuser=haraka\ngroup=haraka\n')
    fs.writeFileSync(path.join(install, 'config', 'tls.ini'), '[main]\nkey=tls_key.pem\n')
    const key = path.join(install, 'config', 'tls_key.pem')
    fs.writeFileSync(key, 'k', { mode: 0o000 })
    try {
      const a = io()
      assert.equal(await main(['config', 'check', '-c', install], a.io), 1)
      assert.ok(
        a.out
          .join('')
          .includes(
            `error: cannot read ${key}: permission denied (the install belongs to haraka: run Haraka as that user, e.g. sudo -u haraka haraka config check -c ${install})\n`,
          ),
        a.out.join(''),
      )
      const read = (() => {
        try {
          fs.readFileSync(key)
        } catch (err) {
          return err
        }
      })()
      // /usr: owned by root, which is not this user
      assert.equal(
        unreadable(read, undefined, '/usr', 'haraka --qstat -c /usr'),
        `cannot read ${key}: permission denied (the install belongs to root: run Haraka as that user, e.g. sudo -u root haraka --qstat -c /usr)`,
      )
    } finally {
      fs.rmSync(install, { recursive: true, force: true })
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

  it('logs the listening line with single spaces when only the http.ini listener runs', async () => {
    const dir = fs.mkdtempSync(path.join(work, 'outbound-only-'))
    fs.writeFileSync(path.join(dir, 'services'), 'outbound\n')
    fs.writeFileSync(path.join(dir, 'http.ini'), '[main]\nenabled=true\nhost=127.0.0.1\nport=0\n')
    fs.writeFileSync(path.join(dir, 'outbound.ini'), '[main]\nenabled=false\n')
    const sink = recordSink()
    const server = await createServer({ config: { dir, watch: false }, log: { sinks: [sink] } })
    try {
      await server.listen()
      const line = sink.records.map((r) => r.msg).find((m) => m.startsWith('listening:'))
      assert.equal(line, `listening: http=127.0.0.1:${server.http?.port}`)
    } finally {
      await server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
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

  it('a worker that ran a while before crashing restarts after the base delay again', async () => {
    const stable = path.join(work, `stable-${process.pid}.mjs`)
    const runs = path.join(work, `stable-${process.pid}.runs`)
    fs.writeFileSync(
      stable,
      `import fs from 'node:fs'
const runs = process.argv[2]
const before = fs.readFileSync(runs, { flag: 'a+' }).length
fs.appendFileSync(runs, 'x')
if (before === 0) process.exit(3)
if (before === 1) setTimeout(() => process.exit(3), 900)
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
    )
    const sup = supervise({
      workers: 1,
      exec: stable,
      args: [runs],
      drainMs: 100,
      log,
      restartDelayMs: 20,
      platform: 'linux',
    })
    try {
      await until(() => fs.readFileSync(runs, { flag: 'a+' }).length === 3, 'a third start')
      const restarts = lines.filter((l) => l.includes(`exited code=3`) && l.includes('restarting in'))
      assert.deepEqual(
        restarts.slice(-2).map((l) => /restarting in (\d+) ms/.exec(l)?.[1]),
        ['20', '20'],
      )
    } finally {
      await sup.stop()
      for (const f of [stable, runs]) fs.rmSync(f, { force: true })
    }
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
      // the token is for the admin API's clients: with http.ini off there are none
      assert.equal(fs.existsSync(path.join(dir, 'data', 'admin.token')), false)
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

  it('a pending restart keeps the supervisor running: the only worker failing at boot is restarted', async () => {
    const tag = `lone-${process.pid}`
    const worker = path.join(work, `${tag}-worker.mjs`)
    const driver = path.join(work, `${tag}-supervisor.mjs`)
    const flag = path.join(work, `${tag}.flag`)
    fs.writeFileSync(
      worker,
      `import fs from 'node:fs'
const [flag, crashes] = process.argv.slice(2)
if (fs.readFileSync(flag, { flag: 'a+' }).length < Number(crashes)) { fs.appendFileSync(flag, 'x'); process.exit(1) }
fs.appendFileSync(flag, 'up')
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`,
    )
    fs.writeFileSync(
      driver,
      `import { supervise } from ${JSON.stringify(new URL('../src/supervisor.ts', import.meta.url).href)}
const [worker, flag, crashes, delay] = process.argv.slice(2)
const say = (m) => void process.stdout.write(m + '\\n')
const log = { child: () => log, info: say, error: say }
const sup = supervise({ workers: 1, exec: worker, args: [flag, crashes], drainMs: 100, log, restartDelayMs: Number(delay), platform: 'linux' })
process.on('SIGTERM', () => void sup.stop().then(() => say('stopped')))
`,
    )
    const run = (crashes: number, delayMs: number) => {
      fs.rmSync(flag, { force: true })
      const child = spawn(process.execPath, [driver, worker, flag, String(crashes), String(delayMs)])
      let out = ''
      child.stdout.on('data', (d: Buffer) => {
        out += d.toString()
      })
      const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
      return { child, output: () => out, exited }
    }
    try {
      // fails once, then runs: the supervisor must outlive the failed worker and start it again
      const once = run(1, 20)
      await until(
        () => fs.readFileSync(flag, { flag: 'a+' }).toString() === 'xup' || once.child.exitCode !== null,
        'a restart',
      )
      assert.equal(once.child.exitCode, null, `the supervisor exited: ${once.output()}`)
      assert.equal(fs.readFileSync(flag, 'utf8'), 'xup')
      once.child.kill('SIGTERM')
      assert.equal(await once.exited, 0)
      // a restart still pending at stop: the supervisor exits at once, before the timer would have fired
      const pending = run(100, 30_000)
      await until(() => /restarting in 30000 ms/.test(pending.output()) || pending.child.exitCode !== null, 'a crash')
      await new Promise((resolve) => setTimeout(resolve, 200))
      assert.equal(pending.child.exitCode, null, `the supervisor exited: ${pending.output()}`)
      const started = Date.now()
      pending.child.kill('SIGTERM')
      assert.equal(await pending.exited, 0)
      assert.ok(Date.now() - started < 10_000)
      assert.match(pending.output(), /stopped\n$/)
    } finally {
      for (const f of [worker, driver, flag]) fs.rmSync(f, { force: true })
    }
  })

  it('gives up after 5 starts of a worker that never became ready, so the unit fails; the daemon exits 1', async () => {
    const broken = path.join(work, `broken-${process.pid}.mjs`)
    const starts = path.join(work, `broken-${process.pid}.starts`)
    fs.writeFileSync(broken, "import fs from 'node:fs'\nfs.appendFileSync(process.argv[2], 'x')\nprocess.exit(1)\n")
    const sup = supervise({
      workers: 1,
      exec: broken,
      args: [starts],
      drainMs: 100,
      log,
      restartDelayMs: 1,
      platform: 'linux',
    })
    try {
      await sup.failed
      assert.equal(fs.readFileSync(starts, 'utf8'), 'xxxxx')
      assert.ok(lines.some((l) => /worker 1 exited 5 times before it was ready; giving up/.test(l)))
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(sup.pids(), [])
      assert.equal(fs.readFileSync(starts, 'utf8'), 'xxxxx')
    } finally {
      await sup.stop()
      for (const f of [broken, starts]) fs.rmSync(f, { force: true })
    }
    let stopped = false
    const before = new Set([...process.listeners('SIGTERM'), ...process.listeners('SIGINT')])
    const exited = new Promise<number>((resolve) =>
      stopOnSignals(
        {
          server: null,
          failed: Promise.resolve(),
          stop: async () => {
            stopped = true
          },
        },
        resolve,
      ),
    )
    assert.equal(await exited, 1)
    assert.ok(stopped)
    for (const sig of ['SIGTERM', 'SIGINT'] as const)
      for (const l of process.listeners(sig)) if (!before.has(l)) process.off(sig, l)
  })

  it('titles a supervised worker with its number', () => {
    assert.equal(processTitle({}), 'haraka')
    assert.equal(processTitle({ HARAKA_WORKER: '2' }), 'haraka worker 2')
  })
})
