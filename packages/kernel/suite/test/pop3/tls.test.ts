import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { assertLogIds } from '../../../../../tools/log-ids/index.ts'
import { Pop3Client, selfSigned, startServer, type TestServer } from './support/server.ts'

describe('STLS (RFC 2595)', () => {
  let server: TestServer
  before(async () => {
    selfSigned()
    server = await startServer({ tls: 'starttls' })
  })
  after(() => server.close())

  it('upgrades, then offers USER and SASL and no more STLS', async () => {
    const c = await Pop3Client.connect(server.port)
    const caps = await c.command('CAPA', true)
    assert.match(caps, /\r\nSTLS\r\n/)
    assert.doesNotMatch(caps, /USER|SASL/)
    assert.equal(await c.command('STLS'), '+OK Begin TLS negotiation\r\n')
    await c.starttls()
    const after = await c.command('CAPA', true)
    assert.match(after, /\r\nUSER\r\nSASL PLAIN LOGIN\r\n/)
    assert.doesNotMatch(after, /STLS/)
    assert.equal(await c.command('STLS'), '-ERR Already using TLS\r\n')
    assert.equal(await c.login(), '+OK Maildrop has 0 messages (0 octets)\r\n')
    assert.equal(await c.command('STLS'), '-ERR STLS is not valid after authentication\r\n')
    await c.command('QUIT')
    assertLogIds(server.capture)
  })

  it('refuses STLS after UTF8 and stops offering it (RFC 6856 §2.1)', async () => {
    const c = await Pop3Client.connect(server.port)
    assert.match(await c.command('CAPA', true), /\r\nSTLS\r\n/)
    assert.equal(await c.command('UTF8'), '+OK UTF-8 mode on\r\n')
    assert.doesNotMatch(await c.command('CAPA', true), /STLS/)
    assert.equal(await c.command('STLS'), '-ERR STLS is not allowed after UTF8\r\n')
    c.close()
  })

  it('drops commands pipelined behind STLS and forgets USER', async () => {
    const c = await Pop3Client.connect(server.port)
    await c.command('USER alice')
    c.send('STLS\r\nUSER mallory\r\n')
    assert.equal(await c.read(), '+OK Begin TLS negotiation\r\n')
    await c.starttls()
    assert.equal(await c.command('PASS secret'), '-ERR USER first\r\n')
    assert.equal(await c.command('NOOP'), '-ERR NOOP is not valid before authentication\r\n')
    c.close()
  })

  it('a failed handshake closes the connection', async () => {
    const c = await Pop3Client.connect(server.port)
    await c.command('STLS')
    c.send('this is not a client hello\r\n')
    await c.closed
  })
})

describe('pop3s: implicit TLS (RFC 8314)', () => {
  let server: TestServer
  before(async () => {
    server = await startServer({ tls: 'implicit' })
  })
  after(() => server.close())

  it('allows USER/PASS at once and never offers STLS', async () => {
    const c = await Pop3Client.connect(server.port, true)
    assert.equal(c.greeting, '+OK Haraka POP3 ready\r\n')
    const caps = await c.command('CAPA', true)
    assert.match(caps, /USER/)
    assert.doesNotMatch(caps, /STLS/)
    assert.equal(await c.command('STLS'), '-ERR Already using TLS\r\n')
    assert.equal(await c.login(), '+OK Maildrop has 0 messages (0 octets)\r\n')
    await c.command('QUIT')
  })
})
