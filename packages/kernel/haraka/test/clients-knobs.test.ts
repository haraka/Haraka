import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createLogger } from '@haraka/core'
import { sinkFor } from '../src/create-server.ts'
import { Client, type Started, start } from './support.ts'

describe('a listener host list binds every address on one port', () => {
  let s: Started
  before(async () => {
    s = await start({
      smtp: { 'listener:mx': { host: '127.0.0.1, ::1', port: 0, tls: 'none' } },
      http: { main: { host: '127.0.0.1,::1', port: 0, access_log: true } },
    })
  })
  after(() => s.stop())

  it('SMTP answers on each address', async () => {
    assert.deepEqual(
      s.server.listeners.map((l) => `${l.name} ${l.host}`),
      ['mx 127.0.0.1', 'mx ::1'],
    )
    assert.ok(s.server.listeners.every((l) => l.port === s.port))
    for (const host of ['127.0.0.1', '::1']) {
      const c = await Client.connect(s.port, host)
      assert.match(await c.read(), /^220 /)
      c.close()
    }
  })

  it('HTTP answers on each address', async () => {
    for (const host of ['127.0.0.1', '[::1]']) {
      const res = await fetch(`http://${host}:${s.http}/api/v1/livez`)
      assert.deepEqual(await res.json(), { live: true })
    }
  })

  it('logs one line per request under its connection id, without query or password', async () => {
    const auth = `Basic ${Buffer.from('carol@x.test:pw-secret').toString('base64')}`
    await (await fetch(`http://127.0.0.1:${s.http}/nope?token=q-secret`, { headers: { authorization: auth } })).text()
    const line = s.log.records.find((r) => r.msg.startsWith('GET /nope '))
    assert.match(line?.msg ?? '', /^GET \/nope 404 ms=[\d.]+ user="carol@x.test" ip=127\.0\.0\.1$/)
    assert.match(line?.conn_id ?? '', /^[0-9A-F-]{36}$/)
    assert.doesNotMatch(s.log.text(), /secret/)
  })
})

describe('log.ini timestamps', () => {
  const lines = (timestamps: boolean) => {
    const out: string[] = []
    createLogger({ sinks: [sinkFor('text', (l) => out.push(l), timestamps)], level: 'info' }, { scope: 'boot' }).info(
      'hello',
    )
    return out
  }

  it('prefix text lines with the ISO time when on', () => {
    assert.match(lines(true)[0] as string, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[INFO\] \[boot\] .*hello$/)
    assert.match(lines(false)[0] as string, /^\[INFO\] \[boot\] /)
  })
})
