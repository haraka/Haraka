import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { type Sink, startSink } from '../../conformance/outbound/sink.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'
import {
  CHECKOUT_BIN,
  env,
  eventually,
  exec,
  npmInstall,
  registryProblem,
  type Running,
  rfc5322,
  smtpSend,
  startServer,
} from './lib.ts'

/**
 * A Haraka v3 install (the latest 3.x from npm, `haraka -i`) with common plugins queues mail it cannot deliver; this
 * checkout then runs on the same directory. Run: npm run test:upgrade
 */

const DOMAIN = 'example.test'
// v3 core plugins and npm ones (dnsbl is v3's old name of dns-list); relay routes remote.test to the sink
const PLUGINS = ['access', 'helo.checks', 'dnsbl', 'rcpt_to.in_host_list', 'relay', 'queue/smtp_forward']
const QUEUED = ['v3-first@remote.test', 'v3-second@remote.test']

const work = tmpDir('upgrade-v3')
const root = path.join(work, 'install')
const V3_BIN = path.join(root, 'node_modules', 'haraka', 'bin', 'haraka')
const problem = await registryProblem(work)

describe('upgrade from Haraka v3', { skip: problem, timeout: 180_000 }, () => {
  let sink: Sink
  /** The sink defers every recipient while true. */
  let defer = true
  let server: Running | undefined
  const token = randomBytes(16).toString('hex')

  const send = (to: string, messageId: string) =>
    smtpSend(
      server?.ports.smtp as number,
      { from: 'sender@example.org', to: [to] },
      rfc5322({ from: 'sender@example.org', to, subject: messageId, messageId }),
    )
  const sunk = (messageId: string) =>
    sink.messages.filter((m) => m.body.toString().includes(`Message-ID: <${messageId}>`))
  const queueFiles = () => fs.readdirSync(path.join(root, 'queue')).filter((f) => !f.startsWith('.') && f !== 'error')
  const api = async (method: string, pathname: string) => {
    const r = await fetch(`http://127.0.0.1:${server?.ports.http}${pathname}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    })
    const text = await r.text()
    assert.equal(r.status, 200, `${method} ${pathname}: ${text}`)
    return JSON.parse(text)
  }

  before(async () => {
    sink = await startSink({ onRcpt: () => (defer ? { code: 451, lines: ['4.3.0 try again later'] } : undefined) })
    // Haraka as a dependency of the install, which brings v3's npm plugins with it
    const v3 = await npmInstall(root, 'haraka@3')
    assert.match(v3, /^3\./)
    const r = await exec(process.execPath, [V3_BIN, '-i', root], work)
    assert.equal(r.code, 0, r.out)
    writeTree(root, {
      'config/smtp.ini': '[main]\nlisten=127.0.0.1:0\n',
      'config/me': `mx.${DOMAIN}\n`,
      'config/host_list': `${DOMAIN}\n`,
      'config/plugins': `${PLUGINS.join('\n')}\n`,
      'config/relay.ini': '[relay]\nacl=false\ndest_domains=true\nforce_routing=true\n',
      'config/relay_dest_domains.ini': `[domains]\nremote.test = { "action": "accept", "nexthop": "127.0.0.1:${sink.port}" }\n`,
      'config/smtp_forward.ini': `[main]\nhost=127.0.0.1\nport=${sink.port}\n`,
    })
  })

  after(async () => {
    await server?.stop()
    await sink?.close()
  })

  it('v3 queues two messages for a destination that defers', async () => {
    const v3 = await startServer(process.execPath, [V3_BIN, '-c', root], env, /Listening on [\d.]+:(\d+)/)
    server = { ...v3, ports: { smtp: Number(v3.ready[1]) } }
    for (const id of QUEUED) assert.match(await send(`rcpt@remote.test`, id), /^250 /m, id)
    await eventually(
      'v3 tried both and deferred them',
      async () => queueFiles().length === 2 && sink.commands.filter((c) => / RCPT /.test(c)).length >= 2,
    )
    await server.stop()
    server = undefined
    assert.equal(queueFiles().length, 2)
  })

  it('this checkout passes config check on the v3 install, with notes for the v3 settings it does not use', async () => {
    const r = await exec(process.execPath, [CHECKOUT_BIN, 'config', 'check', '-c', root], work)
    assert.equal(r.code, 0, r.out)
    assert.match(r.out, /^config OK/)
    // the line numbers follow the connection.ini of the v3 release installed
    const notes = r.out
      .split('\n')
      .filter((l) => /^note: (\S+\.ini: |keys not checked)/.test(l))
      .map((l) => l.slice('note: '.length).replace(/ \(line \d+\)/, ''))
    assert.deepEqual(notes, [
      'connection.ini: [haproxy] hosts: v3 setting, not used by v4: smtp.ini `[listener:<name>] proxy` and `proxy_trusted`',
      'connection.ini: [headers] max_lines: v3 setting, not used by v4: at most 1 MiB of header block is parsed, the rest is body',
      'connection.ini: [max] mime_parts: v3 setting, not used by v4: v4 does not count MIME parts',
      'connection.ini: [uuid] deny_chars: v3 setting, not used by v4: deny replies carry no session id; `banner_chars` still sets the banner',
      'keys not checked (no schema): relay.ini, relay_dest_domains.ini, smtp_forward.ini',
    ])
  })

  it('this checkout loads the v3 plugins and delivers the v3 queue once the destination accepts it', async () => {
    // the queue flags and routes need the admin API, which a v3 install leaves off
    fs.writeFileSync(
      path.join(root, 'config', 'http.ini'),
      `[main]\nenabled=true\nhost=127.0.0.1\nport=0\n[admin]\ntoken=${token}\n`,
    )
    server = await startServer(process.execPath, [CHECKOUT_BIN, '-c', root], env, /listening: [^\n]*\n/)
    const log = server.output().split('\n')
    assert.ok(
      log.includes(`[INFO] [boot] [haraka] loaded 6 plugins: ${PLUGINS.join(', ').replace('dnsbl', 'dns-list')}`),
    )
    assert.deepEqual(
      log.filter((l) => /^\[(WARN|ERROR|CRIT|ALERT|EMERG)\]/.test(l)),
      ['[WARN] [boot] [haraka] listener smtp: no certificate in tls.ini, STARTTLS off'],
    )
    const queued = (await api('GET', '/api/v1/queue')).items as { id: string; attempts: number }[]
    assert.deepEqual(
      queued.map((i) => [i.id.startsWith('v3.'), i.attempts]),
      [
        [true, 1],
        [true, 1],
      ],
    )
    defer = false
    assert.deepEqual(await api('POST', '/api/v1/queue/retry?domain=remote.test'), { retried: 2 })
    for (const id of QUEUED) await eventually(`${id} delivered`, async () => sunk(id).length === 1)
    await eventually('the queue directory empties', async () => queueFiles().length === 0)
  })

  it('this checkout accepts new inbound mail and stops cleanly', async () => {
    assert.match(await send(`user@${DOMAIN}`, 'v4-inbound@example.org'), /^250 /m)
    await eventually('smtp_forward forwards it', async () => sunk('v4-inbound@example.org').length === 1)
    assert.equal(await server?.stop(), 0, server?.output())
    server = undefined
  })

  // v3 3.5 installed haraka-plugin-dkim with itself; `npm i -g haraka` of v4 in its place removes that copy
  it("after the switch, v3's dkim.ini [sign] signs: v4's built-in dkim, then haraka-plugin-dkim 2", async () => {
    fs.rmSync(path.join(root, 'node_modules', 'haraka-plugin-dkim'), { recursive: true, force: true })
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const txt = `v=DKIM1; k=rsa; p=${key.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`
    writeTree(root, {
      'config/plugins': `${PLUGINS.join('\n')}\ndkim\n`,
      // relayed mail is what v3 signed
      'config/relay.ini': '[relay]\nacl=true\ndest_domains=true\nforce_routing=true\n',
      'config/relay_acl_allow': '127.0.0.1/32\n',
      'config/dkim.ini': '[sign]\nenabled=true\nselector=up\ndomain=example.org\n',
      'config/dkim/example.org/private': key.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string,
      'config/dkim/example.org/selector': 'up\n',
    })
    const resolver = async (name: string, type: string) => {
      if (type !== 'TXT' || name !== 'up._domainkey.example.org')
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
      return [[txt]]
    }
    const signedAndSent = async (messageId: string, source: RegExp) => {
      assert.match((await exec(process.execPath, [CHECKOUT_BIN, '-o', '-c', root], work)).out, source)
      server = await startServer(process.execPath, [CHECKOUT_BIN, '-c', root], env, /listening: [^\n]*\n/)
      assert.match(await send('rcpt@remote.test', messageId), /^250 /m)
      await eventually(`${messageId} delivered`, async () => sunk(messageId).length === 1)
      assert.equal(await server.stop(), 0, server.output())
      assert.doesNotMatch(server.output(), /\[ERROR\]/)
      server = undefined
      const verified = await dkimVerify((sunk(messageId)[0] as { body: Buffer }).body, { resolver })
      assert.deepEqual(
        verified.results.map((r) => `${r.signingDomain} ${r.selector} ${r.status.result}`),
        ['example.org up pass'],
      )
    }
    await signedAndSent('v4-builtin-signed@example.org', /^dkim\s+native\s+built-in$/m)
    assert.match(await npmInstall(root, 'haraka-plugin-dkim@2'), /^2\./)
    await signedAndSent('v4-npm-signed@example.org', /^dkim\s+legacy\s+node_modules\/haraka-plugin-dkim$/m)
  })
})
