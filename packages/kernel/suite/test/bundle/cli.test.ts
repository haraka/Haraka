import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { openSqliteDb, SqlDirectory } from '#auth'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { generatedPassword, ini, portsOf, QUICKSTART_USAGE, runQuickstartCli } from '../../src/bundle/index.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-quickstart-cli-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

// the browser apps of this checkout are built once by the test setup; a rebuild swaps them under other tests' servers
const buildUi = async () => ({ built: [], notices: [] })

const io = () => {
  const o = { out: '', err: '' }
  return {
    o,
    io: {
      buildUi,
      out: (t: string) => {
        o.out += t
      },
      err: (t: string) => {
        o.err += t
      },
    },
  }
}

test('usage and argument errors', async () => {
  const a = io()
  assert.equal(await runQuickstartCli(['--help'], a.io), 0)
  assert.equal(a.o.out, `${QUICKSTART_USAGE}\n`)
  assert.match(QUICKSTART_USAGE, /--password-file <path>/)
  const b = io()
  assert.equal(await runQuickstartCli([], b.io), 2)
  assert.match(b.o.err, /usage: haraka quickstart/)
  const c = io()
  assert.equal(await runQuickstartCli(['--bogus'], c.io), 2)
  assert.match(c.o.err, /Unknown option/)
  const d = io()
  assert.equal(await runQuickstartCli(['example.test', '--port-offset', 'x'], d.io), 2)
  assert.match(d.o.err, /--port-offset must be a number/)
  const f = io()
  assert.equal(await runQuickstartCli(['example.test', '--blob', 's3'], f.io), 2)
  assert.match(f.o.err, /--blob must be pack or fs/)
  const e = io()
  assert.equal(await runQuickstartCli(['bad domain', '--no-doctor', '--dir', path.join(tmp, 'x')], e.io), 1)
  assert.match(e.o.err, /not a domain name/)
})

test('--port-offset: every port the output names is the port its listener is configured on', async () => {
  const dir = path.join(tmp, 'offset')
  const a = io()
  assert.equal(
    await runQuickstartCli(['example.test', '--dir', dir, '--port-offset', '1000', '--no-doctor'], a.io),
    0,
    a.o.err,
  )
  const config = (name: string) => fs.readFileSync(path.join(dir, 'config', name), 'utf8')
  const listener = (file: string, section: string) =>
    Number(new RegExp(`\\[${section}\\][^[]*?\\nport=(\\d+)`).exec(config(file))?.[1])
  const https = Number(/^port=(\d+)$/m.exec(config('http.ini'))?.[1])
  const want: Record<string, number> = {
    submissions: listener('smtp.ini', 'listener:submissions'),
    submission: listener('smtp.ini', 'listener:submission'),
    imaps: Number(/^imaps=.*:(\d+)$/m.exec(config('imap.ini'))?.[1]),
    jmap: https,
    caldavs: https,
    carddavs: https,
    autodiscover: https,
  }
  assert.deepEqual(Object.values(want).sort(), [1443, 1443, 1443, 1443, 1465, 1587, 1993])
  const srv = Object.fromEntries(
    [...a.o.out.matchAll(/^_([a-z0-9]+)\._tcp\.\S+\s+.*\bSRV\s+\d+\s+\d+\s+(\d+)\s+(\S+)$/gm)]
      .filter((m) => m[3] !== '.')
      .map((m) => [m[1], Number(m[2])]),
  )
  assert.deepEqual(srv, want)
  for (const m of a.o.out.matchAll(/https:\/\/[^/\s:]+\.example\.test(?::(\d+))?\//g))
    assert.equal(Number(m[1] ?? 443), https, m[0])
})

test('a dev install with offset ports, then the doctor over the given DNS', async () => {
  const dir = path.join(tmp, 'dev')
  const a = io()
  const code = await runQuickstartCli(
    [
      'example.test',
      '--dir',
      dir,
      '--port-offset',
      '10000',
      '--host',
      'mx.example.test',
      '--admin',
      'boss@example.test',
      '--ip',
      '192.0.2.1',
      '--ip',
      '2001:db8::1',
      '--listen',
      '::1',
    ],
    { ...a.io, dns: zoneResolver({}) },
  )
  assert.equal(code, 0, a.o.err)
  assert.match(a.o.out, /password: {2}[a-z2-9]{20} {3}\(generated/)
  assert.match(a.o.out, /https:\/\/mx\.example\.test:10443\/admin\//)
  assert.match(a.o.out, /DNS check/)
  const smtp = fs.readFileSync(path.join(dir, 'config', 'smtp.ini'), 'utf8')
  assert.match(smtp, /\[listener:mx\]\nhost=::1\nport=10025/)
  assert.match(fs.readFileSync(path.join(dir, 'config', 'imap.ini'), 'utf8'), /imaps=\[::1\]:10993/)
  assert.match(fs.readFileSync(path.join(dir, 'config', 'onboard.ini'), 'utf8'), /ipv4=192\.0\.2\.1\nipv6=2001:db8::1/)
  assert.match(
    fs.readFileSync(path.join(dir, 'config', 'jmap.ini'), 'utf8'),
    /public_url=https:\/\/mx\.example\.test:10443/,
  )
  const again = io()
  const passwordFile = path.join(tmp, 'admin-password')
  assert.equal(
    await runQuickstartCli(
      [
        'example.test',
        '--dir',
        dir,
        '--no-doctor',
        '--password',
        'p-a-s-s-w-o-r-d',
        '--password-file',
        passwordFile,
        '--force',
        '--blob',
        'fs',
      ],
      again.io,
    ),
    0,
  )
  assert.doesNotMatch(again.o.out, /generated/)
  assert.doesNotMatch(again.o.out, /DNS check/)
  // the password is in the file (0600), never in the output
  assert.doesNotMatch(again.o.out, /p-a-s-s-w-o-r-d/)
  assert.match(again.o.out, new RegExp(`password: {2}written to ${passwordFile}\\n`))
  assert.equal(fs.readFileSync(passwordFile, 'utf8'), 'p-a-s-s-w-o-r-d\n')
  assert.equal(fs.statSync(passwordFile).mode & 0o777, 0o600)
  assert.match(fs.readFileSync(path.join(dir, 'config', 'store.ini'), 'utf8'), /blob=fs/)
  // the role addresses of the first run, still pointing at its admin: --force does not make or move them
  const db = openSqliteDb(path.join(dir, 'data', 'directory.sqlite'))
  try {
    const directory = new SqlDirectory({ db })
    assert.deepEqual(
      (await directory.admin.listAliases({ domain: 'example.test' })).map((a) => [a.address, a.targets]),
      [
        ['abuse@example.test', ['boss@example.test']],
        ['postmaster@example.test', ['boss@example.test']],
      ],
    )
  } finally {
    db.close()
  }
  assert.match(again.o.out, /Run it as a service/)
  const container = io()
  assert.equal(
    await runQuickstartCli(['example.test', '--dir', dir, '--no-doctor', '--no-start-hint', '--force'], container.io),
    0,
  )
  assert.doesNotMatch(container.o.out, /Run it|haraka-suite -c/)
})

test('helpers', () => {
  assert.equal(ini({ a: { x: 1, y: true } }), '[a]\nx=1\ny=true\n')
  assert.deepEqual(portsOf('ephemeral'), {
    mx: 0,
    submission: 0,
    submissions: 0,
    imap: 0,
    imaps: 0,
    pop3: 0,
    pop3s: 0,
    managesieve: 0,
    http: 0,
  })
  assert.equal(portsOf('standard').submissions, 465)
  assert.equal(portsOf('standard').pop3s, 995)
  assert.notEqual(generatedPassword(), generatedPassword())
})

test('the CLI entry point (as `haraka quickstart` and bare)', async () => {
  const cli = new URL('../../src/bundle/cli.ts', import.meta.url).pathname
  const run = promisify(execFile)
  const ok = await run(process.execPath, [cli, 'quickstart', '--help'])
  assert.match(ok.stdout, /usage: haraka quickstart/)
  await assert.rejects(
    run(process.execPath, [cli, 'example.test', '--port-offset', 'x']),
    (e: { code: number; stderr: string }) => e.code === 2 && /--port-offset must be a number/.test(e.stderr),
  )
  await assert.rejects(
    run(process.execPath, [cli, 'quickstart']),
    (e: { code: number; stderr: string }) => e.code === 2 && /usage/.test(e.stderr),
  )
})

test('refuses a directory that holds a Haraka config (a v3 install), unless --force', async () => {
  const v3 = path.join(tmp, 'v3-install')
  fs.mkdirSync(path.join(v3, 'config'), { recursive: true })
  fs.writeFileSync(path.join(v3, 'config', 'plugins'), 'dkim\n')
  const flat = path.join(tmp, 'v3-flat')
  fs.mkdirSync(flat)
  fs.writeFileSync(path.join(flat, 'smtp.ini'), '[main]\n')
  fs.writeFileSync(path.join(flat, 'README'), '')
  for (const dir of [v3, flat]) {
    const a = io()
    assert.equal(await runQuickstartCli(['example.test', '--dir', dir, '--no-doctor'], a.io), 1)
    assert.equal(a.o.out, '')
    assert.match(
      a.o.err,
      /^quickstart: \S+ holds a Haraka config \((plugins|smtp\.ini)\): use a new --dir, or --force to overwrite it\n$/,
    )
  }
  assert.deepEqual(fs.readdirSync(path.join(v3, 'config')), ['plugins'])
  const forced = io()
  assert.equal(
    await runQuickstartCli(['example.test', '--dir', v3, '--no-doctor', '--force'], forced.io),
    0,
    forced.o.err,
  )
  assert.notEqual(fs.readFileSync(path.join(v3, 'config', 'plugins'), 'utf8'), 'dkim\n')
})

test('a quickstart that dies half-way leaves no config, and the next run needs no --force', async () => {
  const dir = path.join(tmp, 'crashed')
  const args = ['example.test', '--dir', dir, '--no-doctor']
  const dying = io()
  const killed = async (): Promise<never> => {
    throw new Error('killed half-way')
  }
  assert.equal(await runQuickstartCli(args, { ...dying.io, buildUi: killed }), 1)
  assert.match(dying.o.err, /killed half-way/)
  // the files it wrote wait in the staging dir, so the Docker entrypoint's check (config/services) finds no install
  assert.equal(fs.existsSync(path.join(dir, 'config')), false)
  const again = io()
  assert.equal(await runQuickstartCli(args, again.io), 0, again.o.err)
  assert.ok(fs.existsSync(path.join(dir, 'config', 'services')))
  assert.ok(fs.readdirSync(path.join(dir, 'config', 'dkim', 'example.test')).some((f) => f.endsWith('.pem')))
  assert.equal(fs.existsSync(path.join(dir, '.quickstart')), false)
})

test('without --dir the install goes into ./haraka-<domain>', async () => {
  const cwd = process.cwd()
  const work = path.join(tmp, 'cwd')
  fs.mkdirSync(work)
  process.chdir(work)
  try {
    const a = io()
    assert.equal(await runQuickstartCli(['example.test', '--no-doctor'], a.io), 0, a.o.err)
    assert.ok(a.o.out.startsWith(`Haraka is set up in ${path.join(fs.realpathSync(work), 'haraka-example.test')}\n`))
    assert.ok(fs.existsSync(path.join(work, 'haraka-example.test', 'config', 'services')))
  } finally {
    process.chdir(cwd)
  }
})
