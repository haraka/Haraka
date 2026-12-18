'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')
const { describe, it, beforeEach, afterEach } = require('node:test')

const { makeConnection, makePlugin } = require('@haraka/test-fixtures')

const tls_socket = require('../../tls_socket')

const plugins = require('../../plugins')

const _set_up = () => {
    this.plugin = makePlugin('tls', { register: false, configDir: 'test' })
    this.connection = makeConnection()

    // use test/config instead of ./config
    this.plugin.net_utils.set_config(this.plugin.net_utils.config.module_config(path.resolve('test')))

    this.plugin.tls_opts = {}
}

describe('tls', () => {
    beforeEach(_set_up)

    const methods = ['register', 'upgrade_connection', 'advertise_starttls', 'emit_upgrade_msg']
    for (const method of methods) {
        it(`has function ${method}`, () => {
            assert.equal(typeof this.plugin[method], 'function')
        })
    }

    describe('register', () => {
        it('with certs, should register hooks', () => {
            this.plugin.register()
            assert.ok(Object.keys(this.plugin.hooks).length)
        })
    })

    describe('emit_upgrade_msg', () => {
        it('should emit a log message', () => {
            assert.equal(
                this.plugin.emit_upgrade_msg(this.connection, true, '', {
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
                this.plugin.emit_upgrade_msg(this.connection, true, 'oops', {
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
            const c = this.connection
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
            this.plugin.timeout = 0

            this.plugin.upgrade_connection(() => {}, c, ['STARTTLS'])

            assert.equal(dataAtUpgrade, null, 'buffer cleared before upgrade()')
            assert.equal(c.current_data, null)
        })
    })

    describe('upgrade_connection inside TLS', () => {
        for (const advertised of [true, false]) {
            it(`refuses STARTTLS when TLS is already active (advertised: ${advertised})`, () => {
                const c = this.connection
                c.tls = { enabled: true, advertised }
                c.notes = {}
                c.current_data = Buffer.from('MAIL FROM:<a@example.com>\r\n')
                let upgraded = false
                c.client = {
                    upgrade() {
                        upgraded = true
                    },
                }
                const replies = []
                c.respond = (code, msg, cb) => {
                    replies.push([code, msg])
                    cb()
                }
                let rc
                this.plugin.upgrade_connection((code) => (rc = code), c, ['STARTTLS'])

                assert.deepEqual(replies, [[503, '5.5.1 TLS already active']])
                assert.equal(rc, OK)
                assert.equal(upgraded, false)
                assert.notEqual(c.current_data, null, 'TLS session continues')
            })
        }
    })

    describe('upgrade_connection after AUTH', () => {
        it('refuses STARTTLS once the client has authenticated', () => {
            const c = this.connection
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
            this.plugin.upgrade_connection((code) => (rc = code), c, ['STARTTLS'])

            assert.deepEqual(replies, [503])
            assert.equal(rc, OK)
            assert.equal(upgraded, false)
            assert.notEqual(c.current_data, null, 'plaintext session continues')
        })
    })

    // GHSA-9v5r-h9fv-hh4j: outbound uses no_tls_out|, so one direction can't disable TLS in the other
    describe('TLS NO-GO', () => {
        let saved
        beforeEach(() => {
            tls_socket.load_tls_ini()
            saved = {
                redis_cfg: tls_socket.cfg.redis,
                redis: plugins.server.notes.redis,
                valid: tls_socket.tls_valid,
            }
            tls_socket.cfg.redis = { disable_for_failed_hosts: true }
            // Haraka's loader hands a CJS plugin plugins.server as its server global
            this.plugin = plugins._load_and_compile_plugin('tls')
            this.connection.remote.ip = '192.0.2.5'
        })
        afterEach(() => {
            tls_socket.cfg.redis = saved.redis_cfg
            plugins.server.notes.redis = saved.redis
            tls_socket.tls_valid = saved.valid
        })

        it('set_notls marks the client under no_tls_in|', () => {
            const keys = []
            plugins.server.notes.redis = { setEx: (key) => (keys.push(key), Promise.resolve()) }
            this.plugin.set_notls(this.connection)
            assert.deepEqual(keys, ['no_tls_in|192.0.2.5'])
        })

        it('advertise_starttls reads no_tls_in|', async () => {
            const keys = []
            plugins.server.notes.redis = { get: (key) => (keys.push(key), Promise.resolve(null)) }
            tls_socket.tls_valid = true
            this.connection.local.port = 25
            this.connection.capabilities = []
            await new Promise((resolve) => this.plugin.advertise_starttls(resolve, this.connection))
            assert.deepEqual(keys, ['no_tls_in|192.0.2.5'])
            assert.equal(this.connection.tls.advertised, true)
        })
    })
})
