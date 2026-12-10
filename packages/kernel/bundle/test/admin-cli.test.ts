import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { dnsServiceRef } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { selfSignedCertificate } from '@haraka/onboard'
import type { Server } from 'haraka'
import { main } from 'haraka/extension'
import { createServer, suite } from 'haraka-suite'
import { zoneResolver } from '../../../../conformance/outbound/fake-dns.ts'
import { mcpCommand } from '../../suite/src/commands.ts'
import { quickstart } from '../src/index.ts'

// Every CLI command that calls the admin API, run against a booted quickstart install (http.ini tls=true).
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-admin-cli-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
const SUITE_CLI = path.join(import.meta.dirname, '..', '..', 'suite', 'src', 'cli.ts')

/** A quickstart install listening on `listen`, booted; http.ini then names the port the admin API got. */
async function install(name: string, listen: string, certificate = selfSignedCertificate) {
  const root = path.join(tmp, name)
  await quickstart(
    {
      domain: 'example.test',
      dir: root,
      ports: 'ephemeral',
      listen,
      ipv4: ['192.0.2.10'],
      password: 'admin-password-1',
    },
    {
      certificate,
      dns: zoneResolver({}),
      out: () => undefined,
      buildUi: async () => ({ built: [], notices: [] }),
    },
  )
  const config = path.join(root, 'config')
  fs.writeFileSync(
    path.join(config, 'retention.ini'),
    `[main]\nenabled=true\n[archive]\ndir=${path.join(root, 'archive')}\n`,
  )
  const server = await createServer({
    config: { dir: config, watch: false },
    log: { sinks: [{ format: 'json', write: () => undefined }] },
    services: [{ ref: dnsServiceRef, impl: zoneResolver({}) }],
  })
  await server.listen()
  const httpIni = path.join(config, 'http.ini')
  const text = fs.readFileSync(httpIni, 'utf8')
  assert.match(text, /^tls=true$/m)
  fs.writeFileSync(httpIni, text.replace(/^port=0$/m, `port=${server.http?.port}`))
  return { root, server }
}

async function cli(args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(
    args,
    { out: (t) => void out.push(t), err: (t) => void err.push(t), fetch: (...a) => fetch(...a) },
    [suite],
  )
  return { code, out: out.join(''), err: err.join('') }
}

describe('the admin CLI against a quickstart install (self-signed certificate for config/me)', () => {
  let root: string
  let server: Server
  before(async () => {
    ;({ root, server } = await install('self-signed', '127.0.0.1'))
  })
  after(() => server?.close())

  it('--qstat, --qlist and --qunstick reach the queue', async () => {
    const stat = await cli(['--qstat', '-c', root])
    assert.equal(stat.code, 0, stat.err)
    assert.equal(typeof JSON.parse(stat.out), 'object')
    assert.deepEqual(await cli(['--qlist', '-c', root]), { code: 0, out: '', err: '' })
    assert.deepEqual(await cli(['--qunstick', '-c', root]), { code: 0, out: 'retried 0\n', err: '' })
  })

  it('explain asks the server', async () => {
    assert.deepEqual(await cli(['explain', 'nope', '-c', root]), { code: 1, out: '', err: 'no record of nope\n' })
  })

  it('store verify, retention and export', async () => {
    const verify = await cli(['store', 'verify', '-c', root])
    assert.equal(verify.code, 0, verify.err)
    assert.match(verify.out, /accounts: OK\n$/)
    // the server starts with a scheduled run; the API answers 409 until it ends
    const retention = await waitFor(
      () =>
        cli(['store', 'retention', '--dry-run', '-c', root]).catch((err: Error) => {
          if (/answered 409/.test(err.message)) return null
          throw err
        }),
      'the scheduled retention run to end',
      { intervalMs: 100 },
    )
    assert.equal(retention.code, 0, retention.err)
    assert.match(retention.out, /^would delete 0 messages/m)
    const exported = await cli(['store', 'export', 'admin@example.test', '-c', root])
    assert.equal(exported.code, 0, exported.err)
    assert.match(exported.out, /^export \S+ started: /)
  })

  it('mcp calls the operator tools with the admin token', async () => {
    const lines = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'queue_stats', arguments: {} } },
    ].map((m) => `${JSON.stringify(m)}\n`)
    const output: string[] = []
    const err: string[] = []
    const code = await mcpCommand(['-c', root], {
      out: () => undefined,
      err: (t) => void err.push(t),
      fetch: (...a) => fetch(...a),
      input: Readable.from(lines),
      output: { write: (t: string) => output.push(t) },
      env: {},
    })
    assert.equal(code, 0, err.join(''))
    const call = JSON.parse(output[1] as string) as { result: { isError?: boolean; content: { text: string }[] } }
    assert.equal(call.result.isError, false)
    assert.match(call.result.content[0]?.text ?? '', /^\{"stats":/)
  })
})

const openssl = (dir: string, ...args: string[]) => {
  const r = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
}

/** A certificate for `names` from a test CA standing in for a public one (Let's Encrypt via [acme]). */
function publicCertificate(dir: string, names: readonly string[]) {
  fs.mkdirSync(dir)
  fs.writeFileSync(
    path.join(dir, 'ca.cnf'),
    '[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\nbasicConstraints=critical,CA:true\n',
  )
  fs.writeFileSync(path.join(dir, 'leaf.cnf'), `[v3]\nsubjectAltName=${names.map((n) => `DNS:${n}`).join(',')}\n`)
  openssl(
    dir,
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'ca.key',
    '-out',
    'ca.pem',
    '-subj',
    '/CN=Test Public Root',
    '-days',
    '2',
    '-config',
    'ca.cnf',
  )
  openssl(
    dir,
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    'leaf.key',
    '-out',
    'leaf.csr',
    '-subj',
    `/CN=${names[0]}`,
    '-config',
    'ca.cnf',
  )
  openssl(
    dir,
    'x509',
    '-req',
    '-in',
    'leaf.csr',
    '-CA',
    'ca.pem',
    '-CAkey',
    'ca.key',
    '-set_serial',
    '0x01',
    '-out',
    'leaf.pem',
    '-days',
    '2',
    '-extfile',
    'leaf.cnf',
    '-extensions',
    'v3',
  )
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8')
  return { key: read('leaf.key'), cert: read('leaf.pem'), ca: path.join(dir, 'ca.pem') }
}

describe('the admin CLI against an install with a public certificate for config/me, over ::1', () => {
  let root: string
  let server: Server
  let ca: string
  before(async () => {
    let issued: ReturnType<typeof publicCertificate> | undefined
    ;({ root, server } = await install('public', '::1', (names) => {
      issued = publicCertificate(path.join(tmp, 'pki'), names)
      return issued
    }))
    ca = (issued as ReturnType<typeof publicCertificate>).ca
  })
  after(() => server?.close())

  it('verifies the server against the system roots', async () => {
    // the system roots are read at process start: NODE_EXTRA_CA_CERTS adds the test root to them
    const { stdout } = await promisify(execFile)(process.execPath, [SUITE_CLI, '--qstat', '-c', root], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: ca },
    })
    assert.equal(typeof JSON.parse(stdout.trim().split('\n').at(-1) as string), 'object')
  })

  it('refuses a server whose certificate does not chain to a trusted root', async () => {
    // this process started without the test root
    await assert.rejects(
      cli(['--qstat', '-c', root]),
      /^Error: cannot reach the admin API at https:\/\/\[::1\]:\d+\/api\/v1\/queue\/stats: fetch failed \(.*certificate/,
    )
  })
})
