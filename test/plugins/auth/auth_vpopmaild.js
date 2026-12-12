import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import { EventEmitter, once } from 'node:events'
import net from 'node:net'

const t = {}

const _set_up = () => {
    t.backup = {}

    t.plugin = makePlugin('auth/auth_vpopmaild', { register: false })
    t.plugin.inherits('auth/auth_base')

    // reset the config/root_path
    t.plugin.config.root_path = path.resolve(import.meta.dirname, '../../../config')
    t.plugin.cfg = t.plugin.config.get('auth_vpopmaild.ini')

    t.connection = makeConnection()
    t.connection.capabilities = null
}

describe('hook_capabilities', () => {
    beforeEach(_set_up)

    it('no TLS', (tc, done) => {
        t.plugin.hook_capabilities((rc, msg) => {
            assert.equal(undefined, rc)
            assert.equal(undefined, msg)
            assert.equal(null, t.connection.capabilities)
            done()
        }, t.connection)
    })

    it('with TLS', (tc, done) => {
        t.connection.tls.enabled = true
        t.connection.capabilities = []
        t.plugin.hook_capabilities((rc, msg) => {
            assert.equal(undefined, rc)
            assert.equal(undefined, msg)
            assert.ok(t.connection.capabilities.length)
            done()
        }, t.connection)
    })

    it('with TLS, sysadmin', (tc, done) => {
        t.connection.tls.enabled = true
        t.connection.capabilities = []
        t.plugin.hook_capabilities((rc, msg) => {
            assert.equal(undefined, rc)
            assert.equal(undefined, msg)
            assert.ok(t.connection.capabilities.length)
            done()
        }, t.connection)
    })
})

describe('get_vpopmaild_socket', () => {
    beforeEach(_set_up)

    it('any', () => {
        const socket = t.plugin.get_vpopmaild_socket('foo@localhost.com')
        assert.ok(socket)
        socket.destroy()
    })
})

describe('get_plain_passwd', () => {
    beforeEach(_set_up)

    it('matt@example.com', (tc, done) => {
        if (t.plugin.cfg['example.com'].sysadmin) {
            t.plugin.get_plain_passwd('matt@example.com', (pass) => {
                assert.ok(pass)
                done()
            })
        } else {
            done()
        }
    })
})

describe('get_sock_opts prototype members', () => {
    beforeEach(_set_up)

    for (const name of ['__proto__', 'constructor', 'valueOf', 'toString', 'hasOwnProperty']) {
        it(`user '@${name}' does not select an inherited section`, () => {
            t.plugin.cfg = { main: { host: '10.9.8.7', port: 8900, sysadmin: 'a:b' } }
            const opts = t.plugin.get_sock_opts(`matt@${name}`)
            assert.equal(opts.host, '10.9.8.7')
            assert.equal(opts.port, 8900)
            assert.equal(opts.sysadmin, 'a:b')
        })
    }

    it('still selects a configured domain section', () => {
        t.plugin.cfg = { main: { host: '10.9.8.7' }, 'test.com': { host: '1.2.3.4' } }
        assert.equal(t.plugin.get_sock_opts('matt@test.com').host, '1.2.3.4')
    })

    it('does not open a socket when sysadmin is missing', (tc, done) => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: 89 } }
        let opened = false
        t.plugin.get_vpopmaild_socket = () => {
            opened = true
            return null
        }
        t.plugin.get_plain_passwd('matt@example.com', t.connection, (pw) => {
            assert.equal(pw, null)
            assert.equal(opened, false, 'socket must not be opened before the sysadmin check')
            done()
        })
    })
})

describe('vpopmaild command injection', () => {
    beforeEach(_set_up)

    const unsafe = ['x\nadd_user evil@example.com pw', 'x\r\nmod_user', 'x\tadd_user', 'a b', 'x\0y']

    for (const user of unsafe) {
        it(`check_plain_passwd rejects user ${JSON.stringify(user)} without connecting`, (tc, done) => {
            t.plugin.get_vpopmaild_socket = () => assert.fail('socket opened')
            t.plugin.check_plain_passwd(t.connection, user, 'pass', (ok) => {
                assert.equal(ok, false)
                done()
            })
        })

        it(`check_plain_passwd rejects password ${JSON.stringify(user)} without connecting`, (tc, done) => {
            t.plugin.get_vpopmaild_socket = () => assert.fail('socket opened')
            t.plugin.check_plain_passwd(t.connection, 'matt@example.com', user, (ok) => {
                assert.equal(ok, false)
                done()
            })
        })

        it(`get_plain_passwd rejects user ${JSON.stringify(user)} without connecting`, (tc, done) => {
            t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
            t.plugin.get_vpopmaild_socket = () => assert.fail('socket opened')
            t.plugin.get_plain_passwd(user, t.connection, (pw) => {
                assert.equal(pw, null)
                done()
            })
        })
    }

    it('CRAM-MD5 with an injected username fails', (tc, done) => {
        t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
        t.plugin.get_vpopmaild_socket = () => assert.fail('socket opened')
        t.plugin.check_cram_md5_passwd(t.connection, 'x\nuser_info\tvictim@example.com', 'digest', (ok) => {
            assert.equal(ok, false)
            done()
        })
    })
})

describe('get_plain_passwd reply parsing', () => {
    beforeEach(_set_up)

    const fake_vpopmaild = (replies) => {
        const sock = new EventEmitter()
        sock.writes = []
        // each reply is one TCP data event, or an array of them
        const send = () => {
            if (!replies.length) return sock.emit('close')
            for (const chunk of [replies.shift()].flat()) sock.emit('data', chunk)
        }
        sock.write = (line) => {
            sock.writes.push(line)
            setImmediate(send)
        }
        sock.end = () => setImmediate(() => sock.emit('close'))
        setImmediate(send)
        return sock
    }

    it('fails cleanly when user_info lacks a clear_text_password', (tc, done) => {
        t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
        const sock = fake_vpopmaild(['+OK\r\n', '+OK\r\n', '+OK\r\nclear_text_password\r\n.\r\n'])
        t.plugin.get_vpopmaild_socket = () => sock
        t.plugin.get_plain_passwd('matt@example.com', t.connection, (pw) => {
            assert.equal(pw, null)
            assert.deepEqual(sock.writes, ['slogin admin secret\n\r', 'user_info matt@example.com\n\r'])
            done()
        })
    })

    it('returns the parsed password', (tc, done) => {
        t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
        const sock = fake_vpopmaild(['+OK\r\n', '+OK\r\n', 'clear_text_password s3cret\r\n.\r\n'])
        t.plugin.get_vpopmaild_socket = () => sock
        t.plugin.get_plain_passwd('matt@example.com', t.connection, (pw) => {
            assert.equal(pw, 's3cret')
            done()
        })
    })

    it('waits for a password line split across data events', (tc, done) => {
        t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
        const sock = fake_vpopmaild([
            '+OK\r\n',
            '+OK\r\n',
            ['+OK\r\nname matt\r\nclear_text_password s3', 'cret\r\nquota NOQUOTA\r\n', '.\r\n'],
        ])
        t.plugin.get_vpopmaild_socket = () => sock
        t.plugin.get_plain_passwd('matt@example.com', t.connection, (pw) => {
            assert.equal(pw, 's3cret')
            assert.equal(sock.writes.at(-1), 'quit\n\r')
            done()
        })
    })

    it('fails on a user_info -ERR reply', (tc, done) => {
        t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
        const sock = fake_vpopmaild(['+OK\r\n', '+OK\r\n', '-ERR 2108 user does not exist\r\n'])
        t.plugin.get_vpopmaild_socket = () => sock
        t.plugin.get_plain_passwd('matt@example.com', t.connection, (pw) => {
            assert.equal(pw, null)
            done()
        })
    })
})

describe('vpopmaild unreachable', () => {
    beforeEach(_set_up)

    const closed_port = async () => {
        const server = net.createServer().listen(0, '127.0.0.1')
        await once(server, 'listening')
        const { port } = server.address()
        server.close()
        await once(server, 'close')
        return port
    }

    it('check_plain_passwd fails when the connection is refused', async () => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port() } }
        const ok = await new Promise((resolve) =>
            t.plugin.check_plain_passwd(t.connection, 'matt@example.com', 'pw', resolve),
        )
        assert.equal(ok, false)
    })

    it('get_plain_passwd fails when the connection is refused', async () => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port(), sysadmin: 'admin:secret' } }
        const pw = await new Promise((resolve) => t.plugin.get_plain_passwd('matt@example.com', t.connection, resolve))
        assert.equal(pw, null)
    })

    it('check_plain_passwd fails when vpopmaild stops answering', async () => {
        // allowHalfOpen: a hung vpopmaild never answers our FIN
        const server = net.createServer({ allowHalfOpen: true }).listen(0, '127.0.0.1')
        await once(server, 'listening')
        const accepted = once(server, 'connection')
        t.plugin.cfg = { main: { host: '127.0.0.1', port: server.address().port } }
        const make_socket = t.plugin.get_vpopmaild_socket.bind(t.plugin)
        t.plugin.get_vpopmaild_socket = (user) => {
            const socket = make_socket(user)
            socket.once('connect', () => socket.emit('timeout'))
            return socket
        }
        const ok = await new Promise((resolve) =>
            t.plugin.check_plain_passwd(t.connection, 'matt@example.com', 'pw', resolve),
        )
        assert.equal(ok, false)
        const [peer] = await accepted
        peer.destroy()
        server.close()
    })
})
