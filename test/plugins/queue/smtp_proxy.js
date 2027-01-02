import * as constants from '@haraka/constants'
import assert from 'node:assert'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import { describe, it, beforeEach, afterEach, before } from 'node:test'

import { Address } from '@haraka/email-address'
import { callHook, makeConnection, makePlugin } from '@haraka/test-fixtures'

import tls_socket from '../../../tls_socket.js'
import config from '@haraka/config'

before(() => {
    constants.import(global)
})

async function startBackend(overrides = {}) {
    const replies = {
        EHLO: '250 backend',
        MAIL: '250 sender ok',
        RCPT: '250 recipient ok',
        DATA: '354 go ahead',
        '.': '250 queued as 1234',
        QUIT: '221 bye',
        ...overrides,
    }
    const lines = []
    const sockets = new Set()
    const { promise: quit, resolve: onQuit } = Promise.withResolvers()

    const server = net.createServer((socket) => {
        sockets.add(socket)
        socket.on('error', () => {})
        let inData = false
        readline.createInterface({ input: socket }).on('line', (line) => {
            lines.push(line)
            if (inData && line !== '.') return
            inData = false
            const verb = line === '.' ? '.' : line.split(/[\s:]/)[0].toUpperCase()
            if (verb === 'QUIT') onQuit()
            socket.write(`${replies[verb] ?? '500 unrecognized'}\r\n`)
            inData = verb === 'DATA' && replies.DATA.startsWith('354')
        })
        socket.write('220 backend ESMTP\r\n')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))

    return {
        port: server.address().port,
        lines,
        quit,
        close() {
            for (const s of sockets) s.destroy()
            return new Promise((resolve) => server.close(resolve))
        },
    }
}

describe('queue/smtp_proxy', () => {
    let plugin, conn

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_proxy', { register: false })
        plugin.load_smtp_proxy_ini()
        conn = makeConnection({ withTxn: true })
    })

    describe('register', () => {
        for (const [enable_outbound, hooks] of [
            [true, { queue_outbound: ['hook_queue'] }],
            [false, {}],
        ]) {
            it(`enable_outbound=${enable_outbound} registers ${JSON.stringify(hooks)}`, () => {
                plugin.load_smtp_proxy_ini = function () {
                    this.cfg = { main: { enable_outbound } }
                }
                plugin.hooks = {}
                plugin.register()
                assert.deepEqual(plugin.hooks, hooks)
            })
        }
    })

    describe('without a backend client', () => {
        for (const [hook, ...args] of [['hook_rcpt_ok', new Address('<rcpt@example.com>')], ['hook_data']]) {
            it(`${hook} continues`, async () => {
                assert.deepEqual(await callHook(plugin, hook, conn, ...args), { rc: undefined, msg: undefined })
            })
        }
    })

    it('leaves relayed mail to outbound when enable_outbound=false', async () => {
        const plugin = makePlugin('queue/smtp_proxy', { register: false })
        // no host: opening a backend session would throw
        plugin.cfg = { main: { enable_outbound: false } }
        const conn = makeConnection({ withTxn: true })
        conn.relaying = true
        assert.equal((await callHook(plugin, 'hook_mail', conn)).rc, undefined)
        assert.equal(conn.notes.smtp_client, undefined)
    })

    it('releases the backend when a rcpt plugin turns relaying on, with enable_outbound=false', async () => {
        const plugin = makePlugin('queue/smtp_proxy', { register: false })
        plugin.cfg = { main: { enable_outbound: false } }
        const conn = makeConnection({ withTxn: true })
        const calls = []
        conn.notes.smtp_client = { release: () => calls.push('release'), send_command: (c) => calls.push(c) }
        conn.relaying = true
        assert.equal((await callHook(plugin, 'hook_rcpt_ok', conn, new Address('<a@example.com>'))).rc, undefined)
        assert.deepEqual(calls, ['release'])
        assert.equal(conn.notes.smtp_client, undefined)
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

    describe('proxying to a backend', { timeout: 5000 }, () => {
        const rcpt = new Address('<rcpt@example.com>')
        let backend

        async function connectBackend(replies) {
            backend = await startBackend(replies)
            plugin.cfg.main = { host: '127.0.0.1', port: backend.port }
            plugin.tls_options = {}
            conn.server = { notes: {} }
            conn.transaction.mail_from = new Address('<sender@example.com>')
        }

        async function writeMessage() {
            for (const line of ['Subject: hi\r\n', '\r\n', 'body text\r\n']) {
                conn.transaction.add_data(Buffer.from(line))
            }
            await conn.transaction.end_data()
        }

        const neverNext = () => assert.fail('next() must not be called for a vanished transaction')

        afterEach(() => backend.close())

        it('relays MAIL, RCPT, DATA and the message, then releases the client', async () => {
            await connectBackend()
            const pass = { rc: undefined, msg: undefined }
            assert.deepEqual(await callHook(plugin, 'hook_mail', conn), pass)
            assert.deepEqual(await callHook(plugin, 'hook_rcpt_ok', conn, rcpt), pass)
            assert.deepEqual(await callHook(plugin, 'hook_data', conn), pass)
            await writeMessage()

            assert.deepEqual(await callHook(plugin, 'hook_queue', conn), { rc: OK, msg: ['queued as 1234'] })
            assert.equal(conn.notes.smtp_client, undefined)

            await backend.quit
            for (const line of ['MAIL FROM:<sender@example.com>', 'RCPT TO:<rcpt@example.com>', 'body text']) {
                assert.ok(backend.lines.includes(line), line)
            }
        })

        for (const { replies, hook, rc, msg, keepsClient } of [
            { replies: { MAIL: '550 sender rejected' }, hook: 'hook_mail', rc: 'DENY', msg: ['sender rejected'] },
            { replies: { MAIL: '451 try later' }, hook: 'hook_mail', rc: 'DENYSOFT', msg: ['try later'] },
            {
                replies: { RCPT: '550 no such user' },
                hook: 'hook_rcpt_ok',
                rc: 'DENY',
                msg: ['no such user'],
                keepsClient: true,
            },
            {
                replies: { RCPT: '452 mailbox full' },
                hook: 'hook_rcpt_ok',
                rc: 'DENYSOFT',
                msg: ['mailbox full'],
                keepsClient: true,
            },
            { replies: { DATA: '554 no data' }, hook: 'hook_data', rc: 'DENY', msg: ['no data'] },
        ]) {
            it(`${hook} answers ${rc} to backend ${Object.values(replies)[0]}`, async () => {
                await connectBackend(replies)
                const steps = ['hook_mail', 'hook_rcpt_ok', 'hook_data']
                for (const step of steps.slice(0, steps.indexOf(hook))) await callHook(plugin, step, conn, rcpt)

                assert.deepEqual(await callHook(plugin, hook, conn, rcpt), { rc: constants[rc], msg })
                assert.equal(Boolean(conn.notes.smtp_client), Boolean(keepsClient))
            })
        }

        const base64 = (str) => Buffer.from(str).toString('base64')

        for (const [auth_type, sent, replies] of [
            ['plain', [`AUTH PLAIN ${base64('user\0user\0s3cret')}`], { AUTH: '235 ok' }],
            [
                'login',
                ['AUTH LOGIN', base64('user'), base64('s3cret')],
                {
                    AUTH: '334 VXNlcm5hbWU6',
                    [base64('user').toUpperCase()]: '334 UGFzc3dvcmQ6',
                    [base64('s3cret').toUpperCase()]: '235 ok',
                },
            ],
        ]) {
            it(`authenticates with auth_type=${auth_type}`, async () => {
                await connectBackend({ EHLO: '250-backend\r\n250 AUTH PLAIN LOGIN', ...replies })
                Object.assign(plugin.cfg.main, { auth_type, auth_user: 'user', auth_pass: 's3cret' })
                assert.deepEqual(await callHook(plugin, 'hook_mail', conn), { rc: undefined, msg: undefined })
                assert.deepEqual(backend.lines.slice(1), [...sent, 'MAIL FROM:<sender@example.com>'])
            })
        }

        for (const [desc, username, password] of [
            ['User Name and Password', base64('User Name\0'), base64('Password\0')],
            ['lower case', base64('username:'), base64('password:')],
            ['empty', '', ''],
        ]) {
            it(`answers AUTH LOGIN prompts by their order: ${desc}`, async () => {
                await connectBackend({
                    EHLO: '250-backend\r\n250 AUTH LOGIN',
                    AUTH: `334 ${username}`,
                    [base64('iKa').toUpperCase()]: `334 ${password}`,
                    [base64('123456').toUpperCase()]: '235 ok',
                })
                // base64('iKa') is 'aUth', and the ini reader makes a number of an all-digit password
                Object.assign(plugin.cfg.main, { auth_type: 'login', auth_user: 'iKa', auth_pass: 123456 })
                assert.deepEqual(await callHook(plugin, 'hook_mail', conn), { rc: undefined, msg: undefined })
                assert.deepEqual(backend.lines.slice(1), [
                    'AUTH LOGIN',
                    base64('iKa'),
                    base64('123456'),
                    'MAIL FROM:<sender@example.com>',
                ])
            })
        }

        for (const more of ['more', 'UGFzc3dvcmQ6', 'VXNlcm5hbWU6']) {
            it(`defers when the backend answers the password with 334 ${more}`, async () => {
                await connectBackend({
                    EHLO: '250-backend\r\n250 AUTH LOGIN',
                    AUTH: '334 VXNlcm5hbWU6',
                    [base64('user').toUpperCase()]: '334 UGFzc3dvcmQ6',
                    [base64('s3cret').toUpperCase()]: `334 ${more}`,
                })
                Object.assign(plugin.cfg.main, { auth_type: 'login', auth_user: 'user', auth_pass: 's3cret' })
                assert.equal((await callHook(plugin, 'hook_mail', conn)).rc, DENYSOFT)
                assert.deepEqual(backend.lines.slice(1), ['AUTH LOGIN', base64('user'), base64('s3cret')])
            })
        }

        it('denies the sender when the backend refuses AUTH LOGIN', async () => {
            await connectBackend({ EHLO: '250-backend\r\n250 AUTH LOGIN', AUTH: '535 5.7.8 no' })
            Object.assign(plugin.cfg.main, { auth_type: 'login', auth_user: 'user', auth_pass: 's3cret' })
            assert.deepEqual(await callHook(plugin, 'hook_mail', conn), { rc: DENY, msg: ['5.7.8 no'] })
        })

        for (const [hook, ...args] of [['hook_rcpt_ok', rcpt], ['hook_data']]) {
            it(`${hook} releases the client when the transaction is gone`, async () => {
                await connectBackend()
                await callHook(plugin, 'hook_mail', conn)
                conn.transaction = null

                plugin[hook](neverNext, conn, ...args)
                assert.equal(conn.notes.smtp_client, undefined)
                await backend.quit
            })
        }

        for (const [EHLO, params, mail] of [
            ['250-backend\r\n250 SMTPUTF8', { SMTPUTF8: null }, 'MAIL FROM:<sender@example.com> SMTPUTF8'],
            ['250-backend\r\n250 SMTPUTF8', {}, 'MAIL FROM:<sender@example.com>'],
            ['250 backend', { SMTPUTF8: null }, 'MAIL FROM:<sender@example.com>'],
        ]) {
            it(`${mail} after EHLO ${EHLO.slice(4)}, params ${Object.keys(params)}`, async () => {
                await connectBackend({ EHLO })
                await callHook(plugin, 'hook_mail', conn, [conn.transaction.mail_from, params])
                assert.equal(backend.lines[1], mail)
            })
        }

        it('releases the client when the transaction is gone before the queued reply', async () => {
            await connectBackend()
            for (const step of ['hook_mail', 'hook_rcpt_ok', 'hook_data']) await callHook(plugin, step, conn, rcpt)
            await writeMessage()

            plugin.hook_queue(neverNext, conn)
            conn.transaction = null

            await backend.quit
            assert.equal(conn.notes.smtp_client, undefined)
        })
    })

    describe('smtp_proxy.ini reload', () => {
        it('re-derives tls_options', () => {
            let reload
            const realConfig = plugin.config
            plugin.config = Object.create(realConfig, {
                get: {
                    value: (name, opts, cb) => {
                        reload = cb
                        return realConfig.get(name, opts)
                    },
                },
            })
            plugin.load_smtp_proxy_ini()
            const first = plugin.tls_options

            reload()
            assert.notEqual(plugin.tls_options, first)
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
