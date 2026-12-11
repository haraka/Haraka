'use strict'

const { describe, it, beforeEach, afterEach, mock } = require('node:test')
const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')
const fs = require('node:fs')
const net = require('node:net')
const { EventEmitter, once } = require('node:events')
const path = require('node:path')
const tls = require('node:tls')
const constants = require('@haraka/constants')
const net_utils = require('@haraka/net-utils')

const { endpoint } = require('@haraka/net-utils')
const message = require('haraka-email-message')
const { get_client } = require('../smtp_client')
const tls_socket = require('../tls_socket')

function fixtureConfig(name) {
    const testRoot = path.resolve('test')
    return require('haraka-config').module_config(testRoot, path.resolve('test/fixtures', name))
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

    this.server = require('../server')
    this.config = require('haraka-config').module_config(test_cfg_path)
    this.server.logger.loglevel = 6
    this.server.config = this.config.module_config(test_cfg_path)
    this.server.plugins.config = this.config.module_config(test_cfg_path)

    this.server.load_smtp_ini()
    this.server.cfg.main.listen = ip_port
    this.server.cfg.main.smtps_port = 2465

    await new Promise((resolve) => this.server.load_default_tls_config(resolve))
    await this.server.createServer({})
}

const tearDownServer = () =>
    new Promise((resolve) => {
        delete process.env.YES_REALLY_DO_DISCARD
        delete process.env.HARAKA_TEST_DIR
        this.server.stopListeners()
        this.server.plugins.registered_hooks = {}
        setTimeout(resolve, 200)
    })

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
                            client.load_tls_options({ servername: undefined, rejectUnauthorized: false })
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

describe('server', () => {
    // ── get_listen_addrs ──────────────────────────────────────────────────────
    describe('get_listen_addrs', () => {
        beforeEach(() => {
            this.config = require('haraka-config')
            this.server = require('../server')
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
                assert.deepEqual(this.server.get_listen_addrs(...args), expected)
            })
        }
    })

    // ── load_smtp_ini ─────────────────────────────────────────────────────────
    describe('load_smtp_ini', () => {
        beforeEach(() => {
            this.config = require('haraka-config')
            this.server = require('../server')
        })

        it('saves settings to Server.cfg', () => {
            this.server.load_smtp_ini()
            const c = this.server.cfg.main
            assert.notEqual(c.daemonize, undefined)
            assert.notEqual(c.daemon_log_file, undefined)
            assert.notEqual(c.daemon_pid_file, undefined)
        })
    })

    // ── get_smtp_server ───────────────────────────────────────────────────────
    describe('get_smtp_server', () => {
        beforeEach(async () => {
            this.config = require('haraka-config').module_config(path.resolve('test'))
            this.server = require('../server')
            this.server.config = this.config
            this.server.plugins.config = this.config
            await new Promise((resolve) => {
                this.server.load_default_tls_config(() => setTimeout(resolve, 200))
            })
        })

        it('gets a net server object', async () => {
            const server = await this.server.get_smtp_server(endpoint('0.0.0.0:2501'), 10)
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
            this.server.cfg.main.smtps_port = 2502
            const server = await this.server.get_smtp_server(endpoint('0.0.0.0:2502'), 10)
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
            this.server.cfg.main.smtps_port = 0
            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
            // a peer that leaves mid-handshake has no remoteAddress, so setupClient destroys it
            const tlsServer = server.tlsServer || server
            tlsServer.prependListener('secureConnection', (socket) => socket.destroy())
            let client

            try {
                await listen(server)
                client = tls.connect({ port: server.address().port, host: '127.0.0.1', rejectUnauthorized: false })
                client.on('error', () => {})
                const outcome = await Promise.race([
                    once(client, 'close').then(() => 'closed'),
                    new Promise((resolve) => setTimeout(resolve, 1000, 'left open')),
                ])
                assert.equal(outcome, 'closed')
            } finally {
                if (client) client.destroy()
                await close(server)
            }
        })

        it('accepts PROXY v1 before the SMTPS TLS handshake', async () => {
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_allowed')
            this.server.cfg.main.smtps_port = 0

            // PROXY-before-TLS takes slightly longer than the default 10 ms timeout on Windows,
            // use 50 ms timeout to avoid flaky tests (default is 300000 ms).
            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 50)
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
                    rejectUnauthorized: false,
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_allowed')
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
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
                    rejectUnauthorized: false,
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
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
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
                    rejectUnauthorized: false,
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
                    rejectUnauthorized: false,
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_disabled')
            this.server.cfg.main.smtps_port = 0

            let server
            let client

            try {
                server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
                assert.equal(server.tlsServer, undefined)

                await listen(server)

                client = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    rejectUnauthorized: false,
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_untrusted')
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
            let client

            try {
                await listen(server)

                client = tls.connect({
                    port: server.address().port,
                    host: '127.0.0.1',
                    rejectUnauthorized: false,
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_allowed')
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_allowed')
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_allowed')
            const originalSetTimeout = global.setTimeout
            global.setTimeout = (fn, ms, ...args) => originalSetTimeout(fn, ms === 30 * 1000 ? 20 : ms, ...args)
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 10)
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_allowed')
            this.server.cfg.main.smtps_port = 0

            const server = await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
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
                    rejectUnauthorized: false,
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
            const restoreHaproxyConfig = useHaproxyFixture(this.server, 'haproxy_disabled')
            const { main } = tls_socket.cfg
            const origRequireAuthorized = main.requireAuthorized
            const origRejectUnauthorized = tls_socket.certsByHost['*'].rejectUnauthorized
            const starttls = tls_socket.createServer((socket) => {
                socket.on('error', () => {})
                socket.upgrade(() => socket.write('220 secured\r\n'))
            })

            try {
                this.server.cfg.main.smtps_port = 0
                main.requireAuthorized = [0] // the port of the ephemeral SMTPS endpoint
                await this.server.get_smtp_server(endpoint('127.0.0.1:0'), 1000)
                main.requireAuthorized = origRequireAuthorized

                await listen(starttls)
                const client = tls.connect({
                    port: starttls.address().port,
                    host: '127.0.0.1',
                    rejectUnauthorized: false,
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
            this.server = require('../server')
            originals = {
                default_listen_addr: this.server.default_listen_addr,
                logerror: this.server.logerror,
                logwarn: this.server.logwarn,
                get_listen_addrs: this.server.get_listen_addrs,
                get_smtp_server: this.server.get_smtp_server,
                dump_and_exit: this.server.logger.dump_and_exit,
            }
            this.server.logerror = () => {}
            this.server.logwarn = () => {}
        })

        afterEach(() => {
            this.server.default_listen_addr = originals.default_listen_addr
            this.server.logerror = originals.logerror
            this.server.logwarn = originals.logwarn
            this.server.get_listen_addrs = originals.get_listen_addrs
            this.server.get_smtp_server = originals.get_smtp_server
            this.server.logger.dump_and_exit = originals.dump_and_exit
        })

        it('falls back to IPv4 when the default [::0] is unsupported', async () => {
            this.server.default_listen_addr = '[::0]:2525'
            const server = fakeServer({ '::0': 'EAFNOSUPPORT' })
            await this.server.bind_smtp_listener(endpoint('[::0]:2525'), server)
            assert.deepEqual(server.bound, ['0.0.0.0:2525'])
        })

        it('does not fall back for an explicitly configured IPv6 listener', async () => {
            this.server.default_listen_addr = undefined
            const server = fakeServer({ '::0': 'EAFNOSUPPORT' })
            await assert.rejects(this.server.bind_smtp_listener(endpoint('[::0]:2525'), server), {
                code: 'EAFNOSUPPORT',
            })
            assert.deepEqual(server.bound, [])
        })

        it('does not fall back for an explicit [::0] listener alongside the default', async () => {
            this.server.get_listen_addrs({ port: 2525, listen: '[::0]:25' })
            const server = fakeServer({ '::0': 'EAFNOSUPPORT' })
            await assert.rejects(this.server.bind_smtp_listener(endpoint('[::0]:25'), server), {
                code: 'EAFNOSUPPORT',
            })
            assert.deepEqual(server.bound, [])
        })

        it('does not fall back on other bind errors', async () => {
            this.server.default_listen_addr = '[::0]:2525'
            const server = fakeServer({ '::0': 'EADDRINUSE' })
            await assert.rejects(this.server.bind_smtp_listener(endpoint('[::0]:2525'), server), { code: 'EADDRINUSE' })
        })

        it('setup_smtp_listeners exits rather than rejecting when a bind fails', async () => {
            let exitCode
            this.server.get_listen_addrs = () => ['127.0.0.1:2525']
            this.server.get_smtp_server = async () => fakeServer({ '127.0.0.1': 'EADDRINUSE' })
            this.server.logger.dump_and_exit = (code) => {
                exitCode = code
            }
            await this.server.setup_smtp_listeners({ run_hooks: () => assert.fail('hooks ran') }, 'master', 1000)
            assert.equal(exitCode, -1)
        })
    })

    // ── get_http_docroot ──────────────────────────────────────────────────────
    describe('get_http_docroot', () => {
        beforeEach(() => {
            this.config = require('haraka-config')
            this.server = require('../server')
        })

        it('gets a fs path', () => {
            assert.ok(this.server.get_http_docroot())
        })
    })

    describe('lifecycle helpers', () => {
        beforeEach(() => {
            this.server = require('../server')
            this.server.cfg = this.server.cfg || { main: {} }
            this.server.cfg.main = this.server.cfg.main || {}
        })

        it('init_child_respond OK path starts HTTP listeners', () => {
            let called = 0
            const original = this.server.setup_http_listeners
            this.server.setup_http_listeners = () => {
                called++
            }
            try {
                this.server.init_child_respond(constants.ok)
                assert.equal(called, 1)
            } finally {
                this.server.setup_http_listeners = original
            }
        })

        it('init_child_respond error path kills master and exits', () => {
            process.env.CLUSTER_MASTER_PID = '12345'
            const originalKill = process.kill
            const originalDump = this.server.logger.dump_and_exit
            let killed = null
            let exitCode = null
            process.kill = (pid) => {
                killed = pid
            }
            this.server.logger.dump_and_exit = (code) => {
                exitCode = code
            }
            try {
                this.server.init_child_respond(constants.deny, 'nope')
                assert.equal(killed, '12345')
                assert.equal(exitCode, 1)
            } finally {
                process.kill = originalKill
                this.server.logger.dump_and_exit = originalDump
                delete process.env.CLUSTER_MASTER_PID
            }
        })

        describe('listening', () => {
            const ids = { staff: 20, nobody: 65534 }
            const original = {}
            let creds

            beforeEach(() => {
                this.server.cfg.main.group = 'staff'
                this.server.cfg.main.user = 'nobody'
                this.server.ready = 0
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
                this.server.listeners = []
                delete this.server.cfg.main.group
                delete this.server.cfg.main.user
            })

            it('drops root to the configured uid/gid, without its groups, and marks ready', () => {
                creds = { uid: 0, gid: 0, groups: [0] }
                this.server.listening()
                assert.deepEqual(creds, { uid: 65534, gid: 20, groups: [] })
                assert.equal(this.server.ready, 1)
            })

            it('gives unix sockets to the configured group', () => {
                const chown = mock.method(fs, 'chownSync', () => {})
                this.server.listeners = [{ address: () => '/run/haraka.sock' }, { address: () => ({ port: 25 }) }]
                creds = { uid: 0, gid: 0, groups: [0] }
                this.server.listening()
                assert.deepEqual(
                    chown.mock.calls.map((c) => c.arguments),
                    [['/run/haraka.sock', -1, 20]],
                )
            })

            it('marks ready when already running as the configured uid/gid', () => {
                creds = { uid: 65534, gid: 20, groups: [20] }
                this.server.listening()
                assert.deepEqual(creds, { uid: 65534, gid: 20, groups: [20] })
                assert.equal(this.server.ready, 1)
            })
        })

        it('sendToMaster calls receiveAsMaster when not clustered', () => {
            const originalCluster = this.server.cluster
            const originalReceive = this.server.receiveAsMaster
            const seen = []
            this.server.cluster = null
            this.server.receiveAsMaster = (cmd, params) => {
                seen.push([cmd, params])
            }
            try {
                this.server.sendToMaster('flushQueue', ['example.com'])
                assert.deepEqual(seen[0], ['flushQueue', ['example.com']])
            } finally {
                this.server.cluster = originalCluster
                this.server.receiveAsMaster = originalReceive
            }
        })

        it('receiveAsMaster runs an allowlisted command', () => {
            const originalFlush = this.server.flushQueue
            const seen = []
            this.server.flushQueue = (domain) => seen.push(domain)
            try {
                this.server.receiveAsMaster('flushQueue', ['example.com'])
                assert.deepEqual(seen, ['example.com'])
            } finally {
                this.server.flushQueue = originalFlush
            }
        })

        it('receiveAsMaster refuses everything else on Server without throwing', () => {
            const errors = []
            const originalLogError = this.server.logerror
            const originalDaemonize = this.server.daemonize
            let daemonized = false
            this.server.logerror = (msg) => errors.push(msg)
            this.server.daemonize = () => (daemonized = true)
            try {
                for (const cmd of ['notACommand', 'daemonize', 'cfg', 'listeners', '__proto__', 'constructor']) {
                    assert.doesNotThrow(() => this.server.receiveAsMaster(cmd, []), cmd)
                }
                assert.equal(daemonized, false)
                assert.equal(errors.length, 6)
            } finally {
                this.server.logerror = originalLogError
                this.server.daemonize = originalDaemonize
            }
        })
    })

    describe('HTTP helpers', () => {
        beforeEach(() => {
            this.server = require('../server')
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

            this.server.handle404(makeReq('html'), makeRes())
            this.server.handle404(makeReq('json'), makeRes())
            this.server.handle404(makeReq('none'), makeRes())

            assert.equal(responses[0].code, 404)
            assert.equal(responses[1].type, 'html')
            assert.equal(responses[3].type, 'body')
            assert.deepEqual(responses[3].body, { err: 'Not found' })
            assert.equal(responses[5].body, 'Not found!')
        })

        it('init_http_respond logs and returns when ws is unavailable', () => {
            const Module = require('node:module')
            const originalRequire = Module.prototype.require
            const originalLogError = this.server.logerror
            const errors = []
            this.server.logerror = (msg) => {
                errors.push(msg)
            }
            this.server.http = { server: {} }
            Module.prototype.require = function (id) {
                if (id === 'ws') throw new Error('ws missing')
                return originalRequire.apply(this, arguments)
            }
            try {
                this.server.init_http_respond()
                assert.equal(errors.length > 0, true)
            } finally {
                Module.prototype.require = originalRequire
                this.server.logerror = originalLogError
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
            await assert.rejects(() => sendMessage({ port: 2503, user: 'matt', pass: 'badPass' }), /535 5\.7\.8/)
        })

        it('refuses AUTH without TLS, even from localhost', async () => {
            await assert.rejects(
                () => sendMessage({ port: 2503, user: 'matt', pass: 'goodPass', starttls: false }),
                /530 5\.7\.0/,
            )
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
            const err = await new Promise((resolve) => {
                const socket = tls.connect({
                    host: '127.0.0.1',
                    port: 2465,
                    rejectUnauthorized: false,
                })
                socket.on('error', resolve)
                // secureConnect may fire before the post-handshake alert; keep waiting.
                socket.on('secureConnect', () => {})
                setTimeout(() => {
                    socket.destroy()
                    resolve(new Error('timeout'))
                }, 3000)
            })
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
            const err = await new Promise((resolve) => {
                const sock = net.connect({ host: '127.0.0.1', port: 2587 })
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
                            const cleartext = tls.connect({ socket: sock, rejectUnauthorized: false })
                            cleartext.on('secureConnect', () => {})
                            cleartext.on('error', resolve)
                            cleartext.on('close', () => resolve(new Error('closed without error')))
                        }
                    }
                })
                sock.on('error', resolve)
                setTimeout(() => resolve(new Error('timeout')), 3000)
            })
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
    const cluster = require('node:cluster')
    const Server = require('../server')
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
            const cluster = require('node:cluster')
            const Server = require('../server')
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
        const cluster = require('node:cluster')
        const Server = require('../server')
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
        const cluster = require('node:cluster')
        const Server = require('../server')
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
        const cluster = require('node:cluster')
        const Server = require('../server')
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
