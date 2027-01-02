import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import net from 'node:net'
import tls from 'node:tls'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

import tls_socket from '../tls_socket.js'
import log from '../logger.js'
import config from '@haraka/config'
import * as net_utils from '@haraka/net-utils'
import * as ocsp from '@haraka/ocsp'

const TEST_CERT = fs.readFileSync(path.join(import.meta.dirname, 'config/tls_cert.pem'))
const TEST_KEY = fs.readFileSync(path.join(import.meta.dirname, 'config/tls_key.pem'))
const CHAIN_ROOT = fs.readFileSync(path.join(import.meta.dirname, 'fixtures/tls-chain-root.pem'))

const listen = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    return server.address().port
}

test('tls_socket', async (t) => {
    await t.test('parse_x509', async (t) => {
        await t.test('handles empty string', async () => {
            const res = await tls_socket.parse_x509('')
            assert.deepEqual(res, {})
        })

        await t.test('handles null/undefined', async () => {
            const res = await tls_socket.parse_x509(null)
            assert.deepEqual(res, {})
        })
    })

    await t.test('get_rejectUnauthorized', async (t) => {
        await t.test('returns true if rejectUnauthorized is true', () => {
            assert.strictEqual(tls_socket.get_rejectUnauthorized(true, 25, [25]), true)
        })

        await t.test('returns true if port is in port_list', () => {
            assert.strictEqual(tls_socket.get_rejectUnauthorized(false, 465, [465]), true)
        })

        await t.test('returns false if port is not in port_list', () => {
            assert.strictEqual(tls_socket.get_rejectUnauthorized(false, 25, [465]), false)
        })
    })

    await t.test('SNICallback', async (t) => {
        await t.test('calls sniDone with default context if servername unknown', (t, done) => {
            // This test requires some setup of ctxByHost which is private to the module
            // but we can test if it's a function
            assert.strictEqual(typeof tls_socket.SNICallback, 'function')
            done()
        })

        for (const servername of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
            await t.test(`does not resolve ${servername} to an inherited member`, (t, done) => {
                tls_socket.SNICallback(servername, (err, ctx) => {
                    assert.ifError(err)
                    assert.ok(ctx === undefined || ctx instanceof tls.SecureContext || ctx.context, String(ctx))
                    done()
                })
            })
        }
    })

    await t.test('pluggableStream reports a full write buffer', async () => {
        const server = net.createServer((peer) => peer.pause())
        const accepted = once(server, 'connection')
        const socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(server) })
        let peer
        let socketError
        socket.on('error', (err) => (socketError = err))
        try {
            await once(socket, 'connect')
            ;[peer] = await accepted
            // Kernel send buffers vary by OS (Windows can absorb a single large
            // write), so keep writing until bytes stay queued past a loop turn.
            const chunk = Buffer.alloc(1024 * 1024)
            for (let i = 0; i < 256 && !socket.writableNeedDrain; i++) {
                socket.write(chunk)
                await new Promise(setImmediate)
                assert.ifError(socketError)
            }
            assert.equal(socket.writableNeedDrain, true)
        } finally {
            socket.destroy()
            // paused, it never reads the FIN, and an open connection holds server.close()
            peer?.destroy()
            await new Promise((resolve) => server.close(resolve))
        }
    })

    await t.test('connect', async () => {
        // Exercise the `new tls.connect` bug
        // We can't easily catch the 'new' keyword usage without proxying tls.connect
        assert.strictEqual(typeof tls_socket.connect, 'function')
    })

    await t.test('connect upgrade error propagation', async (t) => {
        // Verify that TLS errors during socket.upgrade() are propagated to the outer
        // pluggableStream socket, not silently swallowed.
        // A TLS server that requires a client cert; connecting without one triggers
        // a post-handshake "certificate required" alert (TLSv1.3).
        await t.test('emits error on outer socket when client cert is missing', async () => {
            const server = tls.createServer(
                { cert: TEST_CERT, key: TEST_KEY, requestCert: true, rejectUnauthorized: true },
                () => {},
            )
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
            const { port } = server.address()

            try {
                const err = await new Promise((resolve, reject) => {
                    const socket = tls_socket.connect({ host: '127.0.0.1', port })
                    socket.upgrade({ ca: TEST_CERT }, () => {})
                    socket.on('error', resolve)
                    socket.on('close', () => reject(new Error('closed without error')))
                    setTimeout(() => reject(new Error('timeout')), 3000)
                })
                assert.ok(
                    /certificate required|socket hang up|disconnected/.test(err.message),
                    `unexpected error: ${err.message}`,
                )
                assert.equal(err.source, 'tls', 'error.source should be "tls"')
            } finally {
                await new Promise((resolve) => server.close(resolve))
            }
        })

        await t.test('closes the socket with a tls_config error when the context cannot be built', async () => {
            const peers = []
            const server = net.createServer((peer) => peers.push(peer))
            const socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(server) })

            try {
                await once(socket, 'connect')
                const errors = []
                socket.on('error', (err) => errors.push(err))
                const closed = new Promise((resolve) => socket.once('close', () => resolve('closed')))

                assert.doesNotThrow(() => socket.upgrade({ key: 'not a key', cert: 'not a cert' }, () => {}))
                assert.equal(await Promise.race([closed, sleep(1000, 'left open')]), 'closed')
                assert.ok(errors[0], 'an error is emitted')
                assert.equal(errors[0].source, 'tls_config', 'a local error is not a handshake failure')
            } finally {
                for (const peer of peers) peer.destroy()
                await new Promise((resolve) => server.close(resolve))
            }
        })

        // GHSA-9v5r-h9fv-hh4j: outbound TLS NO-GO marks a host on source 'tls'
        const firstError = (socket) =>
            Promise.race([once(socket, 'error').then(([err]) => err), sleep(3000).then(() => assert.fail('no error'))])

        await t.test('does not tag a TCP error before STARTTLS', async () => {
            const server = net.createServer((peer) => peer.resetAndDestroy())
            const socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(server) })
            try {
                const err = await firstError(socket)
                assert.equal(err.code, 'ECONNRESET')
                assert.equal(err.source, undefined)
            } finally {
                socket.destroy()
                await new Promise((resolve) => server.close(resolve))
            }
        })

        await t.test('tags a failed handshake', async () => {
            const server = net.createServer((peer) => peer.once('data', () => peer.end('500 not TLS\r\n')))
            const socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(server) })
            try {
                await once(socket, 'connect')
                socket.upgrade({}, () => {})
                assert.equal((await firstError(socket)).source, 'tls')
            } finally {
                socket.destroy()
                await new Promise((resolve) => server.close(resolve))
            }
        })

        const tlsPeer = async (serverOpts, onSecure = () => {}) => {
            const peer = {}
            peer.server = net.createServer((raw) => {
                peer.raw = raw
                const secure = new tls.TLSSocket(raw, { isServer: true, cert: TEST_CERT, key: TEST_KEY, ...serverOpts })
                secure.on('error', () => {})
                secure.once('secure', () => onSecure(secure))
            })
            peer.socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(peer.server) })
            await once(peer.socket, 'connect')
            return peer
        }

        await t.test('does not tag an error after data arrives over TLS', async () => {
            const peer = await tlsPeer({}, (secure) => secure.write('250 ready\r\n'))
            try {
                peer.socket.upgrade({ ca: TEST_CERT, servername: 'localhost' }, () => {})
                await once(peer.socket, 'data')
                peer.raw.resetAndDestroy()
                const err = await firstError(peer.socket)
                assert.equal(err.code, 'ECONNRESET')
                assert.equal(err.source, undefined)
            } finally {
                peer.socket.destroy()
                await new Promise((resolve) => peer.server.close(resolve))
            }
        })

        // Between secureConnect and the first data, a TLS 1.3 server can still reject the
        // handshake, and its RST may arrive in place of the alert. Errors are injected at
        // secureConnect: how a real reset there surfaces varies by OS.
        const afterSecureConnect = [
            ['TLSv1.2', 'ECONNRESET', undefined],
            ['TLSv1.2', 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC', 'tls'],
            ['TLSv1.3', 'ECONNRESET', 'tls'],
            ['TLSv1.3', 'ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED', 'tls'],
        ]
        for (const [version, code, source] of afterSecureConnect) {
            await t.test(
                `${version}: ${source ? 'tags' : 'does not tag'} ${code} after secureConnect, before data`,
                async () => {
                    const peer = await tlsPeer({ minVersion: version, maxVersion: version })
                    try {
                        let negotiated
                        peer.socket.upgrade({ ca: TEST_CERT, servername: 'localhost' }, (...args) => {
                            negotiated = args[3].version
                            peer.socket.cleartext.destroy(Object.assign(new Error(code), { code }))
                        })
                        const err = await firstError(peer.socket)
                        assert.equal(negotiated, version)
                        assert.equal(err.code, code)
                        assert.equal(err.source, source)
                    } finally {
                        peer.socket.destroy()
                        await new Promise((resolve) => peer.server.close(resolve))
                    }
                },
            )
        }

        await t.test('second error handler does not crash when first handler removes all listeners', () => {
            // Regression test for issue #3553
            const originalNetConnect = net.connect
            const originalTlsConnect = tls.connect
            const originalTlsValid = tls_socket.tls_valid

            const fakeCrypto = new EventEmitter()
            fakeCrypto.writable = true
            fakeCrypto.removeAllListeners = EventEmitter.prototype.removeAllListeners
            fakeCrypto.setTimeout = () => {}
            fakeCrypto.setKeepAlive = () => {}

            let capturedCleartext
            net.connect = () => fakeCrypto
            tls.connect = () => {
                capturedCleartext = new EventEmitter()
                capturedCleartext.writable = true
                capturedCleartext.setTimeout = () => {}
                capturedCleartext.setKeepAlive = () => {}
                return capturedCleartext
            }
            tls_socket.tls_valid = false

            try {
                const socket = tls_socket.connect({ host: 'bad-tls.example.com', port: 25 })

                // Simulate what release_client does: strip all listeners on first error
                socket.once('error', () => socket.removeAllListeners())

                socket.upgrade({}, () => {})

                // capturedCleartext now has two 'error' handlers (on from upgrade, once from attach).
                // Emitting error must NOT throw even though the first handler removes all
                // listeners from the outer socket before the second fires.
                const tlsError = new Error('dh key too small')
                assert.doesNotThrow(() => capturedCleartext.emit('error', tlsError))
            } finally {
                net.connect = originalNetConnect
                tls.connect = originalTlsConnect
                tls_socket.tls_valid = originalTlsValid
            }
        })
    })

    await t.test('getSocketOpts', async () => {
        // Exercise the typo path (would requires failing config.getDir)
        assert.strictEqual(typeof tls_socket.getSocketOpts, 'function')
    })

    await t.test('getSocketOpts handles missing tls dir', async () => {
        const originalGetCertsDir = tls_socket.get_certs_dir
        tls_socket.get_certs_dir = async () => {
            const err = new Error('missing')
            err.code = 'ENOENT'
            throw err
        }
        try {
            const opts = await tls_socket.getSocketOpts('*')
            assert.ok(opts)
        } finally {
            tls_socket.get_certs_dir = originalGetCertsDir
        }
    })

    await t.test('connect refuses to upgrade a TLS socket again', { timeout: 5000 }, async () => {
        const server = tls.createServer({ cert: TEST_CERT, key: TEST_KEY }, () => {})
        const socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(server) })
        try {
            const errors = []
            socket.on('error', (err) => errors.push(err))
            const closed = new Promise((resolve) => socket.once('close', () => resolve('closed')))
            let prior
            socket.upgrade({ ca: TEST_CERT, servername: 'localhost' }, () => {
                prior = socket.cleartext
                socket.upgrade({ ca: TEST_CERT, servername: 'localhost' }, () => {})
            })
            assert.equal(await Promise.race([closed, sleep(1000, 'left open')]), 'closed')
            assert.match(errors[0]?.message, /TLS already active/)
            assert.equal(prior.destroyed, true)
        } finally {
            socket.destroy()
            await new Promise((resolve) => server.close(resolve))
        }
    })

    await t.test('clean leaves the detached socket an error listener', async () => {
        const server = net.createServer(() => {})
        const socket = tls_socket.connect({ host: '127.0.0.1', port: await listen(server) })
        const detached = socket.targetsocket
        try {
            await once(socket, 'connect')
            socket.clean()
            assert.doesNotThrow(() => detached.emit('error', new Error('late error')))
        } finally {
            detached.destroy()
            await new Promise((resolve) => server.close(resolve))
        }
    })

    await t.test('connect upgrade applies mutual auth cert, timeout/keepalive and a reused context', async () => {
        const originalNetConnect = net.connect
        const originalTlsConnect = tls.connect
        const originalTlsValid = tls_socket.tls_valid
        const originalCfg = tls_socket.cfg
        const originalCertMap = {
            default: tls_socket.certsByHost['*'],
            host: tls_socket.certsByHost['client-cert.example'],
        }

        const fakeSocket = new EventEmitter()
        fakeSocket.remotePort = 2525
        fakeSocket.remoteAddress = '127.0.0.1'
        fakeSocket.localPort = 25
        fakeSocket.localAddress = '127.0.0.1'
        fakeSocket.writable = true
        fakeSocket.removeAllListeners = EventEmitter.prototype.removeAllListeners
        fakeSocket.setTimeout = () => {}
        fakeSocket.setKeepAlive = () => {}

        let capturedOptions
        let timeoutSeen = null
        let keepaliveSeen = null

        net.connect = () => fakeSocket
        tls.connect = (options) => {
            capturedOptions = options
            const clear = new EventEmitter()
            clear.writable = true
            clear.getCipher = () => ({ name: 'TLS_AES_256_GCM_SHA384' })
            clear.getProtocol = () => 'TLSv1.3'
            clear.getPeerCertificate = () => ({})
            clear.setTimeout = (ms) => {
                timeoutSeen = ms
            }
            clear.setKeepAlive = (value) => {
                keepaliveSeen = value
            }
            process.nextTick(() => clear.emit('secureConnect'))
            return clear
        }

        tls_socket.tls_valid = true
        tls_socket.cfg = {
            mutual_auth_hosts: { 'mx.example.com': 'client-cert.example' },
            mutual_auth_hosts_exclude: {},
            main: { mutual_tls: false },
        }
        const hostKey = Buffer.from(TEST_KEY)
        const hostCert = Buffer.from(TEST_CERT)
        tls_socket.certsByHost['*'] = { key: TEST_KEY, cert: TEST_CERT }
        tls_socket.certsByHost['client-cert.example'] = { key: hostKey, cert: hostCert }

        try {
            const socket = tls_socket.connect({ host: 'mx.example.com', port: 25 })
            socket.setTimeout(3210)
            socket.setKeepAlive(true)

            await new Promise((resolve) => {
                socket.upgrade({}, () => resolve())
            })

            assert.equal(capturedOptions.key, hostKey)
            assert.equal(capturedOptions.cert, hostCert)
            assert.equal(capturedOptions.socket, fakeSocket)
            assert.equal(timeoutSeen, 3210)
            assert.equal(keepaliveSeen, true)

            const { secureContext } = capturedOptions
            assert.ok(secureContext, 'upgrade passes a secureContext')
            const again = tls_socket.connect({ host: 'mx.example.com', port: 25 })
            await new Promise((resolve) => {
                again.upgrade({}, () => resolve())
            })
            assert.equal(capturedOptions.secureContext, secureContext)
        } finally {
            net.connect = originalNetConnect
            tls.connect = originalTlsConnect
            tls_socket.tls_valid = originalTlsValid
            tls_socket.cfg = originalCfg
            tls_socket.certsByHost['*'] = originalCertMap.default
            if (originalCertMap.host === undefined) {
                delete tls_socket.certsByHost['client-cert.example']
            } else {
                tls_socket.certsByHost['client-cert.example'] = originalCertMap.host
            }
        }
    })

    await t.test('connect upgrade picks the client cert by hostname', async (t) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-tls-'))
        fs.mkdirSync(path.join(root, 'config'))
        const ini = `
[mutual_auth_hosts]
mx.example.com=client-cert.example
default.example.com
Listed.Example.com=client-cert.example
192.0.2.3=client-cert.example
[mutual_auth_hosts_exclude]
excluded.example.com
NoCert.Example.com
`
        fs.writeFileSync(path.join(root, 'config', 'tls.ini'), ini)
        const { config: saved_config, cfg: saved_cfg, tls_valid, certsByHost } = tls_socket
        const saved_default = certsByHost['*']
        t.after(() => {
            Object.assign(tls_socket, { config: saved_config, cfg: saved_cfg, tls_valid })
            certsByHost['*'] = saved_default
            delete certsByHost['client-cert.example']
            fs.rmSync(root, { recursive: true })
        })
        tls_socket.config = config.module_config(root)
        const cfg = tls_socket.load_tls_ini({ role: 'client' })
        tls_socket.tls_valid = true
        const default_cert = Buffer.from(TEST_CERT)
        const client_cert = Buffer.from(TEST_CERT)
        certsByHost['*'] = { key: TEST_KEY, cert: default_cert }
        certsByHost['client-cert.example'] = { key: TEST_KEY, cert: client_cert }

        for (const [mutual_tls, host, servername, cert] of [
            // outbound: an IP, with the MX hostname as servername
            [false, '192.0.2.1', 'mx.example.com', client_cert],
            [false, '192.0.2.1', 'default.example.com', default_cert],
            [false, '192.0.2.1', 'mx2.example.com', undefined],
            [true, '192.0.2.1', 'mx2.example.com', default_cert],
            [true, '192.0.2.1', 'excluded.example.com', undefined],
            // hostnames match in any case
            [false, '192.0.2.1', 'MX.Example.com', client_cert],
            [false, '192.0.2.1', 'listed.example.com', client_cert],
            [true, '192.0.2.1', 'Excluded.Example.COM', undefined],
            [true, '192.0.2.1', 'nocert.example.com', undefined],
            [false, 'MX.example.com', undefined, client_cert],
            [false, 'mx.example.com', undefined, client_cert],
            [false, '192.0.2.3', undefined, client_cert],
        ]) {
            const name = `${host}, servername ${servername}, mutual_tls=${mutual_tls}`
            await t.test(name, async (t) => {
                cfg.main.mutual_tls = mutual_tls
                const fake = new EventEmitter()
                Object.assign(fake, { writable: true, setTimeout() {}, setKeepAlive() {} })
                t.mock.method(net, 'connect', () => fake)
                const upgraded = new Promise((resolve) => {
                    t.mock.method(tls, 'connect', (options) => {
                        resolve(options)
                        return Object.assign(new EventEmitter(), { writable: true, setKeepAlive() {} })
                    })
                })
                tls_socket.connect({ host, port: 25 }).upgrade({ servername })
                assert.equal((await upgraded).cert, cert)
            })
        }
    })

    await t.test('connect upgrade does not resolve a mutual auth cert name to an inherited member', async () => {
        const originalNetConnect = net.connect
        const originalTlsConnect = tls.connect
        const originalTlsValid = tls_socket.tls_valid
        const originalCfg = tls_socket.cfg
        const originalDefault = tls_socket.certsByHost['*']

        const fakeSocket = new EventEmitter()
        fakeSocket.writable = true
        fakeSocket.removeAllListeners = EventEmitter.prototype.removeAllListeners
        fakeSocket.setTimeout = () => {}
        fakeSocket.setKeepAlive = () => {}

        let capturedOptions
        net.connect = () => fakeSocket
        tls.connect = (options) => {
            capturedOptions = options
            const clear = new EventEmitter()
            clear.writable = true
            clear.getCipher = () => ({ name: 'TLS_AES_256_GCM_SHA384' })
            clear.getProtocol = () => 'TLSv1.3'
            clear.getPeerCertificate = () => ({})
            clear.setTimeout = () => {}
            clear.setKeepAlive = () => {}
            process.nextTick(() => clear.emit('secureConnect'))
            return clear
        }

        tls_socket.tls_valid = true
        tls_socket.certsByHost['*'] = { key: TEST_KEY, cert: TEST_CERT }

        try {
            for (const certName of ['constructor', 'toString', '__proto__']) {
                tls_socket.cfg = {
                    mutual_auth_hosts: { 'mx.example.com': certName },
                    mutual_auth_hosts_exclude: {},
                    main: { mutual_tls: false },
                }
                const socket = tls_socket.connect({ host: 'mx.example.com', port: 25 })
                await new Promise((resolve) => socket.upgrade({}, resolve))
                assert.equal(capturedOptions.key, TEST_KEY, certName)
                assert.equal(capturedOptions.cert, TEST_CERT, certName)
            }
        } finally {
            net.connect = originalNetConnect
            tls.connect = originalTlsConnect
            tls_socket.tls_valid = originalTlsValid
            tls_socket.cfg = originalCfg
            tls_socket.certsByHost['*'] = originalDefault
        }
    })

    await t.test('connect upgrade destroys the socket when the cipher is gone', async () => {
        const originalNetConnect = net.connect
        const originalTlsConnect = tls.connect
        const originalTlsValid = tls_socket.tls_valid

        const fakeSocket = new EventEmitter()
        fakeSocket.writable = true
        fakeSocket.setTimeout = () => {}
        fakeSocket.setKeepAlive = () => {}

        let destroyed = false
        net.connect = () => fakeSocket
        tls.connect = () => {
            const clear = new EventEmitter()
            clear.writable = true
            clear.getCipher = () => null
            clear.getProtocol = () => null
            clear.getPeerCertificate = () => null
            clear.setTimeout = () => {}
            clear.setKeepAlive = () => {}
            clear.destroy = () => {
                destroyed = true
            }
            process.nextTick(() => clear.emit('secureConnect'))
            return clear
        }
        tls_socket.tls_valid = true

        try {
            const socket = tls_socket.connect({ host: 'mx.example.com', port: 25 })
            let upgraded = false
            socket.upgrade({}, () => {
                upgraded = true
            })
            await sleep(10)
            assert.equal(destroyed, true)
            assert.equal(upgraded, false)
        } finally {
            net.connect = originalNetConnect
            tls.connect = originalTlsConnect
            tls_socket.tls_valid = originalTlsValid
        }
    })

    await t.test('clientSecureContext', async (t) => {
        const base = { key: TEST_KEY, cert: TEST_CERT, minVersion: 'TLSv1.2' }

        await t.test('reuses a context across hosts and socket options', () => {
            const a = tls_socket.clientSecureContext({ ...base, servername: 'a.example' })
            const b = tls_socket.clientSecureContext({ ...base, servername: 'b.example', rejectUnauthorized: true })
            assert.equal(a, b)
        })

        await t.test('builds a new context when any other option differs', () => {
            const a = tls_socket.clientSecureContext(base)
            assert.notEqual(tls_socket.clientSecureContext({ ...base, cert: Buffer.from(TEST_CERT) }), a)
            assert.notEqual(tls_socket.clientSecureContext({ ...base, minVersion: 'TLSv1.3' }), a)
            assert.notEqual(tls_socket.clientSecureContext({ ...base, maxVersion: 'TLSv1.2' }), a)
        })

        await t.test('evicts the least recently used context', () => {
            const miss = () => tls_socket.clientSecureContext({ ...base, cert: Buffer.from(TEST_CERT) })
            const a = tls_socket.clientSecureContext(base)
            for (let i = 0; i < 15; i++) miss()
            assert.equal(tls_socket.clientSecureContext(base), a)
            miss()
            assert.equal(tls_socket.clientSecureContext(base), a)
        })
    })

    await t.test('load_tls_ini', async (t) => {
        const origConfig = tls_socket.config
        const origCfg = tls_socket.cfg

        t.after(() => {
            tls_socket.config = origConfig
            tls_socket.cfg = origCfg
        })

        // A tls.ini with none of the host sections makes every fallback fire. The maps
        // are indexed by hostname, so an inherited Object.prototype member such as
        // 'constructor' must not read as a configured host (GHSA-xf4w-8v5p-24pc class).
        await t.test('host maps fall back to null-prototype objects', () => {
            tls_socket.config = config.module_config(path.join(import.meta.dirname, 'no_such_dir'))
            tls_socket.cfg = undefined
            const cfg = tls_socket.load_tls_ini({ role: 'client' })

            for (const map of ['no_tls_hosts', 'mutual_auth_hosts', 'mutual_auth_hosts_exclude']) {
                assert.equal(Object.getPrototypeOf(cfg[map]), null, `${map} has no prototype`)
                for (const name of ['constructor', '__proto__']) {
                    assert.equal(cfg[map][name], undefined, `${map}['${name}'] is not a configured host`)
                }
            }
        })
    })

    await t.test('load_plugin_tls_options', async (t) => {
        // Point haraka-config at test/config so tls.ini fixtures load.
        const origConfig = tls_socket.config
        const origCfg = tls_socket.cfg
        const test_config = config.module_config(path.resolve(import.meta.dirname))

        t.beforeEach(() => {
            tls_socket.config = test_config
            tls_socket.cfg = undefined // bust load_tls_ini cache between cases
        })

        t.after(() => {
            tls_socket.config = origConfig
            tls_socket.cfg = origCfg
        })

        await t.test('inherits tls.ini [main] when plugin cfg is empty', () => {
            const opts = tls_socket.load_plugin_tls_options({})
            // From test/config/tls.ini [main]
            assert.equal(opts.rejectUnauthorized, false)
            assert.equal(opts.minVersion, 'TLSv1')
            assert.equal(opts.honorCipherOrder, true)
            assert.ok(opts.ciphers && opts.ciphers.length)
            assert.ok(Buffer.isBuffer(opts.key), 'key resolved to Buffer')
            assert.ok(Buffer.isBuffer(opts.cert), 'cert resolved to Buffer')
        })

        await t.test('plugin cfg overrides [main]', () => {
            const opts = tls_socket.load_plugin_tls_options({
                rejectUnauthorized: true,
                minVersion: 'TLSv1.3',
                ciphers: 'ECDHE-RSA-AES256-GCM-SHA384',
            })
            assert.equal(opts.rejectUnauthorized, true)
            assert.equal(opts.minVersion, 'TLSv1.3')
            assert.equal(opts.ciphers, 'ECDHE-RSA-AES256-GCM-SHA384')
        })

        await t.test('resolves key/cert/dhparam file refs to Buffers', () => {
            const opts = tls_socket.load_plugin_tls_options({
                key: 'outbound_tls_key.pem',
                cert: 'outbound_tls_cert.pem',
                dhparam: 'dhparams.pem',
            })
            assert.ok(Buffer.isBuffer(opts.key) && opts.key.length > 0)
            assert.ok(Buffer.isBuffer(opts.cert) && opts.cert.length > 0)
            assert.ok(Buffer.isBuffer(opts.dhparam) && opts.dhparam.length > 0)
        })

        await t.test('drops missing dhparam rather than leaving null', () => {
            const opts = tls_socket.load_plugin_tls_options({
                dhparam: 'does_not_exist.pem',
            })
            assert.equal(opts.dhparam, undefined)
        })

        await t.test('normalises no_tls_hosts / force_tls_hosts to arrays', () => {
            const opts = tls_socket.load_plugin_tls_options({
                no_tls_hosts: '10.0.0.5',
                force_tls_hosts: ['a.example.com', 'b.example.com'],
            })
            assert.deepEqual(opts.no_tls_hosts, ['10.0.0.5'])
            assert.deepEqual(opts.force_tls_hosts, ['a.example.com', 'b.example.com'])

            const opts2 = tls_socket.load_plugin_tls_options({})
            assert.deepEqual(opts2.no_tls_hosts, [])
            assert.deepEqual(opts2.force_tls_hosts, [])
        })

        await t.test('does not set servername', () => {
            const opts = tls_socket.load_plugin_tls_options({})
            assert.equal(opts.servername, undefined)
        })

        await t.test('does not mutate the input plugin cfg', () => {
            const input = { rejectUnauthorized: true, no_tls_hosts: '10.0.0.5' }
            const before = JSON.stringify(input)
            tls_socket.load_plugin_tls_options(input)
            assert.equal(JSON.stringify(input), before)
        })
    })

    await t.test('with test/config tls.ini', async (t) => {
        const origConfig = tls_socket.config
        const origCfg = tls_socket.cfg
        const servers = []

        t.before(() => {
            tls_socket.config = config.module_config(path.resolve(import.meta.dirname))
            tls_socket.cfg = undefined
            tls_socket.load_tls_ini()
        })

        t.after(async () => {
            for (const server of servers) await new Promise((resolve) => server.close(resolve))
            tls_socket.config = origConfig
            tls_socket.cfg = origCfg
        })

        const startTlsPort = () => {
            const server = tls_socket.createServer((socket) => {
                socket.on('error', () => {})
                socket.upgrade(() => socket.write('220 secured\r\n'))
            })
            servers.push(server)
            return listen(server)
        }

        const handshake = (port, session) =>
            new Promise((resolve) => {
                const client = tls.connect({ port, host: '127.0.0.1', ca: TEST_CERT, session })
                const result = {}
                const done = () => {
                    client.destroy()
                    resolve(result)
                }
                client.on('session', (ticket) => {
                    result.ticket ??= ticket
                    if (result.reused !== undefined) done()
                })
                client.once('data', () => {
                    result.reused = client.isSessionReused()
                    if (session || result.ticket) done()
                })
                client.once('error', (err) => {
                    result.err = err
                    done()
                })
            })

        await t.test(
            'a requireAuthorized STARTTLS port refuses a ticket from another port',
            { timeout: 5000 },
            async () => {
                const openPort = await startTlsPort()
                const strictPort = await startTlsPort()
                const origRequireAuthorized = tls_socket.cfg.main.requireAuthorized
                tls_socket.cfg.main.requireAuthorized = [strictPort]

                try {
                    const { ticket } = await handshake(openPort)
                    assert.ok(ticket, 'the open port issued no ticket')
                    const { err } = await handshake(strictPort, ticket)
                    assert.ok(err, 'resumed without a client cert')
                } finally {
                    tls_socket.cfg.main.requireAuthorized = origRequireAuthorized
                }
            },
        )

        await t.test('STARTTLS with an unloadable key closes the connection', { timeout: 5000 }, async () => {
            const serverErrors = []
            let upgradeThrew = false
            const server = tls_socket.createServer((socket) => {
                socket.on('error', (err) => serverErrors.push(err))
                try {
                    socket.upgrade(() => socket.write('220 secured\r\n'))
                } catch {
                    upgradeThrew = true
                }
            })
            const rawSockets = []
            server.on('connection', (socket) => rawSockets.push(socket))
            servers.push(server)
            const port = await listen(server)

            try {
                tls_socket.certsByHost.set('*.key', ['missing_key.pem'])
                tls_socket.load_default_opts()
                const client = tls.connect({ port, host: '127.0.0.1', ca: TEST_CERT })
                client.on('error', () => {})
                const outcome = await Promise.race([
                    new Promise((resolve) => client.once('data', () => resolve('served'))),
                    new Promise((resolve) => client.once('close', () => resolve('closed'))),
                    sleep(1000, 'left open'),
                ])
                client.destroy()
                assert.equal(upgradeThrew, false)
                assert.equal(outcome, 'closed')
                assert.ok(serverErrors[0], 'the server socket relays the error')
                assert.equal(serverErrors[0].source, undefined, 'a local error is not a handshake failure')
            } finally {
                for (const socket of rawSockets) socket.destroy()
                tls_socket.cfg = undefined
                tls_socket.load_tls_ini()
            }
        })

        await t.test('a default key that does not match the cert', async (t) => {
            const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
            const otherKey = Buffer.from(privateKey.export({ type: 'pkcs8', format: 'pem' }))
            const origEnsure = tls_socket.ensureDhparams
            const origError = log.error
            log.error = () => {}

            t.after(() => {
                tls_socket.ensureDhparams = origEnsure
                log.error = origError
                tls_socket.cfg = undefined
                tls_socket.load_tls_ini()
            })

            await t.test('throws while loading when dhparams are loaded', () => {
                tls_socket.certsByHost.set('*.dhparam', 'dhparams.pem')
                tls_socket.certsByHost.set('*.key', [otherKey])
                tls_socket.certsByHost.set('*.cert', [TEST_CERT])
                assert.throws(() => tls_socket.load_default_opts())
            })

            await t.test('marks TLS invalid once dhparams are generated', async () => {
                delete tls_socket.certsByHost['*'].dhparam
                tls_socket.certsByHost.set('*.key', [otherKey])
                tls_socket.certsByHost.set('*.cert', [TEST_CERT])
                tls_socket.ensureDhparams = async () => true
                tls_socket.load_default_opts()
                assert.equal(tls_socket.tls_valid, true)
                await new Promise(setImmediate)
                assert.equal(tls_socket.tls_valid, false)
            })
        })

        await t.test('STARTTLS survives the socket being destroyed while securing', { timeout: 5000 }, async () => {
            let upgraded = false
            const server = tls_socket.createServer((socket) => {
                socket.on('error', () => {})
                socket.once('secure', () => socket.destroy())
                socket.upgrade(() => {
                    upgraded = true
                })
            })
            servers.push(server)
            const port = await listen(server)

            const client = tls.connect({ port, host: '127.0.0.1', ca: TEST_CERT })
            client.on('error', () => {})
            const outcome = await Promise.race([once(client, 'close').then(() => 'closed'), sleep(1000, 'left open')])
            client.destroy()
            assert.equal(outcome, 'closed')
            assert.equal(upgraded, false)
        })

        await t.test('refuses to upgrade a TLS socket again', { timeout: 5000 }, async () => {
            const serverErrors = []
            let prior
            const server = tls_socket.createServer((socket) => {
                socket.on('error', (err) => serverErrors.push(err))
                socket.upgrade(() => {
                    prior = socket.cleartext
                    socket.upgrade(() => {})
                })
            })
            servers.push(server)
            const port = await listen(server)

            const client = tls.connect({ port, host: '127.0.0.1', ca: TEST_CERT, servername: 'localhost' })
            client.on('error', () => {})
            const outcome = await Promise.race([once(client, 'close').then(() => 'closed'), sleep(1000, 'left open')])
            client.destroy()
            assert.equal(outcome, 'closed')
            assert.match(serverErrors[0]?.message, /TLS already active/)
            assert.equal(prior.destroyed, true)
        })

        await t.test('refuses to upgrade a TLS socket again with no error listener', { timeout: 5000 }, async () => {
            let prior
            let thrown
            const server = tls_socket.createServer((socket) => {
                socket.upgrade(() => {
                    prior = socket.cleartext
                    socket.removeAllListeners('error')
                    try {
                        socket.upgrade(() => {})
                    } catch (err) {
                        thrown = err
                    }
                })
            })
            servers.push(server)
            const port = await listen(server)

            const client = tls.connect({ port, host: '127.0.0.1', ca: TEST_CERT, servername: 'localhost' })
            client.on('error', () => {})
            const outcome = await Promise.race([once(client, 'close').then(() => 'closed'), sleep(1000, 'left open')])
            client.destroy()
            assert.equal(thrown, undefined)
            assert.equal(outcome, 'closed')
            assert.equal(prior.destroyed, true)
        })

        for (const [name, reply, expected] of [
            ['nothing', '220 go ahead\r\n', 'secured'],
            ['an unfinished line', '220 go ahead\r\n250 injected', 'plaintext after the reply to STARTTLS'],
            ['a whole line', '220 go ahead\r\n250 injected\r\n', 'plaintext after the reply to STARTTLS'],
            ['an error', '220 go ahead\r\n454 injected\r\n', 'plaintext after the reply to STARTTLS'],
            ['two errors', '220 go ahead\r\n454 one\r\n550 two\r\n', 'plaintext after the reply to STARTTLS'],
            ['a continuation', '220 go ahead\r\n250-injected\r\n', 'plaintext after the reply to STARTTLS'],
        ]) {
            await t.test(`a server that sends ${name} after its STARTTLS reply`, { timeout: 5000 }, async () => {
                const server = net.createServer((socket) => {
                    socket.on('error', () => {})
                    socket.write(reply)
                    const secured = new tls.TLSSocket(socket, { isServer: true, key: TEST_KEY, cert: TEST_CERT })
                    secured.on('error', () => {})
                })
                servers.push(server)
                const port = await listen(server)

                const socket = tls_socket.connect({ host: '127.0.0.1', port })
                net_utils.add_line_processor(socket)
                const closed = new Promise((resolve) => socket.once('close', resolve))
                const errors = []
                const lines = []
                const outcome = await new Promise((resolve) => {
                    socket.on('error', (err) => {
                        errors.push(err)
                        resolve(err)
                    })
                    socket.on('line', (line) => {
                        lines.push(line)
                        if (!line.startsWith('2')) return
                        socket.upgrade({ ca: TEST_CERT, servername: 'localhost' }, () =>
                            resolve({ message: 'secured' }),
                        )
                    })
                })
                if (outcome.message === 'secured') socket.destroy()
                await closed
                assert.equal(outcome.message, expected)
                assert.ok(errors.length <= 1, 'reports the failure once')
                assert.deepEqual(lines, ['220 go ahead\r\n'])
                assert.equal(outcome.source, undefined, "outbound would retry a 'tls' failure without TLS")
            })
        }

        await t.test('an SNI cert from config/tls sends its intermediates', { timeout: 5000 }, async () => {
            await tls_socket.get_certs_dir('tls-chain')
            const serverOpts = { key: TEST_KEY, cert: TEST_CERT, SNICallback: tls_socket.SNICallback }
            const server = tls.createServer(serverOpts, (socket) => socket.end())
            servers.push(server)
            const port = await listen(server)

            const peer = await new Promise((resolve, reject) => {
                const client = tls.connect({
                    port,
                    host: '127.0.0.1',
                    servername: 'chain.example.net',
                    ca: CHAIN_ROOT,
                })
                client.once('error', reject)
                client.once('secureConnect', () => {
                    resolve(client.getPeerCertificate(true))
                    client.destroy()
                })
            })

            assert.equal(peer.subject.CN, 'chain.example.net')
            assert.equal(peer.issuerCertificate?.subject.CN, 'Haraka Test Intermediate')
        })

        await t.test('a cert removed from config/tls is no longer served', async () => {
            const servedFor = (name) =>
                new Promise((resolve) => tls_socket.SNICallback(name, (err, context) => resolve(context)))

            const originalConfig = tls_socket.config
            const root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-tls-'))
            const dir = path.join(root, 'config', 'tls')
            try {
                fs.mkdirSync(dir, { recursive: true })
                fs.cpSync(path.join(import.meta.dirname, 'config/tls-chain'), dir, { recursive: true })
                fs.writeFileSync(path.join(dir, 'localhost.pem'), `${TEST_KEY}\n${TEST_CERT}`)
                tls_socket.config = originalConfig.module_config(root)

                await tls_socket.get_certs_dir('tls')
                const unknown = await servedFor('unknown.example.net')
                assert.notEqual(await servedFor('chain.example.net'), unknown)
                assert.notEqual(await servedFor('localhost'), unknown)

                fs.rmSync(path.join(dir, 'chain.example.net.pem'))
                await tls_socket.get_certs_dir('tls')
                assert.equal(await servedFor('chain.example.net'), unknown)
                assert.notEqual(await servedFor('localhost'), unknown)

                fs.rmSync(dir, { recursive: true })
                await tls_socket.get_certs_dir('tls')
                assert.equal(await servedFor('localhost'), unknown)
            } finally {
                tls_socket.config = originalConfig
                fs.rmSync(root, { recursive: true, force: true })
            }
        })

        await t.test('reloading config/tls', { skip: process.platform === 'win32' }, async (t) => {
            const orig = { config: tls_socket.config, PATH: process.env.PATH, error: log.error }
            const { parse_x509 } = tls_socket
            let root
            let dir
            const servedFor = (name) =>
                new Promise((resolve) => tls_socket.SNICallback(name, (err, context) => resolve(context)))

            t.beforeEach(async () => {
                root = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-tls-'))
                dir = path.join(root, 'config', 'tls')
                fs.mkdirSync(dir, { recursive: true })
                fs.writeFileSync(path.join(dir, 'bundle.pem'), `${TEST_KEY}\n${TEST_CERT}`)
                tls_socket.config = orig.config.module_config(root)
                log.error = () => {}
                await tls_socket.get_certs_dir('tls')
            })

            t.afterEach(async () => {
                process.env.PATH = orig.PATH
                tls_socket.parse_x509 = parse_x509
                fs.rmSync(dir, { recursive: true, force: true })
                await tls_socket.get_certs_dir('tls')
                tls_socket.config = orig.config
                log.error = orig.error
                fs.rmSync(root, { recursive: true, force: true })
            })

            const makeCert = (...args) => {
                const key = path.join(root, 'k.pem')
                const crt = path.join(root, 'c.pem')
                const req = 'req -x509 -newkey rsa:2048 -nodes -days 2 -subj /O=Test'.split(' ')
                execFileSync('openssl', [...req, ...args, '-keyout', key, '-out', crt], { stdio: 'pipe' })
                return `${fs.readFileSync(key)}\n${fs.readFileSync(crt)}`
            }

            await t.test('does not depend on openssl', async () => {
                fs.writeFileSync(path.join(root, 'openssl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
                process.env.PATH = root
                await tls_socket.get_certs_dir('tls')
                assert.notEqual(await servedFor('localhost'), await servedFor('unknown.example.net'))
            })

            const BAD_CERT = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
            for (const [name, content] of [
                ['is damaged', `${TEST_KEY}\n${BAD_CERT}`],
                ['is empty', ''],
                ['ends after the key', TEST_KEY],
                ['ends inside the cert', `${TEST_KEY}\n${TEST_CERT.slice(0, 200)}`],
                ['ends inside the key', `${TEST_CERT}\n${TEST_KEY.slice(0, 200)}`],
                ['ends after the cert', TEST_CERT],
                ['has a damaged intermediate', `${TEST_KEY}\n${TEST_CERT}\n${BAD_CERT}`],
            ]) {
                await t.test(`keeps a cert whose file ${name}, until the file is gone`, async () => {
                    const file = path.join(dir, 'bundle.pem')
                    const before = await servedFor('localhost')
                    assert.notEqual(before, await servedFor('unknown.example.net'))
                    fs.writeFileSync(file, content)
                    for (let i = 0; i < 2; i++) {
                        await tls_socket.get_certs_dir('tls')
                        assert.equal(await servedFor('localhost'), before)
                    }
                    fs.writeFileSync(file, `${TEST_KEY}\n${TEST_CERT}`)
                    await tls_socket.get_certs_dir('tls')
                    assert.notEqual(await servedFor('localhost'), before)
                    fs.rmSync(file)
                    await tls_socket.get_certs_dir('tls')
                    assert.equal(await servedFor('localhost'), await servedFor('unknown.example.net'))
                })
            }

            await t.test('a CN ends at a slash', async () => {
                const pem = makeCert('-subj', '/CN=slash.example.net\\/emailAddress=a@example.net')
                fs.writeFileSync(path.join(dir, 'any-name.pem'), pem)
                await tls_socket.get_certs_dir('tls')
                assert.notEqual(await servedFor('slash.example.net'), await servedFor('unknown.example.net'))
            })

            await t.test('a cert whose CN shares an RDN is served for its CN', async () => {
                const pem = makeCert('-multivalue-rdn', '-subj', '/O=Test+CN=rdn.example.net')
                fs.writeFileSync(path.join(dir, 'any-name.pem'), pem)
                await tls_socket.get_certs_dir('tls')
                assert.notEqual(await servedFor('rdn.example.net'), await servedFor('unknown.example.net'))
            })

            const split = (pem) => {
                const at = pem.indexOf('-----BEGIN CERTIFICATE')
                return [pem.slice(0, at), pem.slice(at)]
            }

            await t.test('a renewed cert and key in two files take over once both are written', async () => {
                const san = ['-addext', 'subjectAltName=DNS:mx1.example.com']
                const [key1, cert1] = split(makeCert(...san))
                const [key2, cert2] = split(makeCert(...san))
                const write = async (ext, data) => {
                    fs.writeFileSync(path.join(dir, `mx1.example.com.${ext}`), data)
                    await tls_socket.get_certs_dir('tls')
                    return servedFor('mx1.example.com')
                }
                await write('key', key1)
                const first = await write('crt', cert1)
                assert.notEqual(first, await servedFor('unknown.example.net'))
                assert.equal(await write('key', ''), first)
                assert.equal(await write('key', key2), first)
                assert.equal(tls_socket.certsByHost['mx1.example.com'].key.toString().trim(), key1.trim())
                assert.notEqual(await write('crt', cert2), first)
                assert.equal(tls_socket.certsByHost['mx1.example.com'].key.toString().trim(), key2.trim())
            })

            for (const ext of ['key', 'crt']) {
                await t.test(`a new key type takes over once both files are written, .${ext} first`, async () => {
                    const san = ['-addext', 'subjectAltName=DNS:mx1.example.com']
                    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1']
                    const write = async (e, data) => {
                        fs.writeFileSync(path.join(dir, `mx1.example.com.${e}`), data)
                        await tls_socket.get_certs_dir('tls')
                        return servedFor('mx1.example.com')
                    }
                    const [key1, cert1] = split(makeCert(...san))
                    await write('key', key1)
                    const first = await write('crt', cert1)
                    const [key2, cert2] = split(makeCert(...san, ...ec))
                    const renewed = { key: key2, crt: cert2 }
                    assert.equal(await write(ext, renewed[ext]), first)
                    const other = ext === 'key' ? 'crt' : 'key'
                    assert.notEqual(await write(other, renewed[other]), first)

                    fs.rmSync(path.join(dir, `mx1.example.com.${ext}`))
                    await tls_socket.get_certs_dir('tls')
                    assert.equal(await servedFor('mx1.example.com'), await servedFor('unknown.example.net'))
                })
            }

            await t.test('a bundle can become a key file next to a new cert', async () => {
                const san = ['-addext', 'subjectAltName=DNS:mx1.example.com']
                const old_san = ['-addext', 'subjectAltName=DNS:mx1.example.com,DNS:old.example.com']
                fs.writeFileSync(path.join(dir, 'mx1.example.com.pem'), makeCert(...old_san))
                await tls_socket.get_certs_dir('tls')
                const first = await servedFor('mx1.example.com')
                const [key, cert] = split(makeCert(...san))
                fs.writeFileSync(path.join(dir, 'mx1.example.com.pem'), key)
                fs.writeFileSync(path.join(dir, 'mx1.example.com.crt'), cert)
                await tls_socket.get_certs_dir('tls')
                const second = await servedFor('mx1.example.com')
                assert.notEqual(second, first)
                assert.notEqual(second, await servedFor('unknown.example.net'))
                assert.equal(await servedFor('old.example.com'), await servedFor('unknown.example.net'))
            })

            await t.test('drops a name that a renewed cert no longer has', async () => {
                fs.writeFileSync(
                    path.join(dir, 'bundle.pem'),
                    makeCert('-addext', 'subjectAltName=DNS:new.example.net'),
                )
                await tls_socket.get_certs_dir('tls')
                const unknown = await servedFor('unknown.example.net')
                assert.equal(await servedFor('localhost'), unknown)
                assert.notEqual(await servedFor('new.example.net'), unknown)
            })

            await t.test('renews a nameless cert served under its file name', async () => {
                const load = async () => {
                    fs.writeFileSync(path.join(dir, 'mx1.example.com.pem'), makeCert())
                    await tls_socket.get_certs_dir('tls')
                    return servedFor('mx1.example.com')
                }
                const first = await load()
                const second = await load()
                assert.notEqual(first, await servedFor('unknown.example.net'))
                assert.notEqual(second, first)
            })

            await t.test('a slow older load does not undo a newer one', async () => {
                const started = Promise.withResolvers()
                const held = Promise.withResolvers()
                tls_socket.parse_x509 = async (text) => {
                    started.resolve()
                    await held.promise
                    return parse_x509(text)
                }
                const older = tls_socket.get_certs_dir('tls')
                await started.promise
                tls_socket.parse_x509 = parse_x509
                fs.rmSync(path.join(dir, 'bundle.pem'))
                await tls_socket.get_certs_dir('tls')
                held.resolve()
                await older
                assert.equal(await servedFor('localhost'), await servedFor('unknown.example.net'))
            })

            await t.test('a cert with SANs and no CN is served for its SANs', async () => {
                fs.writeFileSync(path.join(dir, 'san.pem'), makeCert('-addext', 'subjectAltName=DNS:san.example.net'))
                await tls_socket.get_certs_dir('tls')
                assert.notEqual(await servedFor('san.example.net'), await servedFor('unknown.example.net'))
            })
        })

        // the server's cert is self-signed: only a client that trusts it gets secured
        for (const [name, options, expected] of [
            ['rejectUnauthorized=true still verifies', { rejectUnauthorized: true }, 'rejected'],
            ['no rejectUnauthorized keeps Node verifying', {}, 'rejected'],
            ['a ca option trusts the server', { ca: TEST_CERT }, 'secured'],
        ]) {
            await t.test(`mutual TLS client cert: ${name}`, { timeout: 5000 }, async () => {
                const server = tls.createServer({ key: TEST_KEY, cert: TEST_CERT }, (socket) => socket.end('hi\r\n'))
                servers.push(server)
                const port = await listen(server)
                const origMutualTls = tls_socket.cfg.main.mutual_tls
                tls_socket.cfg.main.mutual_tls = true

                try {
                    const outcome = await new Promise((resolve) => {
                        const socket = tls_socket.connect({ host: '127.0.0.1', port })
                        socket.once('error', () => resolve('rejected'))
                        socket.upgrade({ ...options }, () => resolve('secured'))
                    })
                    assert.equal(outcome, expected)
                } finally {
                    tls_socket.cfg.main.mutual_tls = origMutualTls
                }
            })
        }

        await t.test('connect presents the mutual TLS client cert on every connection', { timeout: 5000 }, async () => {
            const serverOpts = { key: TEST_KEY, cert: TEST_CERT, ca: TEST_CERT, requestCert: true }
            const server = tls.createServer(serverOpts, (socket) => {
                socket.end(`${socket.getPeerCertificate().subject?.O}\r\n`)
            })
            servers.push(server)
            const port = await listen(server)
            const origMutualTls = tls_socket.cfg.main.mutual_tls
            tls_socket.cfg.main.mutual_tls = true

            const peerOrganization = () =>
                new Promise((resolve, reject) => {
                    const socket = tls_socket.connect({ host: '127.0.0.1', port })
                    socket.once('error', reject)
                    socket.upgrade({ ca: TEST_CERT })
                    socket.once('data', (data) => resolve(data.toString().trim()))
                })

            try {
                assert.equal(await peerOrganization(), 'Haraka Test')
                assert.equal(await peerOrganization(), 'Haraka Test')
            } finally {
                tls_socket.cfg.main.mutual_tls = origMutualTls
            }
        })
    })

    await t.test('addOCSP', async (t) => {
        const origConfig = tls_socket.config
        const origCfg = tls_socket.cfg
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-ocsp-'))
        const file = (name) => path.join(tmp, name)
        const openssl = (...args) => execFileSync('openssl', args, { stdio: 'pipe' })
        const der = (name) => new crypto.X509Certificate(fs.readFileSync(file(name))).raw
        let responder
        let fetches = 0

        t.before(async () => {
            openssl(
                'req',
                '-x509',
                '-newkey',
                'rsa:2048',
                '-nodes',
                '-keyout',
                file('ca.key'),
                '-out',
                file('ca.pem'),
                '-days',
                '1',
                '-subj',
                '/CN=Test CA',
            )
            responder = ocsp.Server.create({
                cert: fs.readFileSync(file('ca.pem')),
                key: fs.readFileSync(file('ca.key')),
            })
            responder.addCert(42, 'good')
            responder.on('request', () => fetches++)
            const port = await listen(responder)

            fs.writeFileSync(file('leaf.ext'), `authorityInfoAccess = OCSP;URI:http://127.0.0.1:${port}/\n`)
            openssl(
                'req',
                '-newkey',
                'rsa:2048',
                '-nodes',
                '-keyout',
                file('leaf.key'),
                '-out',
                file('leaf.csr'),
                '-subj',
                '/CN=mx.test',
            )
            openssl(
                'x509',
                '-req',
                '-in',
                file('leaf.csr'),
                '-CA',
                file('ca.pem'),
                '-CAkey',
                file('ca.key'),
                '-out',
                file('leaf.pem'),
                '-days',
                '1',
                '-set_serial',
                '42',
                '-extfile',
                file('leaf.ext'),
            )

            tls_socket.config = Object.create(origConfig, {
                get: {
                    value: (name, ...args) => {
                        const res = origConfig.get(name, ...args)
                        if (name !== 'tls.ini') return res
                        return { ...res, main: { ...res.main, requestOCSP: true } }
                    },
                },
            })
            tls_socket.cfg = undefined
            tls_socket.load_tls_ini()
        })

        t.after(async () => {
            tls_socket.config = origConfig
            tls_socket.cfg = origCfg
            responder.closeAllConnections()
            await new Promise((resolve) => responder.close(resolve))
            fs.rmSync(tmp, { recursive: true, force: true })
        })

        const staple = (cert, issuer) => {
            const server = new EventEmitter()
            tls_socket.addOCSP(server)
            return Promise.race([
                new Promise((resolve) => server.emit('OCSPRequest', cert, issuer, (...args) => resolve(args))),
                sleep(3000).then(() => assert.fail('OCSPRequest callback was not called')),
            ])
        }

        await t.test("staples the responder's answer", async () => {
            const [err, response] = await staple(der('leaf.pem'), der('ca.pem'))
            assert.ifError(err)
            const res = await ocsp.verify({ request: ocsp.request.generate(der('leaf.pem'), der('ca.pem')), response })
            assert.equal(res.certStatus.type, 'good')
            assert.equal(fetches, 1)
        })

        await t.test('staples a repeat from the cache', async () => {
            const [err, response] = await staple(der('leaf.pem'), der('ca.pem'))
            assert.ifError(err)
            assert.ok(Buffer.isBuffer(response))
            assert.equal(fetches, 1)
        })

        await t.test('staples nothing for a certificate without an OCSP URL', async () => {
            const [err, response] = await staple(new crypto.X509Certificate(TEST_CERT).raw, der('ca.pem'))
            assert.ifError(err)
            assert.equal(response, undefined)
        })
    })

    await t.test('ensureDhparams', { skip: process.platform === 'win32' }, async (t) => {
        const orig = { cfg: tls_socket.cfg, dhparam: tls_socket.certsByHost['*'].dhparam, PATH: process.env.PATH }
        const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-openssl-'))
        const dhFile = path.join(binDir, 'dhparams.pem')
        const errors = []
        const origError = log.error

        const fakeOpenssl = (script) => {
            fs.writeFileSync(path.join(binDir, 'openssl'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
            process.env.PATH = binDir
        }

        t.beforeEach(() => {
            tls_socket.cfg = { main: { dhparam: dhFile } }
            delete tls_socket.certsByHost['*'].dhparam
            errors.length = 0
            log.error = (msg) => errors.push(msg)
        })

        t.afterEach(() => {
            process.env.PATH = orig.PATH
            log.error = origError
        })

        t.after(() => {
            tls_socket.cfg = orig.cfg
            tls_socket.certsByHost['*'].dhparam = orig.dhparam
            fs.rmSync(binDir, { recursive: true, force: true })
        })

        await t.test('stores the generated dhparams', async () => {
            fakeOpenssl('echo dhparams > "$3"')
            assert.equal(await tls_socket.ensureDhparams(), true)
            assert.equal(tls_socket.certsByHost['*'].dhparam.toString(), 'dhparams\n')
            assert.deepEqual(errors, [])
        })

        await t.test('logs openssl exiting with an error', async () => {
            fakeOpenssl('exit 3')
            assert.equal(await tls_socket.ensureDhparams(), true)
            assert.deepEqual(errors, ['Generating dhparams failed: openssl exited with 3'])
        })

        await t.test('logs openssl killed by a signal', async () => {
            fakeOpenssl('kill -TERM $$')
            assert.equal(await tls_socket.ensureDhparams(), true)
            assert.deepEqual(errors, ['Generating dhparams failed: openssl killed by SIGTERM'])
        })

        await t.test('runs one openssl for overlapping calls', async () => {
            fs.rmSync(dhFile, { force: true })
            fakeOpenssl('sleep 0.2; echo $$ >> "$3"')
            assert.deepEqual(await Promise.all([tls_socket.ensureDhparams(), tls_socket.ensureDhparams()]), [
                true,
                true,
            ])
            assert.equal(fs.readFileSync(dhFile, 'utf8').trim().split('\n').length, 1)
            fs.rmSync(dhFile)
        })

        await t.test('logs openssl that cannot be run', async () => {
            process.env.PATH = path.join(binDir, 'missing')
            assert.equal(await tls_socket.ensureDhparams(), true)
            assert.equal(errors.length, 1)
            assert.match(errors[0], /^Generating dhparams failed: .*ENOENT/)
        })
    })
})
