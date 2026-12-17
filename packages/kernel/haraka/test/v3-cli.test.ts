import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { closedPort } from '@haraka/testing'
import { bootFailure, main } from '../src/cli.ts'
import { createServer } from '../src/create-server.ts'
import type { Server } from '../src/server.ts'
import { Client, recordSink } from './support.ts'

/** The v3 CLI flags (-l, -o, --qlist, --qstat, --qunstick) against a real server and its admin API. */
let root: string
let server: Server
let port: number
const cfg = () => path.join(root, 'config')

async function run(args: string[]): Promise<{ code: unknown; out: string; err: string }> {
  const out: string[] = []
  const err: string[] = []
  const code = await main(args, {
    out: (t) => void out.push(t),
    err: (t) => void err.push(t),
    fetch: (...a) => fetch(...a),
  })
  return { code, out: out.join(''), err: err.join('') }
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-cli-'))
  fs.mkdirSync(cfg())
  fs.mkdirSync(path.join(root, 'plugins'))
  fs.mkdirSync(path.join(root, 'node_modules', 'haraka-plugin-npmone'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'node_modules', 'haraka-plugin-npmone', 'package.json'),
    '{"name":"haraka-plugin-npmone","main":"index.js"}',
  )
  fs.writeFileSync(
    path.join(root, 'node_modules', 'haraka-plugin-npmone', 'index.js'),
    'exports.hook_helo = (next) => next()\n',
  )
  fs.writeFileSync(path.join(root, 'plugins', 'mine.js'), 'exports.hook_rcpt = (next) => next()\n')
  // relayed, so the mail waits in the queue for the queue flags to list: outbound.ini keeps delivery off, else
  // outbound bounces both (test.com has no MX address) and empties the queue between --qlist and --qstat
  fs.writeFileSync(
    path.join(root, 'plugins', 'relay_me.js'),
    'exports.hook_connect = (next, connection) => { connection.relaying = true; next() }\n',
  )
  fs.writeFileSync(
    path.join(root, 'plugins', 'nat.mjs'),
    "export default { kind: 'plugin', name: 'nat', hooks: { helo() {} } }\n",
  )
  const files: Record<string, string> = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=true\nport=0\n[admin]\ntoken=t0k3n\n',
    'smtp.ini': '[main]\nnodes=0\nhost_list=test.com\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    plugins: 'tls\ndata.signatures\nmine\nnpmone\nspf\nnat\nrelay_me\n',
    'outbound.ini': '[main]\nenabled=false\n',
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), t)
  server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
  port = (await server.listen())[0]?.info.port ?? 0
  // the CLI reads http.ini for the admin API's address
  fs.writeFileSync(
    path.join(cfg(), 'http.ini'),
    `[main]\nenabled=true\nport=${server.http?.port}\n[admin]\ntoken=t0k3n\n`,
  )
  const c = await Client.connect(port)
  await c.read()
  await c.send('EHLO relay.test')
  for (const from of ['s@test.com', '']) {
    await c.send(`MAIL FROM:<${from}>`)
    await c.send('RCPT TO:<local@test.com>')
    await c.send('DATA')
    c.write('Subject: q\r\n\r\nqueued\r\n.\r\n')
    await c.read()
  }
  c.close()
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('v3 CLI flags', () => {
  it('--qlist, --qstat and --qunstick go through the admin API', async () => {
    const l = await run(['--qlist', '-c', root])
    assert.equal(l.code, 0)
    assert.match(l.out, /^\S+ test\.com <s@test\.com> -> <local@test\.com> attempts=0 next=\d{4}-/m)
    assert.match(l.out, /^\S+ test\.com <> -> <local@test\.com> /m)
    const s = await run(['--qstat', '-c', root])
    assert.equal(JSON.parse(s.out).items, 2)
    assert.match((await run(['--qunstick', 'test.com', '-c', root])).out, /^retried \d+\n$/)
    assert.match((await run(['--qunstick', '-c', root])).out, /^retried \d+\n$/)
    const http = fs.readFileSync(path.join(cfg(), 'http.ini'), 'utf8')
    fs.writeFileSync(path.join(cfg(), 'http.ini'), http.replace('t0k3n', 'wrong'))
    await assert.rejects(run(['--qstat', '-c', root]), /admin API answered 401/)
    // 0.0.0.0 means this host
    fs.writeFileSync(path.join(cfg(), 'http.ini'), `${http.replace('[main]', '[main]\nhost=0.0.0.0')}`)
    assert.equal((await run(['--qstat', '-c', root])).code, 0)
    // a v3 install has no admin API unless http.ini turns it on; the flags say so
    fs.writeFileSync(path.join(cfg(), 'http.ini'), http.replace('enabled=true\n', ''))
    const off = await run(['--qlist', '-c', root]).catch((err: unknown) => err)
    assert.equal(bootFailure(off), '[boot] the admin API is off: set http.ini [main] enabled=true\n')
    const closed = await closedPort()
    fs.writeFileSync(path.join(cfg(), 'http.ini'), http.replace(/port=\d+/, `port=${closed}`))
    // http.ini turned on in a running server: nothing listens until it restarts
    const refused = await run(['--qlist', '-c', root]).catch((err: unknown) => err)
    assert.equal(
      bootFailure(refused),
      `[boot] the admin API is not listening on http://127.0.0.1:${closed}: is http.ini [main] enabled=true, and Haraka restarted since?\n`,
    )
    const offline = { out: () => undefined, err: () => undefined, fetch: () => Promise.reject(new Error('offline')) }
    await assert.rejects(main(['--qlist', '-c', root], offline), /cannot reach the admin API at \S+: offline$/)
    fs.writeFileSync(path.join(cfg(), 'http.ini'), http)
  })

  it('-o lists config/plugins in order with where each came from and its hooks', async () => {
    const o = await run(['-o', '-c', root])
    assert.equal(o.code, 0)
    const lines = o.out.split('\n')
    assert.match(lines[0] as string, /^tls\s+native\s+built-in$/)
    assert.match(lines[2] as string, /^data\.signatures\s+legacy\s+haraka\/plugins\/data\.signatures\.js$/)
    assert.equal(lines[3]?.trim(), 'data data_post')
    assert.match(lines[4] as string, /^mine\s+legacy\s+plugins\/mine\.js$/)
    assert.match(lines[6] as string, /^npmone\s+legacy\s+node_modules\/haraka-plugin-npmone$/)
    assert.equal(lines[7]?.trim(), 'helo')
    assert.match(lines[8] as string, /^spf\s+native\s+built-in$/)
    assert.equal(lines[9]?.trim(), 'mail')
    assert.match(lines[10] as string, /^nat\s+native\s+.*plugins\/nat\.mjs$/)
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'dkim_verify\n')
    const renamed = await run(['-o', '-c', root])
    assert.equal(renamed.err, "dkim_verify has been replaced by 'dkim'. Please update config/plugins\n")
    assert.match(renamed.out, /^dkim\s+native\s+built-in$/m)
    // an installed v3 package of a built-in's name runs, as in v3 (haraka-plugin-dkim signs; v4's dkim only verifies)
    const pkg = path.join(root, 'node_modules', 'haraka-plugin-dkim')
    fs.mkdirSync(pkg)
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"haraka-plugin-dkim","main":"index.js"}')
    fs.writeFileSync(path.join(pkg, 'index.js'), 'exports.hook_queue_outbound = (next) => next()\n')
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'dkim\n')
    try {
      const npmDkim = await run(['-o', '-c', root])
      assert.match(npmDkim.out, /^dkim\s+legacy\s+node_modules\/haraka-plugin-dkim\n\s+queue_outbound$/m)
    } finally {
      fs.rmSync(pkg, { recursive: true })
    }
    // a plugin v3 installed with itself comes from haraka's own optional dependencies
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'access\n')
    assert.match((await run(['-o', '-c', root])).out, /^access\s+legacy\s+haraka-plugin-access\n\s+connect /)
    fs.writeFileSync(path.join(cfg(), 'plugins'), 'tls\ndata.signatures\nmine\nnpmone\nspf\nnat\n')
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-cli-bare-'))
    try {
      assert.deepEqual(await run(['-o', '-c', bare]), { code: 0, out: '', err: '' })
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }
  })

  it('-o -c <dir> run from elsewhere finds the plugins in <dir>, whatever $HARAKA was (v3: -c sets it)', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-v3dsn-cwd-'))
    try {
      const { HARAKA_TEST_ROOT: _testRoot, ...env } = process.env
      const o = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'src', 'cli.ts'), '-o', '-c', root], {
        cwd: elsewhere,
        env: { ...env, HARAKA: elsewhere },
        encoding: 'utf8',
      })
      assert.equal(o.status, 0, o.stderr)
      assert.match(o.stdout, /^mine\s+legacy\s+plugins\/mine\.js\n\s+rcpt$/m)
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('-l lists built-in, shipped, install and npm plugins', async () => {
    const l = await run(['-l', '-c', root])
    assert.match(l.out, /^built-in \(native\)\n(\t.*\n)*\tqueue\/smtp_forward\n/m)
    assert.match(l.out, /^shipped v3 plugins\n(\t.*\n)*\tqueue\/qmail-queue\n/m)
    // a built-in of the same name wins in config/plugins, so its v3 file is never loaded
    const shipped = /^shipped v3 plugins\n((?:\t.*\n)*)/m.exec(l.out)?.[1] ?? ''
    assert.match(shipped, /\tdelay_deny\n/)
    for (const shadowed of ['toobusy', 'status', 'queue/lmtp', 'auth/flat_file', 'reseed_rng', 'xclient'])
      assert.doesNotMatch(shipped, new RegExp(`\t${shadowed}\n`))
    assert.match(l.out, /plugins\n\tmine\n/)
    assert.match(l.out, /\(haraka-plugin-\*\)\n\tnpmone\n/)
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-x-parity-cli-bare-'))
    try {
      assert.match((await run(['-l', '-c', bare])).out, /plugins\n\n.*\(haraka-plugin-\*\)\n\n$/)
    } finally {
      fs.rmSync(bare, { recursive: true, force: true })
    }
  })
})
