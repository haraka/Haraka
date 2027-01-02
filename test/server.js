import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import tls from 'node:tls'
import * as constants from '@haraka/constants'
import * as net_utils from '@haraka/net-utils'

import { endpoint } from '@haraka/net-utils'
import * as message from '@haraka/email-message'

import smtp_client from '../smtp_client.js'
import tls_socket from '../tls_socket.js'
import config_lib from '@haraka/config'
import Server from '../server.js'
// keeps the outbound queue dir created at startup out of test/
import './fixtures/outbound.js'
import Module from 'node:module'
import cluster from 'node:cluster'

const { get_client } = smtp_client

// self-signed, so clients trust it as its own CA
const TEST_CERT = fs.readFileSync(path.resolve('test/config/tls_cert.pem'))

const t = {}

function fixtureConfig(name) {
    const testRoot = path.resolve('test')
    return config_lib.module_config(testRoot, path.resolve('test/fixtures', name))
}

function useHaproxyFixture(server, name) {
    const originalConfig = net_utils.config
    const originalConnectionCfg = server.connection.cfg
    const config = fixtureConfig(name)
    net_utils.set_config(config)
    server.connection.cfg = config.get('connection.ini', { booleans: ['+haproxy.enabled'] })
    return () => {
        net_utils.set_config(originalConfig)
        server.connection.cfg = originalConnectionCfg
    }
}

// ─── CRAM-MD5 helper ──────────────────────────────────────────────────────────

/** Compute a CRAM-MD5 response to a server challenge. */
const cramMd5Response = (user, pass, challenge) => {
    const decoded = Buffer.from(challenge, 'base64').toString()
    const hmac = createHmac('md5', pass).update(decoded).digest('hex')
    return Buffer.from(`${user} ${hmac}`).toString('base64')
}

// ─── Server lifecycle helpers ─────────────────────────────────────────────────

const setupServer = async (ip_port) => {
    process.env.YES_REALLY_DO_DISCARD = '1'
    process.env.HARAKA_TEST_DIR = path.resolve('test')
    const test_cfg_path = path.resolve('test')

    t.server = Server
    t.config = config_lib.module_config(test_cfg_path)
    t.server.logger.loglevel = 6
    t.server.config = t.config.module_config(test_cfg_path)
    t.server.plugins.config = t.config.module_config(test_cfg_path)

    t.server.load_smtp_ini()
    t.server.cfg.main.listen = ip_port
    t.server.cfg.main.smtps_port = 2465

    await t.server.load_default_tls_config()
    await t.server.createServer({})
}

const tearDownServer = async () => {
    delete process.env.YES_REALLY_DO_DISCARD
    delete process.env.HARAKA_TEST_DIR
    const closed = t.server.listeners.map((l) => once(l, 'close'))
    t.server.stopListeners()
    t.server.plugins.registered_hooks = {}
    await Promise.all(closed)
}

// ─── SMTP session helper ──────────────────────────────────────────────────────

/**
 * Deliver a message via smtp_client and return a Promise that resolves on
 * acceptance (dot event) or rejects on any SMTP error (bad_code event).
 *
 * When `user`/`pass` are provided, CRAM-MD5 authentication is performed
 * before sending the message, inside STARTTLS unless `starttls` is false.
 */
const sendMessage = ({
    host = '127.0.0.1',
    port,
    from = '<test@haraka.local>',
    to = '<discard@haraka.local>',
    user,
    pass,
    body = 'Hello from smtp_client test',
    starttls = true,
} = {}) =>
    new Promise((resolve, reject) => {
        get_client(
            { notes: {} },
            (client) => {
                let credsSent = false
                let secured = false

                client
                    .on('greeting', (cmd) => client.send_command(cmd, host))
                    .on('helo', () => {
                        if (user && starttls && !secured) {
                            client.load_tls_options({ servername: undefined, ca: TEST_CERT })
                            client.socket.once('secure', () => {
                                secured = true
                                client.emit('greeting', 'EHLO')
                            })
                            client.send_command('STARTTLS')
                        } else if (user && !credsSent) {
                            client.authenticating = true
                            client.send_command('AUTH', 'CRAM-MD5')
                        } else {
                            client.send_command('MAIL', `FROM:${from}`)
                        }
                    })
                    .on('auth', () => {
                        if (client.authenticated) {
                            client.send_command('MAIL', `FROM:${from}`)
                        } else if (!credsSent) {
                            credsSent = true
                            const resp = cramMd5Response(user, pass, client.response[0])
                            // Write CRAM-MD5 response directly (no command prefix)
                            client.command = 'auth'
                            client.response = []
                            client.socket.write(`${resp}\r\n`)
                        }
                    })
                    .on('mail', () => client.send_command('RCPT', `TO:${to}`))
                    .on('rcpt', () => client.send_command('DATA'))
                    .on('data', () => {
                        const stream = new message.stream({ main: { spool_after: 1024 } }, 'testId')
                        stream.on('end', () => client.socket.write('.\r\n'))
                        stream.add_line('Subject: test\r\n')
                        stream.add_line('\r\n')
                        stream.add_line(`${body}\r\n`)
                        stream.add_line_end()
                        client.start_data(stream)
                    })
                    .on('dot', () => {
                        client.release()
                        resolve()
                    })
                    .on('bad_code', (code, msg) => {
                        client.release()
                        reject(new Error(`${code} ${msg}`))
                    })
            },
            { host, port, connect_timeout: 5 },
        )
    })

const listen = (server, host = '127.0.0.1') =>
    new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, host, () => {
            server.removeListener('error', reject)
            resolve()
        })
    })

const close = (server) =>
    new Promise((resolve) => {
        server.close(resolve)
    })

const withTimeout = (promise, ms, msg) =>
    new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(msg)), ms)
        promise.then(
            (result) => {
                clearTimeout(timer)
                resolve(result)
            },
            (err) => {
                clearTimeout(timer)
                reject(err)
            },
        )
    })

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('message parser', () => {
    it("writes its messages to Haraka's log", (t) => {
        t.mock.property(Server.logger, 'loglevel', Server.logger.levels.NOTICE)
        const log = t.mock.method(Server.logger, 'log', () => {})
        new message.Header().parse(['not a header\n'])
        assert.equal(log.mock.callCount(), 1)
        assert.match(log.mock.calls[0].arguments[1], /^\[NOTICE\] \[-\] \[email-message\] Header did not look right/)
    })
})

describe('server', () => {
    // ── get_listen_addrs ──────────────────────────────────────────────────────
    describe('get_listen_addrs', () => {
        beforeEach(() => {
            t.config = config_lib
            t.server = Server
        })

        const cases = [
            {
                desc: 'IPv4 fully qualified',
                args: [{ listen: '127.0.0.1:25' }],
                expected: ['127.0.0.1:25'],
            },
            {
                desc: 'IPv4, default port',
                args: [{ listen: '127.0.0.1' }],
                expected: ['127.0.0.1:25'],
            },
            {
                desc: 'IPv4, custom port',
                args: [{ listen: '127.0.0.1' }, 250],
                expected: ['127.0.0.1:250'],
            },
            {
                desc: 'IPv6 fully qualified',
                args: [{ listen: '[::1]:25' }],
                expected: ['[::1]:25'],
            },
            {
                desc: 'IPv6, default port',
                args: [{ listen: '[::1]' }],
                expected: ['[::1]:25'],
            },
            {
                desc: 'IPv6, custom port',
                args: [{ listen: '[::1]' }, 250],
                expected: ['[::1]:250'],
            },
            {
                desc: 'IPv4 & IPv6 fully qualified',
                args: [{ listen: '127.0.0.1:25,[::1]:25' }],
                expected: ['127.0.0.1:25', '[::1]:25'],
            },
            {
                desc: 'IPv4 & IPv6, default port',
                args: [{ listen: '127.0.0.1:25,[::1]' }],
                expected: ['127.0.0.1:25', '[::1]:25'],
            },
            {
                desc: 'IPv4 & IPv6, custom port',
                args: [{ listen: '127.0.0.1,[::1]' }, 250],
                expected: ['127.0.0.1:250', '[::1]:250'],
            },
            {
                desc: 'legacy port, default host',
                args: [{ port: 2525 }],
                expected: ['[::0]:2525'],
            },
            {
                desc: 'legacy listen_host IPv4',
                args: [{ listen_host: '127.0.0.1', port: 2525 }],
                expected: ['127.0.0.1:2525'],
            },
            {
                desc: 'legacy listen_host bare IPv6',
                args: [{ listen_host: '2001:db8::1:25', port: 2525 }],
                expected: ['[2001:db8::1:25]:2525'],
            },
            {
                desc: 'legacy listen_host bracketed IPv6',
                args: [{ listen_host: '[::1]', port: 2525 }],
                expected: ['[::1]:2525'],
            },
            {
                desc: 'invalid listen entry is kept verbatim for setup to report',
                args: [{ listen: '127.0.0.1:25,bogus host' }],
                expected: ['127.0.0.1:25', 'bogus host'],
            },
            {
                desc: 'legacy port out of range is kept for setup to report',
                args: [{ listen_host: '127.0.0.1', port: 70000 }],
                expected: ['127.0.0.1:70000'],
            },
            {
                desc: 'legacy listen_host is prepended to listen',
                args: [{ listen_host: '127.0.0.1', port: 2525, listen: '[::1]:25' }],
                expected: ['127.0.0.1:2525', '[::1]:25'],
            },
        ]

        for (const { desc, args, expected } of cases) {
            it(desc, () => {
                assert.deepEqual(t.server.get_listen_addrs(...args), expected)
            })
        }
    })

    // ── load_smtp_ini ─────────────────────────────────────────────────────────
    describe('load_smtp_ini', () => {
        beforeEach(() => {
            t.config = config_lib
            t.server = Server
        })

        it('saves settings to Server.cfg', () => {
            t.server.load_smtp_ini()
            const c = t.server.cfg.main
            assert.notEqual(c.daemonize, undefined)
            assert.notEqual(c.daemon_log_file, undefined)
            assert.notEqual(c.daemon_pid_file, undefined)
        })
    })

    // ── get_smtp_server ───────────────────────────────────────────────────────
    describe('get_smtp_server', () => {
        beforeEach(async () => {
            t.config = config_lib.module_config(path.resolve('test'))
            t.server = Server
            t.server.config = t.config
            t.server.plugins.config = t.config
            await t.server.load_default_tls_config()
        })

        it('gets a net server object', async () => {
            const server = await t.server.get_smtp_server(endpoint('0.0.0.0:2501'), 10)
            if (!server) {
                if (process.env.CI) return
                assert.fail('unable to bind to 0.0.0.0:2501')
            }
            assert.ok(server)
            assert.equal(server.has_tls, false)
            const count = await new Promise((res) => server.getConnections((err, n) => res(n)))
            assert.equal(count, 0)
        })

        it('gets a TLS net server object', async () => {
            t.server.cfg.main.smtps_port = 2502
            const server = await t.server.get_smtp_server(endpoint('0.0.0.0:2502'), 10)
            if (!server) {
                if (process.env.CI) return
                assert.fail('unable to bind to 0.0.0.0:2502')
            }
            assert.ok(server)
            assert.equal(server.has_tls, true)
            const count = await new Promise((res) => server.getConnections((err, n) => res(n)))
            assert.equal(count, 0)
        })

        it('survives an SMTPS client that is gone before onConnect', async () => {
            t.server.cfg.main.smtps_port = 0
            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
            // a peer that leaves mid-handshake has no remoteAddress, so setupClient destroys it
            const tlsServer = server.tlsServer || server
            tlsServer.prependListener('secureConnection', (socket) => socket.destroy())
            let client

            try {
                await listen(server)
                client = tls.connect({ port: server.address().port, host: '127.0.0.1', ca: TEST_CERT })
                client.on('error', () => {})
                await withTimeout(once(client, 'close'), 1000, 'left open')
            } finally {
                if (client) client.destroy()
                await close(server)
            }
        })

        it('accepts PROXY v1 before the SMTPS TLS handshake', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_allowed')
            t.server.cfg.main.smtps_port = 0

            // PROXY-before-TLS takes slightly longer than the default 10 ms timeout on Windows,
            // use 50 ms timeout to avoid flaky tests (default is 300000 ms).
            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 50)
            const tlsErrors = []
            let raw
            let client

            server.on('tlsClientError', (err) => {
                tlsErrors.push(err)
            })

            try {
                await listen(server)

                raw = net.connect(server.address().port, '127.0.0.1')
                await withTimeout(
                    Promise.race([
                        once(raw, 'connect'),
                        once(raw, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'SMTPS TCP connection timed out',
                )

                raw.write('PROXY TCP4 127.0.0.1 127.0.0.1 42310 465\r\n')
                client = tls.connect({
                    socket: raw,
                    ca: TEST_CERT,
                    servername: 'localhost',
                })

                await withTimeout(
                    Promise.race([
                        once(client, 'secureConnect'),
                        once(client, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'SMTPS PROXY handshake timed out',
                )
                const [banner] = await withTimeout(once(client, 'data'), 3000, 'SMTPS PROXY banner timed out')
                assert.match(banner.toString(), /^220 /)
                assert.equal(tlsErrors.length, 0)
            } finally {
                if (client) client.destroy()
                else if (raw) raw.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('accepts direct SMTPS from a PROXY-allowed peer', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_allowed')
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
            const tlsErrors = []
            let client

            server.on('tlsClientError', (err) => {
                tlsErrors.push(err)
            })

            try {
                await listen(server)

                client = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    ca: TEST_CERT,
                    servername: 'localhost',
                })

                await withTimeout(
                    Promise.race([
                        once(client, 'secureConnect'),
                        once(client, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'direct SMTPS handshake timed out',
                )
                const [banner] = await withTimeout(once(client, 'data'), 3000, 'direct SMTPS banner timed out')
                assert.match(banner.toString(), /^220 /)
                assert.equal(tlsErrors.length, 0)
            } finally {
                if (client) client.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('preserves TLS server events for SMTPS connections', async () => {
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
            let ocspRequests = 0
            let first
            let second

            server.tlsServer.on('OCSPRequest', (cert, issuer, cb) => {
                ocspRequests++
                cb()
            })

            try {
                await listen(server)

                first = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    ca: TEST_CERT,
                    requestOCSP: true,
                    servername: 'localhost',
                    maxVersion: 'TLSv1.2',
                })

                await withTimeout(
                    Promise.race([
                        once(first, 'secureConnect'),
                        once(first, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'first SMTPS handshake timed out',
                )
                const session = first.getSession()
                first.destroy()
                await withTimeout(once(first, 'close'), 3000, 'first SMTPS close timed out')

                second = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    ca: TEST_CERT,
                    requestOCSP: true,
                    servername: 'localhost',
                    maxVersion: 'TLSv1.2',
                    session,
                })

                await withTimeout(
                    Promise.race([
                        once(second, 'secureConnect'),
                        once(second, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'resumed SMTPS handshake timed out',
                )

                assert.equal(ocspRequests, 1)
                assert.equal(second.isSessionReused(), true)
            } finally {
                if (second) second.destroy()
                if (first) first.destroy()
                await close(server)
            }
        })

        it('uses direct TLS for SMTPS when HAProxy support is disabled', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_disabled')
            t.server.cfg.main.smtps_port = 0

            let server
            let client

            try {
                server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
                assert.equal(server.tlsServer, undefined)

                await listen(server)

                client = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    ca: TEST_CERT,
                    servername: 'localhost',
                })

                await withTimeout(
                    Promise.race([
                        once(client, 'secureConnect'),
                        once(client, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'direct TLS fallback handshake timed out',
                )
            } finally {
                if (client) client.destroy()
                if (server) await close(server)
                restoreHaproxyConfig()
            }
        })

        it('accepts direct SMTPS from an untrusted PROXY peer', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_untrusted')
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
            let client

            try {
                await listen(server)

                client = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    ca: TEST_CERT,
                    servername: 'localhost',
                })

                await withTimeout(
                    Promise.race([
                        once(client, 'secureConnect'),
                        once(client, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'untrusted direct SMTPS handshake timed out',
                )
            } finally {
                if (client) client.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('rejects malformed SMTPS PROXY lines before TLS', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_allowed')
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
            let raw

            try {
                await listen(server)

                raw = net.connect(server.address().port, '127.0.0.1')
                await withTimeout(once(raw, 'connect'), 3000, 'malformed PROXY TCP connection timed out')
                raw.write('PROXY TCP4 nope 127.0.0.1 42310 465\r\n')

                const [response] = await withTimeout(once(raw, 'data'), 3000, 'malformed PROXY response timed out')
                assert.match(response.toString(), /^421 Invalid PROXY format/)
            } finally {
                if (raw) raw.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('rejects oversized SMTPS PROXY lines before TLS', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_allowed')
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
            let raw

            try {
                await listen(server)

                raw = net.connect(server.address().port, '127.0.0.1')
                await withTimeout(once(raw, 'connect'), 3000, 'oversized PROXY TCP connection timed out')
                raw.write(`PROXY ${'x'.repeat(513)}`)

                const [response] = await withTimeout(once(raw, 'data'), 3000, 'oversized PROXY response timed out')
                assert.match(response.toString(), /^421 Invalid PROXY format/)
            } finally {
                if (raw) raw.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('times out waiting for SMTPS PROXY from an allowed peer', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_allowed')
            const originalSetTimeout = global.setTimeout
            global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, ms === 30 * 1000 ? 20 : ms, ...args)
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
            let raw

            try {
                await listen(server)

                raw = net.connect(server.address().port, '127.0.0.1')
                await withTimeout(once(raw, 'connect'), 3000, 'PROXY timeout TCP connection timed out')

                const [response] = await withTimeout(once(raw, 'data'), 3000, 'PROXY timeout response timed out')
                assert.match(response.toString(), /^421 PROXY timeout/)
            } finally {
                global.setTimeout = originalSetTimeout
                if (raw) raw.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('accepts byte-by-byte direct SMTPS from a PROXY-allowed peer', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_allowed')
            t.server.cfg.main.smtps_port = 0

            const server = await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
            let raw
            let client

            try {
                await listen(server)

                raw = net.connect(server.address().port, '127.0.0.1')
                await withTimeout(once(raw, 'connect'), 3000, 'fragmented direct SMTPS TCP connection timed out')

                const write = raw.write.bind(raw)
                raw.write = (chunk, encoding, cb) => {
                    if (typeof encoding === 'function') {
                        cb = encoding
                        encoding = undefined
                    }
                    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding)
                    let pos = 0
                    const write_next = () => {
                        if (pos >= buffer.length) {
                            if (cb) cb()
                            return
                        }
                        write(buffer.subarray(pos, pos + 1))
                        pos++
                        setImmediate(write_next)
                    }
                    write_next()
                    return true
                }

                client = tls.connect({
                    socket: raw,
                    ca: TEST_CERT,
                    servername: 'localhost',
                })

                await withTimeout(
                    Promise.race([
                        once(client, 'secureConnect'),
                        once(client, 'error').then(([err]) => {
                            throw err
                        }),
                    ]),
                    3000,
                    'fragmented direct SMTPS handshake timed out',
                )
                const [banner] = await withTimeout(
                    once(client, 'data'),
                    3000,
                    'fragmented direct SMTPS banner timed out',
                )
                assert.match(banner.toString(), /^220 /)
            } finally {
                if (client) client.destroy()
                else if (raw) raw.destroy()
                await close(server)
                restoreHaproxyConfig()
            }
        })

        it('keeps an SMTPS requireAuthorized port out of STARTTLS listeners', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(t.server, 'haproxy_disabled')
            const { main } = tls_socket.cfg
            const origRequireAuthorized = main.requireAuthorized
            const origRejectUnauthorized = tls_socket.certsByHost['*'].rejectUnauthorized
            const starttls = tls_socket.createServer((socket) => {
                socket.on('error', () => {})
                socket.upgrade(() => socket.write('220 secured\r\n'))
            })

            try {
                t.server.cfg.main.smtps_port = 0
                main.requireAuthorized = [0] // the port of the ephemeral SMTPS endpoint
                await t.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
                main.requireAuthorized = origRequireAuthorized

                await listen(starttls)
                const client = tls.connect({
                    port: starttls.address().port,
                    host: '127.0.0.1',
                    ca: TEST_CERT,
                })
                client.on('error', () => {})
                const outcome = await withTimeout(
                    Promise.race([
                        new Promise((resolve) => client.once('data', () => resolve('served'))),
                        new Promise((resolve) => client.once('close', () => resolve('closed'))),
                    ]),
                    3000,
                    'STARTTLS handshake timed out',
                )
                client.destroy()
                assert.equal(outcome, 'served')
            } finally {
                main.requireAuthorized = origRequireAuthorized
                tls_socket.certsByHost['*'].rejectUnauthorized = origRejectUnauthorized
                await close(starttls)
                restoreHaproxyConfig()
            }
        })
    })

    // ── listener binding ──────────────────────────────────────────────────────
    describe('listener binding', () => {
        const fakeServer = (failures) => {
            const server = new EventEmitter()
            server.bound = []
            server.listen = (opts, cb) => {
                setImmediate(() => {
                    const code = failures[opts.host]
                    if (code) return server.emit('error', Object.assign(new Error(code), { code }))
                    server.bound.push(`${opts.host}:${opts.port}`)
                    cb()
                })
            }
            return server
        }

        let originals
        beforeEach(() => {
            t.server = Server
            originals = {
                default_listen_addr: t.server.default_listen_addr,
                logerror: t.server.logerror,
                logwarn: t.server.logwarn,
                get_listen_addrs: t.server.get_listen_addrs,
                get_smtp_server: t.server.get_smtp_server,
                dump_and_exit: t.server.logger.dump_and_exit,
            }
            t.server.logerror = () => {}
            t.server.logwarn = () => {}
        })

        afterEach(() => {
            t.server.default_listen_addr = originals.default_listen_addr
            t.server.logerror = originals.logerror
            t.server.logwarn = originals.logwarn
            t.server.get_listen_addrs = originals.get_listen_addrs
            t.server.get_smtp_server = originals.get_smtp_server
            t.server.logger.dump_and_exit = originals.dump_and_exit
        })

        it('falls back to IPv4 when the default [::0] is unsupported', async () => {
            t.server.default_listen_addr = '[::0]:2525'
            const server = fakeServer({ '::0': 'EAFNOSUPPORT' })
            await t.server.bind_smtp_listener(endpoint('[::0]:2525'), server)
            assert.deepEqual(server.bound, ['0.0.0.0:2525'])
        })

        it('does not fall back for an explicitly configured IPv6 listener', async () => {
            t.server.default_listen_addr = undefined
            const server = fakeServer({ '::0': 'EAFNOSUPPORT' })
            await assert.rejects(t.server.bind_smtp_listener(endpoint('[::0]:2525'), server), {
                code: 'EAFNOSUPPORT',
            })
            assert.deepEqual(server.bound, [])
        })

        it('does not fall back for an explicit [::0] listener alongside the default', async () => {
            t.server.get_listen_addrs({ port: 2525, listen: '[::0]:25' })
            const server = fakeServer({ '::0': 'EAFNOSUPPORT' })
            await assert.rejects(t.server.bind_smtp_listener(endpoint('[::0]:25'), server), {
                code: 'EAFNOSUPPORT',
            })
            assert.deepEqual(server.bound, [])
        })

        it('does not fall back on other bind errors', async () => {
            t.server.default_listen_addr = '[::0]:2525'
            const server = fakeServer({ '::0': 'EADDRINUSE' })
            await assert.rejects(t.server.bind_smtp_listener(endpoint('[::0]:2525'), server), { code: 'EADDRINUSE' })
        })

        it('setup_smtp_listeners exits rather than rejecting when a bind fails', async () => {
            let exitCode
            t.server.get_listen_addrs = () => ['127.0.0.1:2525']
            t.server.get_smtp_server = async () => fakeServer({ '127.0.0.1': 'EADDRINUSE' })
            t.server.logger.dump_and_exit = (code) => {
                exitCode = code
            }
            await t.server.setup_smtp_listeners({ run_hooks: () => assert.fail('hooks ran') }, 'master', 1000)
            assert.equal(exitCode, -1)
        })
    })

    // ── get_http_docroot ──────────────────────────────────────────────────────
    describe('get_http_docroot', () => {
        beforeEach(() => {
            t.config = config_lib
            t.server = Server
        })

        it('gets a fs path', () => {
            assert.ok(t.server.get_http_docroot())
        })
    })

    describe('lifecycle helpers', () => {
        beforeEach(() => {
            t.server = Server
            t.server.cfg = t.server.cfg || { main: {} }
            t.server.cfg.main = t.server.cfg.main || {}
        })

        it('init_child_respond OK path starts HTTP listeners', () => {
            let called = 0
            const original = t.server.setup_http_listeners
            t.server.setup_http_listeners = () => {
                called++
            }
            try {
                t.server.init_child_respond(constants.ok)
                assert.equal(called, 1)
            } finally {
                t.server.setup_http_listeners = original
            }
        })

        it('init_child_respond error path kills master and exits', () => {
            process.env.CLUSTER_MASTER_PID = '12345'
            const originalKill = process.kill
            const originalDump = t.server.logger.dump_and_exit
            let killed = null
            let exitCode = null
            process.kill = (pid) => {
                killed = pid
            }
            t.server.logger.dump_and_exit = (code) => {
                exitCode = code
            }
            try {
                t.server.init_child_respond(constants.deny, 'nope')
                assert.equal(killed, '12345')
                assert.equal(exitCode, 1)
            } finally {
                process.kill = originalKill
                t.server.logger.dump_and_exit = originalDump
                delete process.env.CLUSTER_MASTER_PID
            }
        })

        describe('listening', () => {
            const ids = { staff: 20, nobody: 65534 }
            const original = {}
            let creds

            beforeEach(() => {
                t.server.cfg.main.group = 'staff'
                t.server.cfg.main.user = 'nobody'
                t.server.ready = 0
                for (const fn of ['getgid', 'setgid', 'setgroups', 'getuid', 'setuid']) original[fn] = process[fn]
                // the kernel's rules: only root changes its uid/gid, and only root calls setgroups
                const set = (key, name) => {
                    if (creds.uid !== 0 && ids[name] !== creds[key]) throw new Error('EPERM')
                    creds[key] = ids[name]
                }
                process.getgid = () => creds.gid
                process.setgid = (name) => set('gid', name)
                process.setgroups = (groups) => {
                    if (creds.uid !== 0) throw new Error('EPERM')
                    creds.groups = groups
                }
                process.getuid = () => creds.uid
                process.setuid = (name) => set('uid', name)
            })

            afterEach(() => {
                Object.assign(process, original)
                mock.restoreAll()
                t.server.listeners = []
                delete t.server.cfg.main.group
                delete t.server.cfg.main.user
            })

            it('drops root to the configured uid/gid, without its groups, and marks ready', () => {
                creds = { uid: 0, gid: 0, groups: [0] }
                t.server.listening()
                assert.deepEqual(creds, { uid: 65534, gid: 20, groups: [] })
                assert.equal(t.server.ready, 1)
            })

            it('gives unix sockets to the configured group', () => {
                const chown = mock.method(fs, 'chownSync', () => {})
                t.server.listeners = [{ address: () => '/run/haraka.sock' }, { address: () => ({ port: 25 }) }]
                creds = { uid: 0, gid: 0, groups: [0] }
                t.server.listening()
                assert.deepEqual(
                    chown.mock.calls.map((c) => c.arguments),
                    [['/run/haraka.sock', -1, 20]],
                )
            })

            it('marks ready when already running as the configured uid/gid', () => {
                creds = { uid: 65534, gid: 20, groups: [20] }
                t.server.listening()
                assert.deepEqual(creds, { uid: 65534, gid: 20, groups: [20] })
                assert.equal(t.server.ready, 1)
            })
        })

        it('sendToMaster calls receiveAsMaster when not clustered', () => {
            const originalCluster = t.server.cluster
            const originalReceive = t.server.receiveAsMaster
            const seen = []
            t.server.cluster = null
            t.server.receiveAsMaster = (cmd, params) => {
                seen.push([cmd, params])
            }
            try {
                t.server.sendToMaster('flushQueue', ['example.com'])
                assert.deepEqual(seen[0], ['flushQueue', ['example.com']])
            } finally {
                t.server.cluster = originalCluster
                t.server.receiveAsMaster = originalReceive
            }
        })

        it('receiveAsMaster runs an allowlisted command', () => {
            const originalFlush = t.server.flushQueue
            const seen = []
            t.server.flushQueue = (domain) => seen.push(domain)
            try {
                t.server.receiveAsMaster('flushQueue', ['example.com'])
                assert.deepEqual(seen, ['example.com'])
            } finally {
                t.server.flushQueue = originalFlush
            }
        })

        it('receiveAsMaster refuses everything else on Server without throwing', () => {
            const errors = []
            const originalLogError = t.server.logerror
            const originalDaemonize = t.server.daemonize
            let daemonized = false
            t.server.logerror = (msg) => errors.push(msg)
            t.server.daemonize = () => (daemonized = true)
            try {
                for (const cmd of ['notACommand', 'daemonize', 'cfg', 'listeners', '__proto__', 'constructor']) {
                    assert.doesNotThrow(() => t.server.receiveAsMaster(cmd, []), cmd)
                }
                assert.equal(daemonized, false)
                assert.equal(errors.length, 6)
            } finally {
                t.server.logerror = originalLogError
                t.server.daemonize = originalDaemonize
            }
        })
    })

    describe('HTTP helpers', () => {
        beforeEach(() => {
            t.server = Server
        })

        it('handle404 serves html/json/text based on request accepts', () => {
            const makeReq = (kind) => ({
                accepts(type) {
                    return type === kind
                },
            })
            const responses = []
            const makeRes = () => ({
                status(code) {
                    responses.push({ code })
                    return this
                },
                sendFile(name, opts) {
                    responses.push({ type: 'html', name, opts })
                },
                send(body) {
                    responses.push({ type: 'body', body })
                },
            })

            t.server.handle404(makeReq('html'), makeRes())
            t.server.handle404(makeReq('json'), makeRes())
            t.server.handle404(makeReq('none'), makeRes())

            assert.equal(responses[0].code, 404)
            assert.equal(responses[1].type, 'html')
            assert.equal(responses[3].type, 'body')
            assert.deepEqual(responses[3].body, { err: 'Not found' })
            assert.equal(responses[5].body, 'Not found!')
        })

        it('init_http_respond logs and returns when ws is unavailable', () => {
            const originalRequire = Module.prototype.require
            const originalLogError = t.server.logerror
            const errors = []
            t.server.logerror = (msg) => {
                errors.push(msg)
            }
            t.server.http = { server: {} }
            Module.prototype.require = function (id) {
                if (id === 'ws') throw new Error('ws missing')
                return originalRequire.apply(this, arguments)
            }
            try {
                t.server.init_http_respond()
                assert.equal(errors.length > 0, true)
            } finally {
                Module.prototype.require = originalRequire
                t.server.logerror = originalLogError
            }
        })
    })

    // ── SMTP sessions ─────────────────────────────────────────────────────────
    describe('SMTP sessions', () => {
        beforeEach(async () => setupServer('127.0.0.1:2503'))
        afterEach(async () => tearDownServer())

        it('accepts plain SMTP message', async () => {
            await sendMessage({ port: 2503 })
        })

        it('accepts CRAM-MD5 authenticated SMTP', async () => {
            await sendMessage({ port: 2503, user: 'matt', pass: 'goodPass' })
        })

        it('rejects invalid CRAM-MD5 credentials', async () => {
            // auth_base caps its failed-auth backoff below the plugin timeout: 1s → no delay
            t.server.plugins.registered_plugins['auth/flat_file'].timeout = 1
            await assert.rejects(() => sendMessage({ port: 2503, user: 'matt', pass: 'badPass' }), /535 5\.7\.8/)
        })

        it('refuses AUTH without TLS, even from localhost', async () => {
            await assert.rejects(
                () => sendMessage({ port: 2503, user: 'matt', pass: 'goodPass', starttls: false }),
                /530 5\.7\.0/,
            )
        })

        it('refuses STARTTLS inside TLS and keeps the session (RFC 3207 §4.2)', { timeout: 5000 }, async () => {
            const replies = (stream) => {
                const pending = []
                let buf = ''
                stream.on('data', (d) => {
                    buf += d
                    const end = buf.search(/^\d{3} .*\r\n/m)
                    if (end === -1) return
                    const nl = buf.indexOf('\r\n', end) + 2
                    pending.shift()?.(buf.slice(0, nl))
                    buf = buf.slice(nl)
                })
                return (cmd) =>
                    new Promise((resolve) => {
                        pending.push(resolve)
                        if (cmd) stream.write(`${cmd}\r\n`)
                    })
            }

            const sock = net.connect({ host: '127.0.0.1', port: 2503 })
            try {
                const plain = replies(sock)
                await plain()
                await plain('EHLO client.test')
                assert.match(await plain('STARTTLS'), /^220 /)
                sock.removeAllListeners('data')

                const secure = tls.connect({ socket: sock, ca: TEST_CERT, servername: 'localhost' })
                await once(secure, 'secureConnect')
                const send = replies(secure)
                assert.doesNotMatch(await send('EHLO client.test'), /STARTTLS/)
                assert.equal(await send('STARTTLS'), '503 5.5.1 TLS already active\r\n')
                assert.match(await send('NOOP'), /^250 /)
                secure.destroy()
            } finally {
                sock.destroy()
            }
        })

        it('accepts message with custom headers', async () => {
            await sendMessage({
                port: 2503,
                from: '<sender@haraka.local>',
                to: '<discard@haraka.local>',
                body: 'X-Custom: test-value\r\n\r\nBody text',
            })
        })
    })

    // ── requireAuthorized: SMTPS (implicit TLS) ───────────────────────────────
    describe('requireAuthorized_SMTPS', () => {
        beforeEach(async () => setupServer('127.0.0.1:2465'))
        afterEach(async () => tearDownServer())

        it('rejects non-validated SMTPS connection', async () => {
            // Port 2465 is configured as SMTPS with requireAuthorized.
            // In TLSv1.3 the handshake completes (secureConnect fires), then the server
            // sends a post-handshake "certificate required" alert as a socket error.
            const socket = tls.connect({ host: '127.0.0.1', port: 2465, ca: TEST_CERT })
            // secureConnect may fire before the post-handshake alert; keep waiting.
            const [err] = await withTimeout(once(socket, 'error'), 3000, 'timeout').finally(() => socket.destroy())
            assert.ok(
                /socket hang up|disconnected before secure TLS|alert certificate required/.test(err.message),
                `unexpected error: ${err.message}`,
            )
        })
    })

    // ── requireAuthorized: STARTTLS ───────────────────────────────────────────
    describe('requireAuthorized_STARTTLS', () => {
        beforeEach(async () => setupServer('127.0.0.1:2587'))
        afterEach(async () => tearDownServer())

        it('rejects non-validated STARTTLS connection', async () => {
            // Port 2587 is plain SMTP; requireAuthorized enforces mutual TLS on STARTTLS upgrade.
            // In TLSv1.3 secureConnect fires first, then the server sends a post-handshake
            // "certificate required" alert. Use raw sockets to observe the TLS error.
            // (smtp_client's upgrade path silently swallows the post-upgrade error.)
            let sock
            const tlsError = new Promise((resolve) => {
                sock = net.connect({ host: '127.0.0.1', port: 2587 })
                let state = 'greeting'
                let buf = ''
                sock.on('data', (d) => {
                    buf += d.toString()
                    for (const line of buf.split('\r\n').slice(0, -1)) {
                        buf = buf.slice(line.length + 2)
                        if (line[3] === '-') continue // multi-line continuation
                        if (state === 'greeting') {
                            sock.write('EHLO test\r\n')
                            state = 'ehlo'
                        } else if (state === 'ehlo') {
                            sock.write('STARTTLS\r\n')
                            state = 'starttls'
                        } else if (state === 'starttls') {
                            state = 'tls'
                            const cleartext = tls.connect({ socket: sock, ca: TEST_CERT, servername: 'localhost' })
                            cleartext.on('secureConnect', () => {})
                            cleartext.on('error', resolve)
                            cleartext.on('close', () => resolve(new Error('closed without error')))
                        }
                    }
                })
                sock.on('error', resolve)
            })
            const err = await withTimeout(tlsError, 3000, 'timeout').finally(() => sock.destroy())
            assert.ok(
                /alert certificate required|socket hang up|disconnected/.test(err.message),
                `unexpected error: ${err.message}`,
            )
        })
    })
})

// fake cluster worker: disconnect() fires the given events in order, all in one setImmediate
const mkWorker = (events = ['disconnect', 'exit']) => ({
    process: { pid: 1 },
    _cbs: {},
    disconnected: 0,
    killed: 0,
    send() {},
    isConnected: () => true,
    isDead: () => false,
    kill() {
        this.killed++
    },
    once(ev, cb) {
        ;(this._cbs[ev] ||= []).push(cb)
    },
    on(ev, cb) {
        ;(this._cbs[ev] ||= []).push(cb)
    },
    off(ev, cb) {
        this._cbs[ev] = (this._cbs[ev] || []).filter((f) => f !== cb)
    },
    _fire(ev, ...args) {
        for (const cb of this._cbs[ev] || []) cb(...args)
    },
    disconnect() {
        this.disconnected++
        setImmediate(() => {
            for (const ev of events) this._fire(ev)
        })
    },
})

describe('_graceful (cluster restart)', () => {
    let saved

    beforeEach(() => {
        Server.cfg = Server.cfg || { main: {} }
        Server.cfg.main = Server.cfg.main || {}
        Server.cfg.main.force_shutdown_timeout = 1

        saved = {
            cluster: Server.cluster,
            workers: cluster.workers,
            fork: cluster.fork,
            rmAll: cluster.removeAllListeners,
        }
        cluster.removeAllListeners = () => {}
        cluster.fork = () => {
            const nw = mkWorker()
            setImmediate(() => nw._fire('message', { event: 'worker.ready' }))
            return nw
        }
        Server.cluster = cluster
        // _graceful's timers are fake: none outlives its test
        mock.timers.enable({ apis: ['setTimeout'] })
    })

    afterEach(async () => {
        // a restart doesn't wait for the workers it stops: their events clear their timers on this test's clock
        await new Promise((resolve) => setImmediate(resolve))
        mock.timers.reset()
        Server.cluster = saved.cluster
        cluster.workers = saved.workers
        cluster.fork = saved.fork
        cluster.removeAllListeners = saved.rmAll
    })

    it('actually disconnects workers (queued thunks are invoked)', async () => {
        const worker = mkWorker()
        cluster.workers = { 1: worker }
        await Server._graceful()
        assert.equal(worker.disconnected, 1, 'worker.disconnect() was invoked')
    })

    it('does not kill a worker seen exiting before disconnecting', async () => {
        const worker = mkWorker(['exit', 'disconnect'])
        cluster.workers = { 1: worker }
        await Server._graceful()
        // the restart doesn't wait for the worker it stops to exit
        await new Promise((resolve) => setImmediate(resolve))
        mock.timers.tick(60 * 1000)
        assert.equal(worker.killed, 0, 'worker.kill() was not invoked')
    })

    // a dead worker stays in cluster.workers until the master has handled both its exit and the end of its channel
    for (const [state, worker] of [
        ['whose channel closed before its exit', { isConnected: () => false }],
        ['that exited before its channel closed', { isConnected: () => true, isDead: () => true }],
    ]) {
        it(`skips a worker ${state}`, async () => {
            const saved = { cluster: Server.cluster, workers: cluster.workers, fork: cluster.fork }
            let forked = 0
            cluster.workers = { 1: worker }
            cluster.fork = () => forked++
            Server.cluster = cluster

            try {
                await Server._graceful()
                assert.equal(forked, 0)
            } finally {
                Server.cluster = saved.cluster
                cluster.workers = saved.workers
                cluster.fork = saved.fork
            }
        })
    }

    describe('queue hand-off', () => {
        let saved

        const mkWorker = (pid) => ({
            process: { pid },
            _cbs: {},
            sent: [],
            connected: true,
            send(msg) {
                this.sent.push(msg)
            },
            isConnected() {
                return this.connected
            },
            isDead: () => false,
            disconnect() {},
            once(ev, cb) {
                ;(this._cbs[ev] ||= []).push(cb)
            },
            on(ev, cb) {
                ;(this._cbs[ev] ||= []).push(cb)
            },
            off(ev, cb) {
                this._cbs[ev] = (this._cbs[ev] || []).filter((f) => f !== cb)
            },
            _fire(ev, ...args) {
                for (const cb of this._cbs[ev] || []) cb(...args)
            },
        })

        beforeEach(() => {
            saved = {
                cluster: Server.cluster,
                workers: cluster.workers,
                fork: cluster.fork,
                rmAll: cluster.removeAllListeners,
            }
            cluster.removeAllListeners = () => {}
            Server.cluster = cluster
        })

        afterEach(() => {
            Server.cluster = saved.cluster
            cluster.workers = saved.workers
            cluster.fork = saved.fork
            cluster.removeAllListeners = saved.rmAll
        })

        // returns the disconnected worker, not exited yet, and its replacement
        async function restart() {
            const old = mkWorker(4242)
            let replacement
            cluster.workers = { 1: old }
            cluster.fork = () => {
                replacement = mkWorker(4343)
                setImmediate(() => replacement._fire('message', { event: 'worker.ready' }))
                return replacement
            }
            await Server._graceful()
            old._fire('disconnect')
            return { old, replacement }
        }

        it("hands the old worker's queue to its replacement once it has exited", async () => {
            const { old, replacement } = await restart()
            assert.deepEqual(replacement.sent, [])

            old._fire('exit')
            assert.deepEqual(replacement.sent, [{ event: 'outbound.load_pid_queue', data: 4242 }])
        })

        it('hands it to another worker when the replacement is disconnected', async () => {
            const { old, replacement } = await restart()
            replacement.connected = false
            const other = mkWorker(4444)
            cluster.workers = { 3: other }

            old._fire('exit')
            assert.deepEqual(replacement.sent, [])
            assert.deepEqual(other.sent, [{ event: 'outbound.load_pid_queue', data: 4242 }])
        })

        it('hands the queue of a worker that died while being replaced to its replacement', async () => {
            const old = mkWorker(4242)
            const replacement = mkWorker(4343)
            cluster.workers = { 1: old }
            cluster.fork = () => {
                setImmediate(() => {
                    old.connected = false
                    old.isDead = () => true
                    replacement._fire('message', { event: 'worker.ready' })
                })
                return replacement
            }
            await Server._graceful()
            assert.deepEqual(replacement.sent, [{ event: 'outbound.load_pid_queue', data: 4242 }])
        })
    })

    describe('replacement readiness', () => {
        let saved

        const mkWorker = (pid) => ({
            process: { pid },
            _cbs: {},
            sent: [],
            disconnected: 0,
            killed: 0,
            send(msg) {
                this.sent.push(msg)
            },
            isConnected: () => true,
            isDead: () => false,
            kill() {
                this.killed++
                setImmediate(() => this._fire('exit'))
            },
            disconnect() {
                this.disconnected++
            },
            once(ev, cb) {
                ;(this._cbs[ev] ||= []).push(cb)
            },
            on(ev, cb) {
                ;(this._cbs[ev] ||= []).push(cb)
            },
            off(ev, cb) {
                this._cbs[ev] = (this._cbs[ev] || []).filter((f) => f !== cb)
            },
            _fire(ev, ...args) {
                for (const cb of this._cbs[ev] || []) cb(...args)
            },
        })

        beforeEach(() => {
            saved = { cluster: Server.cluster, workers: cluster.workers, fork: cluster.fork }
            Server.cluster = cluster
        })

        afterEach(() => {
            Server.cluster = saved.cluster
            cluster.workers = saved.workers
            cluster.fork = saved.fork
        })

        // forks replacements that do what `start` says, then restarts worker 1
        function restart(start) {
            const old = mkWorker(4242)
            let replacement
            cluster.workers = { 1: old }
            cluster.fork = () => {
                replacement = mkWorker(4343)
                setImmediate(() => start(replacement))
                return replacement
            }
            return { old, replacement: () => replacement, restarted: Server._graceful() }
        }

        it('counts a listening replacement of an earlier version as started', { timeout: 2000 }, async () => {
            const { old, restarted } = restart((r) => r._fire('listening'))
            await new Promise((resolve) => setImmediate(resolve))
            mock.timers.tick(60 * 1000)
            await restarted
            assert.equal(old.disconnected, 1)
        })

        it('waits for a listening replacement that announced it reports ready', { timeout: 2000 }, async () => {
            const { old, replacement, restarted } = restart((r) => {
                r._fire('message', { event: 'worker.starting' })
                r._fire('listening')
            })
            await new Promise((resolve) => setImmediate(resolve))
            mock.timers.tick(60 * 1000)
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(old.disconnected, 0)

            replacement()._fire('message', { event: 'worker.ready' })
            await restarted
            assert.equal(old.disconnected, 1)
        })

        it('gives up on a replacement that neither listens nor reports ready', { timeout: 2000 }, async () => {
            const { old, replacement, restarted } = restart(() => {})
            await new Promise((resolve) => setImmediate(resolve))
            mock.timers.tick(60 * 1000)
            await restarted
            assert.equal(replacement().killed, 1)
            assert.equal(old.disconnected, 0)
        })

        it('ignores a ready report from a replacement it killed', { timeout: 2000 }, async () => {
            const { old, replacement, restarted } = restart((r) => {
                const kill = r.kill
                // its ready report was already queued
                r.kill = function () {
                    this._fire('message', { event: 'worker.ready' })
                    kill.call(this)
                }
            })
            await new Promise((resolve) => setImmediate(resolve))
            mock.timers.tick(60 * 1000)
            await restarted
            assert.equal(replacement().killed, 1)
            assert.equal(old.disconnected, 0)
        })

        it("hands a failed replacement's queue to another worker", { timeout: 2000 }, async () => {
            const { old, restarted } = restart((r) => {
                r._fire('listening')
                r._fire('exit')
            })
            await restarted
            assert.deepEqual(old.sent, [{ event: 'outbound.load_pid_queue', data: 4343 }])
        })

        it('has no queue to hand over for a replacement that never listened', { timeout: 2000 }, async () => {
            const { old, restarted } = restart((r) => r._fire('exit'))
            await restarted
            assert.deepEqual(old.sent, [])
        })
    })
})

// keep last: a shutdown leaves the restart in progress, later _graceful calls would be ignored
describe('_graceful (cluster shutdown)', () => {
    it('completes a shutdown when a worker is seen exiting before disconnecting', { timeout: 2000 }, async () => {
        const saved = { cluster: Server.cluster, workers: cluster.workers, rmAll: cluster.removeAllListeners }
        const worker = mkWorker(['exit', 'disconnect'])
        cluster.workers = { 1: worker }
        cluster.removeAllListeners = () => {}
        Server.cluster = cluster

        try {
            await Server._graceful(() => {})
            assert.equal(worker.killed, 0, 'worker.kill() was not invoked')
        } finally {
            Server.cluster = saved.cluster
            cluster.workers = saved.workers
            cluster.removeAllListeners = saved.rmAll
        }
    })
})
