import assert from 'node:assert/strict'
import { test } from 'node:test'
import { domainLanguage, routedDirectory } from '#auth'
import { memoryDirectory } from '../deliver/support/directory.ts'

test('domainLanguage: a backend that stores none answers null; a routed one asks the backend that owns the domain', async () => {
  const plain = memoryDirectory({ domains: [{ name: 'plain.example', kind: 'local' }] })
  const french = memoryDirectory({ domains: [{ name: 'corp.example', kind: 'local', language: 'fr-CA' }] })
  assert.equal(await domainLanguage(plain, 'plain.example'), null)
  assert.equal(await domainLanguage(plain, 'nowhere.example'), null)
  assert.equal(await domainLanguage(french, 'corp.example'), 'fr-CA')
  const routed = routedDirectory([{ backend: french, domains: ['Corp.Example'] }], plain)
  assert.equal(await domainLanguage(routed, 'CORP.example.'), 'fr-CA')
  assert.equal(await domainLanguage(routed, 'plain.example'), null)
})
