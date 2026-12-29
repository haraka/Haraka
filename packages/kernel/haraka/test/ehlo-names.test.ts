import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from '#core'
import { readMe } from '../src/config.ts'
import { compileShaping } from '../src/outbound/index.ts'

const log = createLogger({ sinks: [], level: 'emerg' }, { scope: 'worker:0' })
const loaderOf = (me: string) => createConfigLoader({ kind: 'objects', objects: { me }, env: false }, log)

// RFC 6531 §3.7.1: the name in the greeting, EHLO and trace fields is LDH or A-label
test('config/me: a U-label host name becomes its A-label', async () => {
  assert.equal(await readMe(loaderOf('mail.bücher.example')), 'mail.xn--bcher-kva.example')
  assert.equal(await readMe(loaderOf('MX.Example')), 'MX.Example')
})

test('config/me: a name that is no host name is refused', async () => {
  await assert.rejects(readMe(loaderOf('mail.ex ämple.test')), /not a host name/)
})

test('an egress source EHLO name is ASCII: a U-label becomes its A-label and a bad name is refused', () => {
  const ehlo = (name: string) => compileShaping([{ version: 1, sources: { a: { ehlo: name } } }]).sources.get('a')?.ehlo
  assert.equal(ehlo('mail.bücher.example'), 'mail.xn--bcher-kva.example')
  assert.equal(ehlo('a.test'), 'a.test')
  assert.throws(() => ehlo('mail.ex ämple.test'), /sources\.a\.ehlo: expected a host name/)
})
