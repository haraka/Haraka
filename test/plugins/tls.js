import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

const t = {}

const _set_up = () => {
    t.plugin = makePlugin('tls', { register: false, configDir: 'test' })
    t.connection = makeConnection()

    // use test/config instead of ./config
    t.plugin.net_utils.set_config(t.plugin.net_utils.config.module_config(path.resolve('test')))

    t.plugin.tls_opts = {}
}

describe('tls', () => {
    beforeEach(_set_up)

    const methods = ['register', 'upgrade_connection', 'advertise_starttls', 'emit_upgrade_msg']
    for (const method of methods) {
        it(`has function ${method}`, () => {
            assert.equal(typeof t.plugin[method], 'function')
        })
    }

    describe('register', () => {
        it('with certs, should register hooks', () => {
            t.plugin.register()
            assert.ok(Object.keys(t.plugin.hooks).length)
        })
    })

    describe('emit_upgrade_msg', () => {
        it('should emit a log message', () => {
            assert.equal(
                t.plugin.emit_upgrade_msg(t.connection, true, '', {
                    subject: {
                        CN: 'TLS.subject',
                        O: 'TLS.org',
                    },
                }),
                'secured: verified=true cn="TLS.subject" organization="TLS.org"',
            )
        })

        it('should emit a log message with error', () => {
            assert.equal(
                t.plugin.emit_upgrade_msg(t.connection, true, 'oops', {
                    subject: {
                        CN: 'TLS.subject',
                        O: 'TLS.org',
                    },
                }),
                'secured: verified=true error="oops" cn="TLS.subject" organization="TLS.org"',
            )
        })
    })

    describe('upgrade_connection (STARTTLS injection)', () => {
        // RFC 3207 §4: data pipelined after STARTTLS but before the TLS
        // handshake must be discarded, not processed on the cleartext channel.
        it('discards pipelined plaintext before the TLS handshake', () => {
            const c = t.connection
            c.tls = { advertised: true }
            c.notes = {}
            // attacker pipelined an injected command after STARTTLS
            c.current_data = Buffer.from('RCPT TO:<victim@example.com>\r\n')
            let dataAtUpgrade = 'UPGRADE_NOT_CALLED'
            c.client = {
                upgrade() {
                    dataAtUpgrade = c.current_data
                },
            }
            c.respond = () => {} // bypass the real _process_data path
            t.plugin.timeout = 0

            t.plugin.upgrade_connection(() => {}, c, ['STARTTLS'])

            assert.equal(dataAtUpgrade, null, 'buffer cleared before upgrade()')
            assert.equal(c.current_data, null)
        })
    })

    describe('upgrade_connection after AUTH', () => {
        it('refuses STARTTLS once the client has authenticated', () => {
            const c = t.connection
            c.tls = { advertised: true }
            c.notes = { auth_user: 'test' }
            c.current_data = Buffer.from('MAIL FROM:<a@example.com>\r\n')
            let upgraded = false
            c.client = {
                upgrade() {
                    upgraded = true
                },
            }
            const replies = []
            c.respond = (code, msg, cb) => {
                replies.push(code)
                cb()
            }
            let rc
            t.plugin.upgrade_connection((code) => (rc = code), c, ['STARTTLS'])

            assert.deepEqual(replies, [503])
            assert.equal(rc, OK)
            assert.equal(upgraded, false)
            assert.notEqual(c.current_data, null, 'plaintext session continues')
        })
    })
})
