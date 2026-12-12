import assert from 'node:assert'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import line_socket from '../../fixtures/line_socket.js'

describe('auth/auth_bridge', () => {
    let plugin

    beforeEach(() => {
        plugin = makePlugin('auth/auth_bridge', { register: false })
        plugin.load_flat_ini()
    })

    it('register proxies to the configured host through auth_proxy', (t, done) => {
        const registered = makePlugin('auth/auth_bridge')
        registered.connect_backend = (opts) => {
            assert.deepEqual(opts, { host: 'localhost', port: 25 })
            const socket = line_socket.connect()
            setImmediate(() => socket.emit('close'))
            return socket
        }
        registered.check_plain_passwd(makeConnection(), 'testuser', 'testpass', (result) => {
            assert.equal(result, false)
            done()
        })
    })

    describe('load_flat_ini', () => {
        it('loads smtp_bridge.ini config', () => {
            assert.ok(plugin.cfg)
            assert.ok(plugin.cfg.main)
        })

        it('cfg.main.host defaults to localhost', () => {
            assert.equal(plugin.cfg.main.host, 'localhost')
        })

        it('reloads smtp_bridge.ini when it changes', () => {
            let on_change
            let loads = 0
            plugin.config.get = (name, cb) => {
                on_change = cb
                return { main: { host: `mx${++loads}.example.com` } }
            }
            plugin.load_flat_ini()
            on_change()
            assert.equal(plugin.cfg.main.host, 'mx2.example.com')
        })
    })

    describe('check_plain_passwd', () => {
        let conn

        beforeEach(() => {
            conn = makeConnection()
        })

        it('calls try_auth_proxy with port 25 when no port configured', (t, done) => {
            plugin.cfg.main = { host: 'mail.example.com' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                assert.equal(host, 'mail.example.com:25')
                assert.equal(user, 'testuser')
                assert.equal(passwd, 'testpass')
                cb(true)
            }
            plugin.check_plain_passwd(conn, 'testuser', 'testpass', (result) => {
                assert.equal(result, true)
                done()
            })
        })

        it('calls try_auth_proxy with host:port when port is configured', (t, done) => {
            plugin.cfg.main = { host: 'mail.example.com', port: '587' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                assert.equal(host, 'mail.example.com:587')
                cb(true)
            }
            plugin.check_plain_passwd(conn, 'testuser', 'testpass', (result) => {
                assert.equal(result, true)
                done()
            })
        })

        it('brackets an IPv6 host', (t, done) => {
            plugin.cfg.main = { host: '2001:db8::1', port: '587' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                assert.equal(host, '[2001:db8::1]:587')
                cb(true)
            }
            plugin.check_plain_passwd(conn, 'testuser', 'testpass', () => done())
        })

        it('does not parse a port out of a bare IPv6 host', (t, done) => {
            plugin.cfg.main = { host: '2001:db8::1:25', port: '587' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                assert.equal(host, '[2001:db8::1:25]:587')
                cb(true)
            }
            plugin.check_plain_passwd(conn, 'testuser', 'testpass', () => done())
        })

        it('keeps a port already present in host', (t, done) => {
            plugin.cfg.main = { host: 'mail.example.com:2525', port: '587' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                assert.equal(host, 'mail.example.com:2525')
                cb(true)
            }
            plugin.check_plain_passwd(conn, 'testuser', 'testpass', () => done())
        })

        it('fails without proxying when host is invalid', (t, done) => {
            plugin.cfg.main = { host: 'not a host' }
            plugin.try_auth_proxy = () => assert.fail('should not proxy')
            plugin.check_plain_passwd(conn, 'testuser', 'testpass', (result) => {
                assert.equal(result, false)
                done()
            })
        })

        it('passes authentication failure through to callback', (t, done) => {
            plugin.cfg.main = { host: 'mail.example.com' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                cb(false)
            }
            plugin.check_plain_passwd(conn, 'baduser', 'badpass', (result) => {
                assert.equal(result, false)
                done()
            })
        })

        it('passes the connection object to try_auth_proxy', (t, done) => {
            plugin.cfg.main = { host: 'mail.example.com' }
            plugin.try_auth_proxy = (connection, host, user, passwd, cb) => {
                assert.equal(connection, conn)
                cb(true)
            }
            plugin.check_plain_passwd(conn, 'user', 'pass', () => done())
        })
    })
})
