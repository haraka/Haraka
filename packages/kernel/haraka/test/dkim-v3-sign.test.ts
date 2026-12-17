import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { createServer } from '../src/create-server.ts'
import { definePlugin } from '../src/define.ts'
import type { Server } from '../src/server.ts'
import { Client, memoryQueue, recordSink } from './support.ts'

const own = generateKeyPairSync('rsa', { modulusLength: 2048 })
const fallback = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = (k: KeyObject) => k.export({ type: 'pkcs1', format: 'pem' }) as string
const p = (k: KeyObject) => k.export({ type: 'spki', format: 'der' }).toString('base64')
const txt: Record<string, string> = {
  'mail._domainkey.example.test': `v=DKIM1; k=rsa; p=${p(own.publicKey)}`,
  'default._domainkey.fallback.test': `v=DKIM1; k=rsa; p=${p(fallback.publicKey)}`,
}
const resolver = async (name: string, type: string) => {
  const v = txt[name]
  if (type !== 'TXT' || !v) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return [[v]]
}
const relayAcl = definePlugin({ name: 'relay_acl', hooks: { connect: (ctx) => void ctx.session.setRelaying(true) } })

const SIGN = '[sign]\nenabled = true\nselector = default\ndomain = fallback.test\nheaders = From, Subject, Date, To\n'

/** A v3 install signing with haraka-plugin-dkim 1.x's dkim.ini and key layout, now on v4's built-in `dkim`. */
describe('v4 built-in dkim with a v3 dkim.ini [sign]', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dkim-v3-'))
  const cfg = path.join(root, 'config')
  const queue = memoryQueue()
  let server: Server
  let port: number
  before(async () => {
    fs.mkdirSync(path.join(cfg, 'dkim', 'example.test'), { recursive: true })
    const files: Record<string, string> = {
      'smtp.ini': '[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n',
      plugins: 'relay_acl\ndkim\n',
      'dkim.ini': `${SIGN}[canon]\nbody = relaxed\n`,
      'dkim/example.test/private': pem(own.privateKey),
      'dkim/example.test/selector': 'mail\n',
      'dkim.private.key': pem(fallback.privateKey),
    }
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(cfg, f), text)
    server = await createServer({
      config: { dir: cfg, watch: false },
      log: { sinks: [recordSink()] },
      queue,
      plugins: [relayAcl],
    })
    port = (await server.listen())[0]?.info.port as number
  })
  after(async () => {
    await server?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function send(from: string): Promise<Buffer> {
    queue.items.clear()
    const c = await Client.connect(port)
    try {
      await c.read()
      await c.send('EHLO client.test')
      await c.send(`MAIL FROM:<${from}>`)
      assert.match(await c.send('RCPT TO:<bob@remote.test>'), /^250 /)
      await c.send('DATA')
      c.write(
        `From: <${from}>\r\nTo: <bob@remote.test>\r\nSubject: hi\r\nDate: Thu, 17 Dec 2026 00:00:00 +0000\r\n\r\nHello  \r\n.\r\n`,
      )
      assert.match(await c.read(), /^250 /)
    } finally {
      c.close()
    }
    return [...queue.items.values()].at(-1)?.body as Buffer
  }
  const verified = async (body: Buffer) =>
    (await dkimVerify(body, { resolver })).results.map((r) => `${r.signingDomain}:${r.selector}:${r.status.result}`)

  it('signs with config/dkim/<domain>/private and selector, from the nearest parent domain', async () => {
    const body = await send('alice@mail.example.test')
    assert.deepEqual(await verified(body), ['example.test:mail:pass'])
    assert.match(body.toString(), /c=relaxed\/relaxed;/)
  })

  it('signs a domain without its own key dir with dkim.private.key as [sign] domain and selector', async () => {
    assert.deepEqual(await verified(await send('carol@other.test')), ['fallback.test:default:pass'])
  })

  it('stops signing when [sign] enabled is turned off', async () => {
    fs.writeFileSync(path.join(cfg, 'dkim.ini'), SIGN.replace('enabled = true', 'enabled = false'))
    await server.reload()
    assert.doesNotMatch((await send('alice@example.test')).toString(), /^DKIM-Signature:/im)
  })
})
