import assert from 'node:assert/strict'
import type tls from 'node:tls'
import { describe, it } from 'node:test'
import type { CertStore } from '#core'
import { sniCallback } from '../src/http.ts'
import { captureLog, cert, key } from './wire/support.ts'

const contextFor = (sni: NonNullable<tls.TlsOptions['SNICallback']>, name: string) =>
  new Promise<tls.SecureContext | undefined>((resolve, reject) =>
    sni(name, (err, ctx) => (err ? reject(err) : resolve(ctx))),
  )

describe('HTTPS SNI', () => {
  it('builds one context per certificate, however many names the store answers with it', async () => {
    const store: CertStore = {
      name: 'fallback',
      lookup: async (name) => {
        if (name === 'missing.test') return null
        if (name === 'broken.test') throw new Error('store down')
        return { key, cert, names: ['localhost'], notAfter: 0 }
      },
    }
    const { log, lines } = captureLog()
    const sni = sniCallback(store, log, 'TLSv1.2') as NonNullable<tls.TlsOptions['SNICallback']>
    const a = await contextFor(sni, 'a.test')
    assert.ok(a)
    assert.equal(await contextFor(sni, 'B.TEST'), a)
    assert.equal(await contextFor(sni, 'missing.test'), undefined)
    assert.equal(await contextFor(sni, 'broken.test'), undefined)
    assert.ok(lines.some((l) => l.includes('certificate for broken.test: store down')))
  })
})
