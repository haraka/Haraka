'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert')

const obtls = require('../../outbound/tls')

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

    it('mark_tls_nogo calls back when Redis fails, so delivery carries on', async () => {
        await new Promise((resolve) => obtls.mark_tls_nogo('mx.example.com', resolve))
        assert.equal(calls[0][1], 'no_tls_out|mx.example.com')
    })

    it('check_tls_nogo reads only the outbound mark', async () => {
        obtls.db = { get: (key) => (calls.push(['get', key]), Promise.resolve(null)) }
        await new Promise((resolve, reject) =>
            obtls.check_tls_nogo('192.0.2.5', resolve, () => reject(new Error('marked'))),
        )
        assert.deepEqual(calls, [['get', 'no_tls_out|192.0.2.5']])
    })
})
