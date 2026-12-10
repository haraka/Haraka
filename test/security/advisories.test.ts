import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import { createServer, type Server } from 'haraka'
import { Client, recordSink } from '../../packages/kernel/haraka/test/support.ts'

/** Attacks from haraka/Haraka security advisories, run against the real server booted from a v3 config dir. */
const fixtures = path.join(import.meta.dirname, '..', 'fixtures', 'tls')
const roots: string[] = []
const peers: net.Server[] = []
after(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true })
  for (const p of peers) p.close()
})

async function serve(files: Record<string, string>, ownPlugins: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ghsa-'))
  roots.push(root)
  const cfg = path.join(root, 'config')
  fs.mkdirSync(cfg)
  fs.mkdirSync(path.join(root, 'plugins'))
  const base = {
    me: 'mx.test\n',
    'http.ini': '[main]\nenabled=false\n',
    'tls.ini': `[main]\nkey=${path.join(fixtures, 'key.pem')}\ncert=${path.join(fixtures, 'cert.pem')}\n`,
    'smtp.ini': '[main]\nnodes=0\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=starttls\n',
    host_list: 'example.com\n',
  }
  for (const [f, t] of Object.entries({ ...base, ...files })) fs.writeFileSync(path.join(cfg, f), t)
  for (const [f, t] of Object.entries(ownPlugins)) fs.writeFileSync(path.join(root, 'plugins', f), t)
  const log = recordSink()
  const server: Server = await createServer({ config: { dir: cfg, watch: false }, log: { sinks: [log], level: 'info' } })
  const listeners = await server.listen()
  return { server, root, log, ports: listeners.map((l) => l.info.port), port: listeners[0]?.info.port ?? 0 }
}

/**
 * A next hop as lenient as the MTAs the smuggling advisories name: a bare CR or LF ends a line, and a line of a dot
 * (NUL-prefixed too) ends DATA. Every command it reads is kept, so a smuggled transaction shows as a second MAIL.
 */
async function lenientBackend(): Promise<{ port: number; commands: string[]; messages: string[] }> {
  const commands: string[] = []
  const messages: string[] = []
  const server = net.createServer((s) => {
    let buf = ''
    let data: string[] | null = null
    s.setEncoding('latin1')
    s.write('220 backend ESMTP\r\n')
    s.on('data', (d: string) => {
      buf += d
      for (let m = /\r\n|\r|\n/.exec(buf); m !== null; m = /\r\n|\r|\n/.exec(buf)) {
        const line = buf.slice(0, m.index)
        buf = buf.slice(m.index + m[0].length)
        if (data !== null) {
          if (line === '.' || line === '\0.') {
            messages.push(data.join('\n'))
            data = null
            s.write('250 2.0.0 queued\r\n')
          } else data.push(line)
          continue
        }
        if (line === '') continue
        commands.push(line)
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === 'EHLO') s.write('250-backend\r\n250-PIPELINING\r\n250 8BITMIME\r\n')
        else if (verb === 'DATA') {
          data = []
          s.write('354 go ahead\r\n')
        } else if (verb === 'QUIT') s.end('221 bye\r\n')
        else s.write('250 OK\r\n')
      }
    })
    s.on('error', () => undefined)
  })
  peers.push(server)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as net.AddressInfo).port, commands, messages }
}

async function forwarding() {
  const backend = await lenientBackend()
  const s = await serve({
    plugins: 'rcpt_to.in_host_list\nqueue/smtp_forward\n',
    'smtp_forward.ini': `[main]\nhost=127.0.0.1\nport=${backend.port}\ntls=none\n`,
  })
  return { ...s, backend }
}

async function openData(port: number, ehlo = 'EHLO client.test'): Promise<Client> {
  const c = await Client.connect(port)
  await c.read()
  await c.send(ehlo)
  assert.match(await c.send('MAIL FROM:<x@attacker.test>'), /^250 /)
  assert.match(await c.send('RCPT TO:<bob@example.com>'), /^250 /)
  return c
}

const smuggled = 'MAIL FROM:<ceo@example.com>\r\nRCPT TO:<ceo@internal.test>\r\nDATA\r\nSubject: smuggled\r\n\r\nevil\r\n'
const mails = (commands: string[]) => commands.filter((c) => /^MAIL FROM/i.test(c))

describe('SMTP smuggling into the next hop', () => {
  it('GHSA-rp4q-8m6x-c43c: a stuffed dot line in the header section reaches the next hop stuffed', async () => {
    const { server, backend, port } = await forwarding()
    try {
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      c.write(`From: <x@attacker.test>\r\n..\r\n${smuggled.replaceAll('\r\n.', '\r\n..')}..\r\n\r\nouter body\r\n.\r\n`)
      assert.match(await c.read(), /^250 /)
      c.close()
      assert.deepEqual(mails(backend.commands), ['MAIL FROM:<x@attacker.test>'])
      assert.equal(backend.messages.length, 1)
    } finally {
      await server.close()
    }
  })

  it('GHSA-g5rr-3jv6-cjvv: a DATA line .<CR><CR><LF> neither ends DATA nor reaches the next hop', async () => {
    const { server, backend, port } = await forwarding()
    try {
      const c = await openData(port)
      assert.match(await c.send('DATA'), /^354 /)
      c.write(`From: <x@attacker.test>\r\nSubject: outer\r\n\r\nouter body\r\n.\r\r\n${smuggled}.\r\n`)
      assert.match(await c.read(), /^451 /)
      await c.closed
      assert.deepEqual(mails(backend.commands), [])
      assert.deepEqual(backend.messages, [])
    } finally {
      await server.close()
    }
  })

  // The payloads the report lists: bare CR and LF around the dot, with and without a NUL
  const payloads = ['\n.\n', '\n.\r', '\r.\n', '\r.\r', '\n.\r\n', '\r.\r\n', '\r\n\x00.\r\n', '\n\x00.\n', '\r\x00.\r\n']
  it('GHSA-55c8-h7h9-mw83: no bare CR/LF dot sequence ends DATA here or at the next hop', async () => {
    const { server, backend, port } = await forwarding()
    try {
      for (const p of payloads) {
        const c = await openData(port)
        assert.match(await c.send('DATA'), /^354 /)
        c.write(`Subject: outer\r\n\r\nouter${p}${smuggled}.\r\n`)
        const reply = await c.read()
        assert.doesNotMatch(reply, /^354 |^250 .*\n/, JSON.stringify(p))
        c.close()
        // BDAT carries the bytes as they are: the forward must still not end the message early
        const b = await openData(port)
        const body = `Subject: outer\r\n\r\nouter${p}${smuggled}`
        b.write(`BDAT ${Buffer.byteLength(body, 'latin1')} LAST\r\n`)
        b.write(Buffer.from(body, 'latin1'))
        assert.match(await b.read(), /^250 /, JSON.stringify(p))
        b.close()
      }
      assert.deepEqual(new Set(mails(backend.commands)), new Set(['MAIL FROM:<x@attacker.test>']))
      assert.equal(backend.messages.length, mails(backend.commands).length)
    } finally {
      await server.close()
    }
  })
})
