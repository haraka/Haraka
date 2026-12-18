import assert from 'node:assert/strict'
import type net from 'node:net'
import tls from 'node:tls'
import { after, before, describe, it } from 'node:test'
import type { AccountId, AuthIdentity, PrincipalId } from '#core'
import { type SaslService, saslServiceRef } from 'haraka-suite/auth'
import { Client, memoryQueue, type Started, start, tlsCert, tlsKey } from './support.ts'

const identity = (username: string): AuthIdentity => ({
  principal: username as PrincipalId,
  account: username as AccountId,
  username,
  authzid: null,
  mechanism: 'PLAIN',
  credential: 'password',
  tenant: null,
  domain: null,
})

/** AUTH as the auth service offers it: nothing before TLS (RFC 3207 §4.2), PLAIN and LOGIN inside. */
const sasl: SaslService = {
  mechanisms: (ctx) => (ctx.tls ? ['PLAIN', 'LOGIN'] : []),
  start(mechanism) {
    if (mechanism !== 'PLAIN') return null
    return {
      async step(response) {
        if (response === null) return { type: 'challenge', data: new Uint8Array(0) }
        const [, user, pass] = Buffer.from(response).toString().split('\0')
        if (pass !== 'secret') return { type: 'failure', reason: 'bad-credentials' }
        return { type: 'success', identity: identity(user as string) }
      },
      abort: () => undefined,
    }
  },
  verifyPassword: async () => ({ ok: false, reason: 'bad-credentials' }),
}

const b64 = (s: string) => Buffer.from(s).toString('base64')
const login = `AUTH PLAIN ${b64('\0alice@example.com\0secret')}`

describe('auth = none on the MX listener', () => {
  let s: Started
  before(async () => {
    s = await start(
      {
        smtp: {
          main: { host_list: '' },
          'listener:mx': { host: '127.0.0.1', port: 0, tls: 'starttls', auth: 'none' },
          'listener:submission': {
            host: '127.0.0.1',
            port: 0,
            tls: 'starttls',
            auth: 'required',
            sender_check: false,
          },
          'listener:submissions': {
            host: '127.0.0.1',
            port: 0,
            tls: 'implicit',
            auth: 'required',
            sender_check: false,
          },
        },
        tls: { main: { key: tlsKey.toString(), cert: tlsCert.toString() } },
      },
      { queue: memoryQueue(), services: [{ ref: saslServiceRef, impl: sasl }] },
    )
  })
  after(() => s.stop())
  const port = (name: string) => s.server.listeners.find((l) => l.name === name)?.port as number

  it('the MX: no AUTH in EHLO, inside STARTTLS too; AUTH is an unknown command; MAIL needs no login', async () => {
    const c = await Client.connect(port('mx'))
    await c.read()
    assert.doesNotMatch(await c.send('EHLO c.test'), /AUTH/)
    assert.equal(await c.send(login), '500 5.5.1 Unrecognized command')
    assert.equal(await c.send('STARTTLS'), '220 2.0.0 Go ahead.')
    await c.starttls()
    assert.doesNotMatch(await c.send('EHLO c.test'), /AUTH/)
    assert.equal(await c.send(login), '500 5.5.1 Unrecognized command')
    assert.match(await c.send('MAIL FROM:<x@far.test>'), /^250 /)
    c.close()
  })

  it('submission (STARTTLS): AUTH PLAIN LOGIN in EHLO, a login succeeds and MAIL follows', async () => {
    const c = await Client.connect(port('submission'))
    await c.read()
    assert.doesNotMatch(await c.send('EHLO c.test'), /AUTH/)
    assert.equal(await c.send('MAIL FROM:<alice@example.com>'), '530 5.7.0 Authentication required')
    assert.equal(await c.send('STARTTLS'), '220 2.0.0 Go ahead.')
    await c.starttls()
    assert.match(await c.send('EHLO c.test'), /\n250[- ]AUTH PLAIN LOGIN$/m)
    assert.equal(await c.send(login), '235 2.7.0 Authentication successful')
    assert.match(await c.send('MAIL FROM:<alice@example.com>'), /^250 /)
    c.close()
  })

  it('submissions (implicit TLS): AUTH PLAIN LOGIN in EHLO, a login succeeds and MAIL follows', async () => {
    const socket = tls.connect({ port: port('submissions'), host: '127.0.0.1', rejectUnauthorized: false })
    await new Promise((resolve) => socket.once('secureConnect', resolve))
    const c = new Client(socket as unknown as net.Socket)
    await c.read()
    assert.match(await c.send('EHLO c.test'), /\n250[- ]AUTH PLAIN LOGIN$/m)
    assert.equal(await c.send(login), '235 2.7.0 Authentication successful')
    assert.match(await c.send('MAIL FROM:<alice@example.com>'), /^250 /)
    c.close()
  })
})
