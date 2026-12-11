import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

process.env.HARAKA_TEST_DIR = import.meta.dirname
// imports are hoisted: load it after HARAKA_TEST_DIR is set
const domains = await import('../domains.mjs')

describe('domains', () => {
    describe('kind', () => {
        it('is local for a domain in config/host_list', () => {
            assert.equal(domains.kind('haraka.local'), 'local')
        })

        it('ignores case and a trailing dot', () => {
            assert.equal(domains.kind('Haraka.LOCAL.'), 'local')
        })

        it('is local for a domain matching a ^…$ entry', () => {
            assert.equal(domains.kind('mx1.haraka.test'), 'local')
            assert.equal(domains.kind('mx1.haraka.test.example.com'), null)
        })

        it('is null for a domain not listed', () => {
            assert.equal(domains.kind('example.com'), null)
        })

        it('is null without a domain', () => {
            assert.equal(domains.kind(), null)
            assert.equal(domains.kind(''), null)
        })
    })
})
