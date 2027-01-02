import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import net from 'node:net'
import path from 'node:path'
import { describe, it, beforeEach, afterEach, mock } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

const t = {}

const _set_up = () => {
    t.server = undefined
    t.plugin = makePlugin('auth/auth_vpopmaild', { register: false })
    t.plugin.inherits('auth/auth_base')

    t.plugin.config.root_path = path.resolve(import.meta.dirname, '../../../config')
    t.plugin.cfg = t.plugin.config.get('auth_vpopmaild.ini')

    t.connection = makeConnection()
    t.connection.capabilities = null
}

// greets with `greeting`, then answers each command line with `reply(line)`
const vpopmaild = async (reply, greeting = '+OK\r\n') => {
    const server = net.createServer((sock) => {
        sock.setEncoding('utf8')
        sock.write(greeting)
        sock.on('data', (line) => {
            if (line.startsWith('quit')) return sock.end()
            sock.write(reply(line))
        })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.plugin.cfg = { main: { host: '127.0.0.1', port: server.address().port } }
    return server
}

const closed_port = async () => {
    const server = net.createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address()
    server.close()
    await once(server, 'close')
    return port
}

describe('register', () => {
    it('blanks out the password and constrains the sender by default', () => {
        const plugin = makePlugin('auth/auth_vpopmaild')
        assert.equal(plugin.blankout_password, true)
        assert.deepEqual(plugin.hooks.mail, ['constrain_sender'])
    })

    it('skips the mail hook when constrain_sender=false', () => {
        const plugin = makePlugin('auth/auth_vpopmaild', { register: false })
        plugin.config.get = () => ({ main: { constrain_sender: false } })
        plugin.register()
        assert.equal(plugin.hooks.mail, undefined)
    })

    it('reloads auth_vpopmaild.ini when it changes', () => {
        const plugin = makePlugin('auth/auth_vpopmaild', { register: false })
        let on_change
        let loads = 0
        plugin.config.get = (name, opts, cb) => {
            on_change = cb
            return { main: { host: `10.0.0.${++loads}` } }
        }
        plugin.load_vpopmaild_ini()
        on_change()
        assert.equal(plugin.cfg.main.host, '10.0.0.2')
    })
})

describe('hook_capabilities', () => {
    beforeEach(_set_up)

    for (const [name, tls, main, expected] of [
        ['no TLS', false, { sysadmin: 'a:b' }, null],
        ['TLS', true, {}, ['PLAIN', 'LOGIN']],
        ['TLS, sysadmin', true, { sysadmin: 'a:b' }, ['PLAIN', 'LOGIN', 'CRAM-MD5']],
    ]) {
        it(name, async () => {
            t.plugin.cfg = { main }
            t.connection.tls.enabled = tls
            t.connection.capabilities = []
            const rc = await new Promise((resolve) => t.plugin.hook_capabilities(resolve, t.connection))
            assert.equal(rc, undefined)
            assert.deepEqual(t.connection.capabilities, expected ? [`AUTH ${expected.join(' ')}`] : [])
            assert.deepEqual(t.connection.notes.allowed_auth_methods, expected ?? undefined)
        })
    }
})

describe('get_vpopmaild_socket', () => {
    beforeEach(_set_up)
    afterEach(() => t.server?.close())

    it('ends the socket on a connection error instead of throwing', async () => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port() } }
        const socket = t.plugin.get_vpopmaild_socket('matt@example.com')
        await new Promise((resolve) => socket.on('close', resolve))
    })

    it('closes the connection on a timeout', async () => {
        t.server = await vpopmaild(() => '+OK\r\n')
        const socket = t.plugin.get_vpopmaild_socket('matt@example.com')
        const [peer] = await once(t.server, 'connection')
        // the unread greeting turns the close into a reset
        peer.on('error', () => {})
        const closed = new Promise((resolve) => peer.once('close', resolve))
        socket.emit('timeout')
        await closed
        assert.ok(socket.destroyed)
    })
})

describe('check_plain_passwd', () => {
    beforeEach(_set_up)
    afterEach(() => t.server?.close())

    const slogin = (line) => (line === 'slogin matt@example.com s3cret\n\r' ? '+OK\r\n' : '-ERR 0 login failed\r\n')

    for (const [name, passwd, greeting, expected] of [
        ['accepts the right password', 's3cret', undefined, true],
        ['rejects a wrong password', 'wrong', undefined, false],
        ['fails when vpopmaild does not greet with +OK', 's3cret', '-ERR busy\r\n', false],
    ]) {
        it(name, async () => {
            t.server = await vpopmaild(slogin, greeting)
            const ok = await new Promise((resolve) =>
                t.plugin.check_plain_passwd(t.connection, 'matt@example.com', passwd, resolve),
            )
            assert.equal(ok, expected)
        })
    }
})

describe('check_cram_md5_passwd via vpopmaild sysadmin', () => {
    beforeEach(_set_up)
    afterEach(() => t.server?.close())

    const ticket = '<1234.5678@haraka.test>'
    const digest = (pw) => crypto.createHmac('md5', pw).update(ticket).digest('hex')

    for (const [name, response, expected] of [
        ['accepts a digest of the stored password', digest('s3cret'), true],
        ['rejects a digest of another password', digest('wrong'), false],
    ]) {
        it(name, async () => {
            t.server = await vpopmaild((line) => {
                if (line === 'slogin admin se:cret\n\r') return '+OK\r\n'
                if (line === 'user_info matt@example.com\n\r') {
                    return '+OK\r\nname matt\r\nclear_text_password s3cret\r\n.\r\n'
                }
                return '-ERR 0 unexpected\r\n'
            })
            t.plugin.cfg.main.sysadmin = 'admin:se:cret'
            t.connection.notes.auth_ticket = ticket
            const ok = await new Promise((resolve) =>
                t.plugin.check_cram_md5_passwd(t.connection, 'matt@example.com', response, resolve),
            )
            assert.equal(ok, expected)
        })
    }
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

    const slogin = 'slogin admin secret\n\r'
    const user_info = 'user_info matt@example.com\n\r'

    for (const [name, replies, expected, writes] of [
        [
            'returns the parsed password',
            ['+OK\r\n', '+OK\r\n', 'clear_text_password s3cret\r\n.\r\n'],
            's3cret',
            [slogin, user_info, 'quit\n\r'],
        ],
        [
            'waits for a password line split across data events',
            [
                '+OK\r\n',
                '+OK\r\n',
                ['+OK\r\nname matt\r\nclear_text_password s3', 'cret\r\nquota NOQUOTA\r\n', '.\r\n'],
            ],
            's3cret',
            [slogin, user_info, 'quit\n\r'],
        ],
        [
            'fails when user_info lacks a clear_text_password',
            ['+OK\r\n', '+OK\r\n', '+OK\r\nclear_text_password\r\n.\r\n'],
            null,
            [slogin, user_info],
        ],
        [
            'fails on a user_info -ERR reply',
            ['+OK\r\n', '+OK\r\n', '-ERR 2108 user does not exist\r\n'],
            null,
            [slogin, user_info],
        ],
        ['fails when the sysadmin login is refused', ['+OK\r\n', '-ERR 0 login failed\r\n'], null, [slogin]],
        ['fails when vpopmaild does not greet with +OK', ['-ERR busy\r\n'], null, []],
    ]) {
        it(name, async () => {
            t.plugin.cfg = { main: { sysadmin: 'admin:secret' } }
            const sock = fake_vpopmaild(replies)
            t.plugin.get_vpopmaild_socket = () => sock
            const pw = await new Promise((resolve) =>
                t.plugin.get_plain_passwd('matt@example.com', t.connection, resolve),
            )
            assert.equal(pw, expected)
            assert.deepEqual(sock.writes, writes)
        })
    }
})

describe('get_plain_passwd logging', () => {
    beforeEach(_set_up)
    afterEach(() => t.server?.close())

    it('logs the stored password at protocol only', async () => {
        t.server = await vpopmaild((line) =>
            line.startsWith('slogin') ? '+OK\r\n' : '+OK\r\nclear_text_password s3cret\r\n.\r\n',
        )
        t.plugin.cfg.main.sysadmin = 'admin:secret'
        const levels = new Set()
        for (const level of ['protocol', 'debug', 'info', 'notice', 'warn', 'error']) {
            t.plugin[`log${level}`] = (...args) => {
                if (args.join().includes('s3cret')) levels.add(level)
            }
        }
        const pw = await new Promise((resolve) => t.plugin.get_plain_passwd('matt@example.com', t.connection, resolve))
        assert.equal(pw, 's3cret')
        assert.deepEqual([...levels], ['protocol'])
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

    const tempfail = { code: 454, message: '4.7.0 Temporary authentication failure' }

    it('check_plain_passwd fails temporarily when the connection is refused', async () => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port() } }
        const args = await new Promise((resolve) =>
            t.plugin.check_plain_passwd(t.connection, 'matt@example.com', 'pw', (...a) => resolve(a)),
        )
        assert.deepEqual(args, [false, tempfail])
    })

    it('get_plain_passwd fails temporarily when the connection is refused', async () => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port(), sysadmin: 'admin:secret' } }
        const args = await new Promise((resolve) =>
            t.plugin.get_plain_passwd('matt@example.com', t.connection, (...a) => resolve(a)),
        )
        assert.deepEqual(args, [null, tempfail])
    })

    it('fails temporarily on an error greeting split across chunks', async () => {
        const sock = Object.assign(new EventEmitter(), {
            setEncoding() {},
            end() {},
            write: () => assert.fail('nothing is sent after an error greeting'),
        })
        t.plugin.get_vpopmaild_socket = () => sock
        const args = new Promise((resolve) =>
            t.plugin.check_plain_passwd(t.connection, 'matt@example.com', 'pw', (...a) => resolve(a)),
        )
        sock.emit('data', '-ERR busy')
        sock.emit('data', ', try later\r\n')
        sock.emit('close')
        assert.deepEqual(await args, [false, tempfail])
    })

    for (const [timeout, ms] of [
        [30, 27000],
        [0, 300000],
    ]) {
        it(`gives the session ${ms}ms in all when the hook timeout is ${timeout}s`, async () => {
            t.plugin.timeout = timeout
            t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port() } }
            mock.timers.enable({ apis: ['setTimeout'] })
            try {
                const socket = t.plugin.get_vpopmaild_socket('matt@example.com')
                socket.on('error', () => {})
                mock.timers.tick(ms - 1)
                socket.emit('data', '+OK\r\n') // activity does not extend the deadline
                assert.equal(socket.destroyed, false)
                mock.timers.tick(1)
                assert.equal(socket.destroyed, true)
            } finally {
                mock.timers.reset()
            }
        })
    }

    it('CRAM-MD5 fails temporarily when the connection is refused', async () => {
        t.plugin.cfg = { main: { host: '127.0.0.1', port: await closed_port(), sysadmin: 'admin:secret' } }
        t.connection.notes.auth_ticket = '<1.2@mx.test>'
        const args = await new Promise((resolve) =>
            t.plugin.check_cram_md5_passwd(t.connection, 'matt@example.com', 'digest', (...a) => resolve(a)),
        )
        assert.deepEqual(args, [false, tempfail])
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
        const args = await new Promise((resolve) =>
            t.plugin.check_plain_passwd(t.connection, 'matt@example.com', 'pw', (...a) => resolve(a)),
        )
        assert.deepEqual(args, [false, tempfail])
        const [peer] = await accepted
        peer.destroy()
        server.close()
    })
})
