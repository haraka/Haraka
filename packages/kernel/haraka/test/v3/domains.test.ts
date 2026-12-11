import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { domains, Plugin } from '../../src/v3/index.ts'

describe("domains.mjs (haraka_require('domains.mjs'))", () => {
  afterEach(() => domains.useHostList(null))

  it('is local for a domain the server lists, else null; null without a server', () => {
    assert.equal(domains.kind('example.com'), null)
    domains.useHostList((d) => d === 'example.com')
    assert.equal(domains.kind('example.com'), 'local')
    assert.equal(domains.kind('example.net'), null)
    assert.equal(domains.kind(''), null)
    assert.equal(domains.kind(undefined), null)
  })

  it('is what a v3 plugin gets from haraka_require', () => {
    assert.equal(Plugin.prototype.haraka_require.call({}, 'domains.mjs'), domains)
  })
})
