import assert from 'node:assert'
import { describe, it, beforeEach } from 'node:test'

import { callMail, callRcpt, makeConnection, makePlugin } from '@haraka/test-fixtures'

const t = {}

const _set_up = () => {
    t.plugin = makePlugin('record_envelope_addresses')
    t.connection = makeConnection({ withTxn: true })
}

describe('record_envelope_addresses', () => {
    beforeEach(_set_up)

    describe('hook_mail', () => {
        it('adds X-Envelope-From header from MAIL FROM address', (tc, done) => {
            callMail(t.plugin, t.connection, 'sender@example.com').then(() => {
                const vals = t.connection.transaction.header.get_all('X-Envelope-From')
                assert.equal(vals.length, 1, 'header was added')
                assert.equal(vals[0], 'sender@example.com')
                done()
            })
        })

        it('does not throw when connection has no transaction', (tc, done) => {
            t.connection.transaction = null
            callMail(t.plugin, t.connection, 'sender@example.com').then(() => {
                assert.ok(true, 'next was called without error')
                done()
            })
        })
    })

    describe('hook_rcpt', () => {
        it('adds X-Envelope-To header from RCPT TO address', (tc, done) => {
            callRcpt(t.plugin, t.connection, 'rcpt@example.com').then(() => {
                const vals = t.connection.transaction.header.get_all('X-Envelope-To')
                assert.equal(vals.length, 1, 'header was added')
                assert.equal(vals[0], 'rcpt@example.com')
                done()
            })
        })

        it('adds X-Envelope-To header for each recipient', (tc, done) => {
            Promise.all([
                callRcpt(t.plugin, t.connection, 'one@example.com'),
                callRcpt(t.plugin, t.connection, 'two@example.com'),
            ]).then(() => {
                const vals = t.connection.transaction.header.get_all('X-Envelope-To')
                assert.equal(vals.length, 2, 'two headers added')
                assert.equal(vals[0], 'one@example.com')
                assert.equal(vals[1], 'two@example.com')
                done()
            })
        })

        it('does not throw when connection has no transaction', (tc, done) => {
            t.connection.transaction = null
            callRcpt(t.plugin, t.connection, 'rcpt@example.com').then(() => {
                assert.ok(true, 'next was called without error')
                done()
            })
        })
    })
})
