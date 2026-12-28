import assert from 'node:assert/strict'
import net from 'node:net'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import { connect_backend, try_auth_proxy } from '../../../plugins/auth/auth_proxy.js'
import line_socket from '../../fixtures/line_socket.js'

describe('auth/auth_proxy', () => {
    let plugin, connection, proxied

    const withDomains = (domains) => {
        plugin.config.get = (name) => (name === 'auth_proxy.ini' ? { main: {}, domains } : { main: {} })
    }

    beforeEach(() => {
        plugin = makePlugin('auth/auth_proxy', { register: false })
        plugin.inherits('auth/auth_base')
        connection = makeConnection()
        proxied = null
        plugin.try_auth_proxy = (conn, hosts) => {
            proxied = hosts === null ? null : [...hosts]
        }
    })

    it('register inherits the AUTH command handler from auth_base', () => {
        assert.equal(typeof makePlugin('auth/auth_proxy').hook_unrecognized_command, 'function')
    })

    describe('hook_capabilities', () => {
        for (const [tls, capabilities, methods] of [
            [true, ['AUTH PLAIN LOGIN'], ['PLAIN', 'LOGIN']],
            [false, [], undefined],
        ]) {
            it(`tls.enabled=${tls}`, async () => {
                connection.tls.enabled = tls
                connection.capabilities = []
                const rc = await new Promise((resolve) => plugin.hook_capabilities(resolve, connection))
                assert.equal(rc, undefined)
                assert.deepEqual(connection.capabilities, capabilities)
                assert.deepEqual(connection.notes.allowed_auth_methods, methods)
            })
        }
    })

    describe('check_plain_passwd', () => {
        it('rejects a username with no domain', (t, done) => {
            withDomains({})
            plugin.check_plain_passwd(connection, 'matt', 'pw', (valid) => {
                assert.equal(valid, false)
                assert.equal(proxied, null)
                done()
            })
        })

        it('proxies a configured domain', (t, done) => {
            withDomains({ 'test.com': '1.2.3.4' })
            plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', () => {})
            assert.deepEqual(proxied, ['1.2.3.4'])
            done()
        })

        it('splits a multi-host route', (t, done) => {
            withDomains({ 'test.com': '1.2.3.4, 5.6.7.8;9.10.11.12' })
            plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', () => {})
            assert.deepEqual(proxied, ['1.2.3.4', '', '5.6.7.8', '9.10.11.12'])
            done()
        })

        it('accepts an array route without throwing', (t, done) => {
            withDomains({ 'test.com': ['1.2.3.4', '5.6.7.8'] })
            plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', () => {})
            assert.deepEqual(proxied, ['1.2.3.4', '5.6.7.8'])
            done()
        })

        it('does not consume the cached config array across attempts', (t, done) => {
            const domains = { 'test.com': ['1.2.3.4', '5.6.7.8'] }
            withDomains(domains)
            plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', () => {})
            assert.deepEqual(proxied, ['1.2.3.4', '5.6.7.8'])
            // the route object the config handed us must be untouched
            assert.deepEqual(domains['test.com'], ['1.2.3.4', '5.6.7.8'])
            proxied = null
            plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', () => {})
            assert.deepEqual(proxied, ['1.2.3.4', '5.6.7.8'], 'second attempt sees the full route')
            done()
        })

        it('try_auth_proxy skips an invalid host without connecting', (t, done) => {
            const fresh = makePlugin('auth/auth_proxy', { register: false })
            fresh.try_auth_proxy(connection, ['not a host'], 'u', 'p', (valid) => {
                assert.equal(valid, false)
                done()
            })
        })

        it('try_auth_proxy does not mutate the array it is given', (t, done) => {
            const hosts = ['bad host', 'also bad']
            const before = [...hosts]
            plugin.try_auth_proxy = try_auth_proxy
            // every entry is an invalid endpoint, so it walks the whole list and fails
            plugin.try_auth_proxy(connection, hosts, 'u', 'p', (valid) => {
                assert.equal(valid, false)
                assert.deepEqual(hosts, before, 'input array unchanged')
                done()
            })
        })

        it('rejects an unconfigured domain', (t, done) => {
            withDomains({ 'test.com': '1.2.3.4' })
            plugin.check_plain_passwd(connection, 'matt@other.com', 'pw', (valid) => {
                assert.equal(valid, false)
                assert.equal(proxied, null)
                done()
            })
        })

        // The AUTH username is raw client input, never validated as an address, so
        // unlike an envelope domain it really can be `__proto__`. A bare lookup
        // returned a truthy inherited member and then threw on .split().
        for (const name of ['__proto__', 'constructor', 'valueOf', 'toString', 'hasOwnProperty']) {
            it(`rejects inherited domain '${name}' without throwing`, (t, done) => {
                withDomains({})
                assert.doesNotThrow(() => {
                    plugin.check_plain_passwd(connection, `matt@${name}`, 'pw', (valid) => {
                        assert.equal(valid, false)
                        assert.equal(proxied, null)
                        done()
                    })
                })
            })
        }

        it('rejects a non-string route instead of throwing', (t, done) => {
            withDomains({ 'test.com': 2525 })
            assert.doesNotThrow(() => {
                plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', (valid) => {
                    assert.equal(valid, false)
                    done()
                })
            })
        })

        it('rejects rather than throwing when [domains] is absent', (t, done) => {
            plugin.config.get = () => ({ main: {} })
            assert.doesNotThrow(() => {
                plugin.check_plain_passwd(connection, 'matt@test.com', 'pw', (valid) => {
                    assert.equal(valid, false)
                    done()
                })
            })
        })
    })

    describe('try_auth_proxy SMTP session', () => {
        let socket

        beforeEach(() => {
            plugin.try_auth_proxy = try_auth_proxy
            connection.local.host = 'haraka.test'
            socket = line_socket.connect()
            socket.upgrade = () => socket.emit('secure')
            socket.end = () => socket.emit('close')
            plugin.connect_backend = () => socket
        })

        const b64 = (str) => Buffer.from(str).toString('base64')
        const plain = (user) => `AUTH PLAIN ${b64(`\0${user}\0pw`)}`
        const auth_plain = plain('matt@test.com')
        const tls_none = () => {
            plugin.config.get = () => ({ main: { tls: 'none' }, domains: {} })
        }

        // script alternates backend replies with the command Haraka must send next
        const converseResult = (script, { user = 'matt@test.com', hosts = ['127.0.0.1'] } = {}) =>
            new Promise((resolve) => {
                const data = [...script]
                // send_command() clears its response buffer after write(), so a
                // reply must arrive on a later tick, as it would from a real peer
                const reply = () => {
                    while (data.length) {
                        const line = data.shift()
                        socket.emit('line', `${line}\r\n`)
                        if (line[3] === ' ') break
                    }
                }
                socket.write = (line) => {
                    assert.equal(line, `${data.shift()}\r\n`)
                    setImmediate(reply)
                    return true
                }
                const connect = plugin.connect_backend
                plugin.connect_backend = (opts) => {
                    const backend = connect(opts)
                    if (backend === socket) setImmediate(reply)
                    return backend
                }
                plugin.try_auth_proxy(connection, hosts, user, 'pw', (valid, opts) => {
                    assert.deepEqual(data, [], 'conversation incomplete')
                    resolve({ valid, opts })
                })
            })
        const converse = async (...args) => (await converseResult(...args)).valid

        for (const [name, capabilities] of [
            ['AUTH listed before STARTTLS', ['250-AUTH PLAIN LOGIN', '250 STARTTLS']],
            ['STARTTLS listed before AUTH', ['250-STARTTLS', '250 AUTH PLAIN LOGIN']],
            ['lower-case keywords', ['250-auth plain login', '250 starttls']],
        ]) {
            it(`upgrades to TLS before AUTH: ${name}`, async () => {
                const valid = await converse([
                    '220 backend ESMTP',
                    'EHLO haraka.test',
                    '250-backend',
                    ...capabilities,
                    'STARTTLS',
                    '220 ready to start TLS',
                    'EHLO haraka.test',
                    '250-backend',
                    '250 AUTH PLAIN LOGIN',
                    auth_plain,
                    '235 authenticated',
                    'QUIT',
                    '221 bye',
                ])
                assert.equal(valid, true)
            })
        }

        it('gives up on a backend that streams continuation lines', { timeout: 3000 }, async () => {
            socket.destroy = () => socket.emit('close')
            const valid = await converse([
                '220 backend ESMTP',
                'EHLO haraka.test',
                ...Array.from({ length: 101 }, (_, i) => `250-cap ${i}`),
            ])
            assert.equal(valid, false)
        })

        it('withholds credentials when STARTTLS gets a 250', async () => {
            socket.upgrade = () => assert.fail('started TLS')
            const valid = await converse([
                '220 backend ESMTP',
                'EHLO haraka.test',
                '250-AUTH PLAIN LOGIN',
                '250 STARTTLS',
                'STARTTLS',
                '250 backend',
                'QUIT',
                '221 bye',
            ])
            assert.equal(valid, false)
        })

        it('withholds credentials when the backend does not offer STARTTLS', async () => {
            const valid = await converse([
                '220 backend ESMTP',
                'EHLO haraka.test',
                '250-backend',
                '250 AUTH PLAIN LOGIN',
                'QUIT',
                '221 bye',
            ])
            assert.equal(valid, false)
        })

        for (const [tls, verify] of [
            [undefined, true],
            ['verified', true],
            ['required', false],
            ['opportunistic', false],
        ]) {
            it(`STARTTLS with rejectUnauthorized=${verify} when tls=${tls}`, async () => {
                if (tls) plugin.config.get = () => ({ main: { tls }, domains: {} })
                let upgraded
                socket.upgrade = (opts) => {
                    upgraded = opts
                    socket.emit('secure')
                }
                const valid = await converse([
                    '220 backend ESMTP',
                    'EHLO haraka.test',
                    '250 STARTTLS',
                    'STARTTLS',
                    '220 ready to start TLS',
                    'EHLO haraka.test',
                    '250 AUTH PLAIN',
                    auth_plain,
                    '235 authenticated',
                    'QUIT',
                    '221 bye',
                ])
                assert.equal(valid, true)
                assert.equal(upgraded.rejectUnauthorized, verify)
            })
        }

        const greet = ['220 backend ESMTP', 'EHLO haraka.test']
        const login = (user) => ['AUTH LOGIN', '334 VXNlcm5hbWU6', b64(user), '334 UGFzc3dvcmQ6', b64('pw')]
        const quit = ['QUIT', '221 bye']

        for (const [name, script, expected] of [
            [
                'authenticates with PLAIN',
                [...greet, '250-backend', '250 AUTH PLAIN LOGIN', auth_plain, '235 ok', ...quit],
                true,
            ],
            [
                'authenticates with LOGIN',
                [...greet, '250 AUTH LOGIN', ...login('matt@test.com'), '235 ok', ...quit],
                true,
            ],
            [
                'retries PLAIN without the domain after a 5xx',
                [...greet, '250 AUTH PLAIN', auth_plain, '535 5.7.8 bad', plain('matt'), '235 ok', ...quit],
                true,
            ],
            [
                'retries LOGIN without the domain after a 5xx',
                [
                    ...greet,
                    '250 AUTH LOGIN',
                    ...login('matt@test.com'),
                    '535 5.7.8 bad',
                    ...login('matt'),
                    '235 ok',
                    ...quit,
                ],
                true,
            ],
            ['quits when no AUTH method is compatible', [...greet, '250 AUTH CRAM-MD5', ...quit], false],
            ['quits when EHLO is rejected', [...greet, '550 go away', ...quit], false],
            ['quits on an error greeting', ['554 busy', ...quit], false],
            ['disconnects from a backend without AUTH', [...greet, '250 backend'], false],
            ['disconnects on an unrecognised response', ['garbage'], false],
        ]) {
            it(`tls=none: ${name}`, async () => {
                tls_none()
                assert.equal(await converse(script), expected)
            })
        }

        it('does not try other hosts after a 5xx for a user without a domain', async () => {
            tls_none()
            const contacted = []
            plugin.connect_backend = ({ host }) => {
                contacted.push(host)
                return socket
            }
            const valid = await converse([...greet, '250 AUTH PLAIN', plain('matt'), '535 5.7.8 bad', ...quit], {
                user: 'matt',
                hosts: ['127.0.0.1', '127.0.0.2'],
            })
            assert.equal(valid, false)
            assert.deepEqual(contacted, ['127.0.0.1'])
        })

        for (const [name, fail] of [
            ['a connection error', (s) => s.emit('error', new Error('connect ECONNREFUSED'))],
            ['a timeout', (s) => s.emit('timeout')],
        ]) {
            it(`fails over to the next host after ${name}`, async () => {
                tls_none()
                plugin.connect_backend = ({ host }) => {
                    if (host !== '192.0.2.1') return socket
                    const dead = line_socket.connect()
                    dead.end = dead.destroy = () => dead.emit('close')
                    setImmediate(fail, dead)
                    return dead
                }
                const valid = await converse([...greet, '250 AUTH PLAIN', auth_plain, '235 ok', ...quit], {
                    hosts: ['192.0.2.1', '127.0.0.1'],
                })
                assert.equal(valid, true)
            })
        }

        for (const [name, fail] of [
            ['connection errors', (s) => s.emit('error', new Error('connect ECONNREFUSED'))],
            ['timeouts', (s) => s.emit('timeout')],
        ]) {
            it(`reports 454 when every host fails with ${name}`, async () => {
                tls_none()
                const hosts = ['192.0.2.1', '192.0.2.2']
                const contacted = []
                plugin.connect_backend = ({ host }) => {
                    contacted.push(host)
                    const dead = line_socket.connect()
                    dead.end = dead.destroy = () => dead.emit('close')
                    setImmediate(fail, dead)
                    return dead
                }
                const result = await new Promise((resolve) =>
                    plugin.try_auth_proxy(connection, hosts, 'matt@test.com', 'pw', (valid, opts) =>
                        resolve({ valid, opts }),
                    ),
                )
                assert.deepEqual(contacted, hosts)
                assert.deepEqual(result, {
                    valid: false,
                    opts: { code: 454, message: '4.7.0 Temporary authentication failure' },
                })
            })
        }

        it('forwards a 4xx backend AUTH reply as temporary failure', async () => {
            tls_none()
            const result = await converseResult([
                ...greet,
                '250-backend',
                '250 AUTH PLAIN LOGIN',
                auth_plain,
                '454 4.7.0 backend busy',
                ...quit,
            ])
            assert.deepEqual(result, {
                valid: false,
                opts: { code: 454, message: '4.7.0 Temporary authentication failure' },
            })
        })

        const TEMPORARY = { code: 454, message: '4.7.0 Temporary authentication failure' }
        const refuse_then = (after) => (socket) => {
            let sent = 0
            socket.write('220 hi\r\n')
            socket.on('data', () => {
                if (sent++ === 0) socket.write('250-x\r\n250 AUTH PLAIN\r\n')
                else socket.end(`535 5.7.8 bad\r\n${after}`)
            })
        }
        for (const [name, backends, opts] of [
            ['421 greeting', [(s) => s.end('421 busy\r\n')], TEMPORARY],
            ['421 to EHLO', [(s) => s.write('220 hi\r\n') && s.once('data', () => s.end('421 busy\r\n'))], TEMPORARY],
            ['no greeting', [(s) => s.end()], TEMPORARY],
            ['535, then a dropped connection', [refuse_then('')], undefined],
            ['535, then 421', [refuse_then('421 4.7.0 too many errors\r\n')], undefined],
            ['535 from one host, no greeting from the next', [refuse_then(''), (s) => s.end()], undefined],
        ]) {
            it(`${opts ? 454 : 535} after ${name}`, async () => {
                tls_none()
                plugin.connect_backend = connect_backend
                const servers = await Promise.all(
                    backends.map(
                        (backend) =>
                            new Promise((resolve) => {
                                const server = net.createServer((socket) => {
                                    socket.on('error', () => {})
                                    backend(socket)
                                })
                                server.listen(0, '127.0.0.1', () => resolve(server))
                            }),
                    ),
                )
                try {
                    const hosts = servers.map((server) => `127.0.0.1:${server.address().port}`)
                    const result = await new Promise((resolve) =>
                        plugin.try_auth_proxy(connection, hosts, 'matt@test.com', 'pw', (...args) => resolve(args)),
                    )
                    assert.equal(result[0], false)
                    assert.deepEqual(result[1], opts)
                } finally {
                    for (const server of servers) server.close()
                }
            })
        }

        it('keeps a 535 backend AUTH rejection permanent', async () => {
            tls_none()
            const result = await converseResult([
                ...greet,
                '250 AUTH PLAIN',
                auth_plain,
                '535 5.7.8 bad',
                plain('matt'),
                '535 5.7.8 bad',
                ...quit,
            ])
            assert.deepEqual(result, { valid: false, opts: undefined })
        })

        for (const reply of ['250 ok', '200 fine', '199 hmm', '635 2.7.0 nonstandard']) {
            it(`rejects a non-235 AUTH reply: ${reply}`, async () => {
                tls_none()
                const valid = await converse([
                    ...greet,
                    '250-backend',
                    '250 AUTH PLAIN LOGIN',
                    auth_plain,
                    reply,
                    ...quit,
                ])
                assert.equal(valid, false)
            })
        }
    })
})
