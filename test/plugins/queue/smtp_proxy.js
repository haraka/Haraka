import * as constants from '@haraka/constants'
import assert from 'node:assert'
import net from 'node:net'
import path from 'node:path'
import { describe, it, beforeEach, afterEach, before } from 'node:test'

import { Address } from '@haraka/email-address'
import { makeConnection, makePlugin } from '@haraka/test-fixtures'

import tls_socket from '../../../tls_socket.js'
import config from '@haraka/config'

before(() => {
    constants.import(global)
})

describe('queue/smtp_proxy', () => {
    let plugin, conn

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_proxy', { register: false })
        plugin.load_smtp_proxy_ini()
        conn = makeConnection({ withTxn: true })
    })

    describe('hook_rset', () => {
        it('calls next() when no smtp_client in notes', (t, done) => {
            plugin.hook_rset((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('releases smtp_client and calls next() when smtp_client exists', (t, done) => {
            let released = false
            conn.notes.smtp_client = {
                release: () => {
                    released = true
                },
            }
            plugin.hook_rset(() => {
                assert.equal(released, true)
                done()
            }, conn)
        })
    })

    describe('hook_reset_transaction', () => {
        it('is the same function as hook_rset', () => {
            assert.equal(plugin.hook_reset_transaction, plugin.hook_rset)
        })

        it('releases smtp_client and forgets it', (t, done) => {
            let released = false
            conn.notes.smtp_client = {
                release: () => {
                    released = true
                },
            }
            plugin.hook_reset_transaction(() => {
                assert.equal(released, true)
                assert.equal(conn.notes.smtp_client, undefined)
                done()
            }, conn)
        })
    })

    describe('hook_quit', () => {
        it('calls next() when no smtp_client in notes', (t, done) => {
            plugin.hook_quit((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('is the same function as hook_rset', () => {
            assert.equal(plugin.hook_rset, plugin.hook_quit)
        })
    })

    describe('hook_disconnect', () => {
        it('calls next() when no smtp_client in notes', (t, done) => {
            plugin.hook_disconnect((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('releases and calls next when smtp_client exists', (t, done) => {
            let released = false
            let callNextCalled = false
            conn.notes.smtp_client = {
                release: () => {
                    released = true
                },
                call_next: () => {
                    callNextCalled = true
                },
            }
            plugin.hook_disconnect(() => {
                assert.equal(released, true)
                assert.equal(callNextCalled, true)
                done()
            }, conn)
        })
    })

    describe('hook_queue', () => {
        it('calls next() when transaction is missing', (t, done) => {
            const connNoTxn = makeConnection()
            plugin.hook_queue((rc) => {
                assert.equal(rc, undefined)
                done()
            }, connNoTxn)
        })

        it('calls next() when smtp_client is not in notes', (t, done) => {
            plugin.hook_queue((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })
    })

    describe('backend refuses connection', () => {
        beforeEach(async () => {
            const server = net.createServer()
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
            const { port } = server.address()
            await new Promise((resolve) => server.close(resolve))
            plugin.cfg.main = { host: '127.0.0.1', port }
            plugin.tls_options = {}
            conn.server = { notes: {} }
            conn.transaction.mail_from = new Address('<sender@example.com>')
        })

        it('MAIL continues and RCPT does not stall', { timeout: 5000 }, async () => {
            // RCPT runs inside MAIL's next() to catch a pipelined RCPT
            // arriving before the remaining connection-error listeners run
            const cached = await new Promise((resolve) => {
                plugin.hook_mail(() => {
                    const client = conn.notes.smtp_client
                    plugin.hook_rcpt_ok(() => resolve(client), conn, new Address('<rcpt@example.com>'))
                }, conn)
            })
            assert.equal(cached, undefined)
        })
    })

    describe('tls_options', () => {
        let origTlsConfig, origTlsCfg

        beforeEach(() => {
            origTlsConfig = tls_socket.config
            origTlsCfg = tls_socket.cfg
            tls_socket.config = config.module_config(path.resolve('test'))
            tls_socket.cfg = undefined
            // re-derive with test/config in scope
            plugin.load_smtp_proxy_ini()
        })

        afterEach(() => {
            tls_socket.config = origTlsConfig
            tls_socket.cfg = origTlsCfg
        })

        it('populates tls_options from tls.ini [main]', () => {
            assert.ok(plugin.tls_options)
            assert.equal(plugin.tls_options.rejectUnauthorized, false)
            assert.equal(plugin.tls_options.minVersion, 'TLSv1')
            assert.ok(plugin.tls_options.ciphers)
            assert.ok(Array.isArray(plugin.tls_options.no_tls_hosts))
            assert.ok(Array.isArray(plugin.tls_options.force_tls_hosts))
        })

        it('reload re-derives tls_options', () => {
            const first = plugin.tls_options
            plugin.load_smtp_proxy_ini()
            assert.ok(plugin.tls_options)
            assert.notEqual(plugin.tls_options, first)
        })
    })
})
