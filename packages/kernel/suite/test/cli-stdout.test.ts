import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { createServer } from 'haraka-suite'
import { Client, recordSink } from '../../haraka/test/support.ts'

// The haraka-suite bin as its own process: a command's JSON on stdout parses whatever the libraries log, while the
// server keeps console.log on stdout.
const SUITE_CLI = path.join(import.meta.dirname, '..', 'src', 'cli.ts')
let root: string
let server: Awaited<ReturnType<typeof createServer>>
let txn: string
const cfg = () => path.join(root, 'config')

function run(args: string[], input = ''): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SUITE_CLI, ...args])
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out, err }))
    child.stdin.end(input)
  })
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-cli-stdout-'))
  fs.mkdirSync(cfg())
  fs.mkdirSync(path.join(root, 'plugins'))
  // relayed, so the message is queued and has a record to explain
  fs.writeFileSync(
    path.join(root, 'plugins', 'relay_me.js'),
    'exports.hook_connect = (next, connection) => { connection.relaying = true; next() }\n',
  )
  const files: Record<string, string> = {
    me: 'mx.test\n',
    services: 'auth\nstore\nsmtp\n',
    plugins: 'relay_me\n',
    'http.ini': '[main]\nport=0\n[admin]\ntoken=t0k3n\n',
    'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
    'auth.ini': `[main]\nscrypt_cost=10\nscram_iterations=4096\n[directory]\npath=${path.join(root, 'directory.sqlite')}\n`,
    'store.ini': `[main]\ndriver=sqlite\nblob=memory\nsearch=none\n[sqlite]\ndir=${path.join(root, 'store')}\n[processes]\ncount=0\n`,
  }
  for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(cfg(), f), t)
  server = await createServer({ config: { dir: cfg(), watch: false }, log: { sinks: [recordSink()] } })
  const [mx] = await server.listen()
  fs.writeFileSync(path.join(cfg(), 'http.ini'), `[main]\nport=${server.http?.port}\n[admin]\ntoken=t0k3n\n`)
  const c = await Client.connect(mx?.info.port as number)
  await c.read()
  await c.send('EHLO relay.test')
  await c.send('MAIL FROM:<s@test.com>')
  await c.send('RCPT TO:<r@remote.test>')
  await c.send('DATA')
  c.write('Subject: q\r\n\r\nqueued\r\n.\r\n')
  const reply = await c.read()
  txn = /Message Queued \(([^)]+)\)/.exec(reply)?.[1] as string
  assert.ok(txn, reply)
  c.close()
})
after(async () => {
  await server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('CLI output for machines is JSON on stdout and nothing else', () => {
  before(async () => {
    const r = await run(['auth', '-c', root, 'domain', 'add', 'example.test'])
    assert.match(r.out, /^added domain example\.test\n/, r.err)
    // a success line for people, and nothing the libraries log
    const added = await run(['auth', '-c', root, 'user', 'add', 'bob@example.test'])
    assert.equal(added.out, 'added bob@example.test\n', added.err)
  })

  for (const [name, args] of [
    ['--qstat', () => ['--qstat', '-c', root]],
    ['explain', () => ['explain', txn, '-c', root]],
    ['auth resolve', () => ['auth', '-c', root, 'resolve', 'bob@example.test']],
    ['-t --json', () => ['-t', 'relay_me', '-c', root, '--json']],
  ] as const) {
    it(name, async () => {
      const r = await run(args())
      assert.equal(r.code, 0, r.err)
      assert.doesNotThrow(() => JSON.parse(r.out), r.out)
    })
  }

  it('mcp: every stdout line is a JSON-RPC message', async () => {
    const r = await run(
      ['mcp', '-c', root],
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'queue_stats', arguments: {} } },
      ]
        .map((m) => `${JSON.stringify(m)}\n`)
        .join(''),
    )
    assert.equal(r.code, 0, r.err)
    const lines = r.out.trimEnd().split('\n')
    assert.deepEqual(
      lines.map((l) => (JSON.parse(l) as { id: number }).id),
      [1, 2],
      r.out,
    )
  })
})

describe('the server', () => {
  // the in-process server above set HARAKA and HARAKA_TEST_ROOT, which would point the v3 plugin search at its root
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('HARAKA')))
  const bins = {
    'haraka-suite': SUITE_CLI,
    haraka: path.join(import.meta.dirname, '..', '..', 'haraka', 'src', 'bin.ts'),
  }
  for (const [name, bin] of Object.entries(bins)) {
    it(`${name} keeps a v3 plugin's console.log on stdout, as v3 did`, async () => {
      const dir = path.join(root, name)
      fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
      fs.mkdirSync(path.join(dir, 'plugins'))
      // the legacy runner gives a plugin its own console (log lines); a module it requires has the process's
      fs.writeFileSync(path.join(dir, 'shout-lib.js'), "console.log('shout lib loaded')\n")
      fs.writeFileSync(
        path.join(dir, 'plugins', 'shout.js'),
        "require('../shout-lib.js')\nexports.register = () => console.log('shout registered')\n",
      )
      fs.writeFileSync(path.join(dir, 'config', 'plugins'), 'shout\n')
      fs.writeFileSync(
        path.join(dir, 'config', 'smtp.ini'),
        '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      )
      const child = spawn(process.execPath, [bin, '-c', dir], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (err += d))
      const closed = new Promise((resolve) => child.on('close', resolve))
      try {
        await waitFor(() => /listening: /.test(out) || child.exitCode !== null, 'the server to listen')
        assert.match(out, /listening: /, err)
        assert.match(out, /^shout lib loaded$/m)
        assert.match(out, /shout registered$/m)
        assert.doesNotMatch(err, /shout/)
      } finally {
        child.kill('SIGTERM')
        await closed
      }
    })
  }
})
