'use strict'

const assert = require('node:assert')
const { describe, it, beforeEach, before } = require('node:test')

const { makeConnection, makePlugin } = require('@haraka/test-fixtures')

before(() => {
    require('@haraka/constants').import(global)
})

describe('queue/smtp_bridge', () => {
    describe('hook_data_post', () => {
        let plugin, conn

        beforeEach(() => {
            plugin = makePlugin('queue/smtp_bridge')
            plugin.load_flat_ini()
            conn = makeConnection({ withTxn: true })
        })

        it('calls next() when no transaction', (t, done) => {
            const connNoTxn = makeConnection()
            plugin.hook_data_post((rc) => {
                assert.equal(rc, undefined)
                done()
            }, connNoTxn)
        })

        it('copies auth_user from connection notes to transaction notes', (t, done) => {
            conn.notes.auth_user = 'alice'
            conn.notes.auth_passwd = 'secret'
            plugin.hook_data_post((rc) => {
                assert.equal(rc, undefined)
                assert.equal(conn.transaction.notes.auth_user, 'alice')
                done()
            }, conn)
        })

        it('copies auth_passwd from connection notes to transaction notes', (t, done) => {
            conn.notes.auth_user = 'bob'
            conn.notes.auth_passwd = 'mypassword'
            plugin.hook_data_post(() => {
                assert.equal(conn.transaction.notes.auth_passwd, 'mypassword')
                done()
            }, conn)
        })

        it('copies undefined auth values when not set on connection', (t, done) => {
            plugin.hook_data_post(() => {
                assert.equal(conn.transaction.notes.auth_user, undefined)
                assert.equal(conn.transaction.notes.auth_passwd, undefined)
                done()
            }, conn)
        })
    })

    describe('hook_route', () => {
        let plugin

        const route = (notes = {}) =>
            new Promise((resolve) => {
                plugin.hook_route((rc, changes) => resolve({ rc, changes }), { todo: { notes } })
            })

        beforeEach(() => {
            plugin = makePlugin('queue/smtp_bridge')
        })

        it('relays everything to the configured host', async () => {
            plugin.cfg.main = { host: 'relay.example.com' }
            const { rc, changes } = await route()
            assert.equal(rc, OK)
            assert.equal(changes.relay.host, 'relay.example.com')
        })

        it('passes port and auth_type from config', async () => {
            plugin.cfg.main = { host: 'relay.example.com', port: '587', auth_type: 'PLAIN' }
            const { changes } = await route()
            assert.equal(changes.relay.port, '587')
            assert.equal(changes.relay.auth_type, 'PLAIN')
        })

        it('passes the session credentials from the notes', async () => {
            plugin.cfg.main = { host: 'relay.example.com' }
            const { changes } = await route({ auth_user: 'alice', auth_passwd: 'secret' })
            assert.equal(changes.relay.auth_user, 'alice')
            assert.equal(changes.relay.auth_pass, 'secret')
        })
    })
})
