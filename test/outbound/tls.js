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
        assert.equal(calls[0][1], 'no_tls|mx.example.com')
    })
})
