import assert from 'node:assert/strict'
import tls from 'node:tls'
import { after, before, describe, it } from 'node:test'
import {
  installPlainPlugin,
  installV3Core,
  greeted,
  removeRoot,
  sendMessage,
  serve,
  taken,
} from './v3-results-support.ts'
import { Client } from './support.ts'

/**
 * What v3's tls plugin wrote (`connection.results.add(plugin, connection.tls)` after STARTTLS) and what the wildduck
 * family reads from it: `enabled` and `cipher`.
 */
before(() => {
  installV3Core()
  installPlainPlugin('wildduck_reads', 'wildduck-reads.js')
})
after(removeRoot)

async function reads(over: 'plain' | 'starttls' | 'implicit') {
  const { server, port } = await serve({
    tls: over === 'implicit' ? 'implicit' : 'starttls',
    plugins: ['wildduck_reads'],
    files: {},
  })
  try {
    const c =
      over === 'implicit'
        ? new Client(tls.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }))
        : await greeted(port, over === 'starttls')
    if (over === 'implicit') {
      await c.read()
      await c.send('EHLO client.test')
    }
    assert.match(await sendMessage(c), /^250 /)
    const cipher = over === 'plain' ? undefined : (c.socket as tls.TLSSocket).getCipher()
    c.close()
    const message = taken[0]
    assert.ok(message)
    return {
      cipher,
      entry: message.session.get('tls'),
      read: message.txn.get('wildduck_reads')?.tls,
    }
  } finally {
    await server.close()
  }
}

describe('tls entry', () => {
  for (const over of ['starttls', 'implicit'] as const) {
    it(`${over}: enabled, verified and the negotiated cipher, as v3's connection.tls`, async () => {
      const { cipher, entry, read } = await reads(over)
      assert.ok(cipher)
      assert.equal(entry?.enabled, true)
      assert.equal(entry?.advertised, over === 'starttls')
      assert.equal(entry?.verified, false)
      const seen = entry?.cipher as { version: string; standardName: string }
      assert.deepEqual([seen.version, seen.standardName], [cipher.version, cipher.standardName])
      assert.deepEqual(read, entry?.cipher)
    })
  }

  it('a session that never upgraded has no entry, and the reader sees no TLS', async () => {
    const { entry, read } = await reads('plain')
    assert.equal(entry, undefined)
    assert.equal(read, false)
  })
})
