import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'

import obtls from '../../outbound/tls.js'

describe('outbound/tls non-TLS marks', () => {
    let orig_cfg, orig_db, calls

    beforeEach(() => {
        orig_cfg = obtls.cfg
        orig_db = obtls.db
        calls = []
        obtls.cfg = { redis: { disable_for_failed_hosts: true } }
        obtls.db = {
            setEx: (...args) => (calls.push(['setEx', ...args]), Promise.reject(new Error('redis down'))),
        }
    })

    afterEach(() => {
        obtls.cfg = orig_cfg
        obtls.db = orig_db
    })

    it('mark_tls_nogo resolves when Redis fails, so delivery carries on', async () => {
        await obtls.mark_tls_nogo('mx.example.com')
        assert.equal(calls[0][1], 'no_tls_out|mx.example.com')
    })

    it('check_tls_nogo reads only the outbound mark', async () => {
        obtls.db = { get: (key) => (calls.push(['get', key]), Promise.resolve(null)) }
        assert.equal(await obtls.check_tls_nogo('192.0.2.5'), null)
        assert.deepEqual(calls, [['get', 'no_tls_out|192.0.2.5']])
    })

    it('check_tls_nogo and mark_tls_nogo skip Redis when it is not configured', async () => {
        obtls.cfg = {}
        assert.equal(await obtls.check_tls_nogo('192.0.2.5'), null)
        await obtls.mark_tls_nogo('192.0.2.5')
        assert.deepEqual(calls, [])
    })

    it('check_tls_nogo returns when a host was marked', async () => {
        obtls.db = { get: async () => '2026-11-30T00:00:00Z' }
        assert.equal(await obtls.check_tls_nogo('192.0.2.5'), '2026-11-30T00:00:00Z')
    })

    it('check_tls_nogo tries TLS when Redis fails', async () => {
        obtls.db = { get: async () => Promise.reject(new Error('redis down')) }
        assert.equal(await obtls.check_tls_nogo('192.0.2.5'), null)
    })
})
