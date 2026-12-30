import { describe, it, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { Address } from '@haraka/email-address'
import { Header } from '@haraka/email-message'

import { HMailItem as Hmail, outbound } from '../fixtures/outbound.js'
import client_pool from '../../outbound/client_pool.js'
import * as constants from '@haraka/constants'
import * as net_utils from '@haraka/net-utils'
import obc from '../../outbound/config.js'
import queuelib from '../../outbound/queue.js'
import plugins from '../../plugins.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

const onEvent = (emitter, event) => new Promise((resolve) => emitter.once(event, resolve))
const tick = () => new Promise(setImmediate)

/** Each line waits until the one before it was acted on, as a reply does for its command. */
const say = async (socket, ...lines) => {
    for (const line of lines) {
        await tick()
        socket.emit('line', `${line}\r\n`)
    }
    await tick()
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('outbound/hmail', () => {
    let hmail

    // a test that sets hmail.todo must not race the queue file load that would overwrite it
    beforeEach(async () => {
        hmail = new Hmail(
            '1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka',
            'test/queue/1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka',
            {},
        )
        await onEvent(hmail, 'ready')
    })

    describe('socket error/timeout handler robustness (#3388)', () => {
        const mx = { using_lmtp: false, port: 25, exchange: 'mx.example.com', bind: null, bind_helo: 'test' }
        let origRelease

        function makeSocket() {
            const s = new EventEmitter()
            s.name = 'mock'
            s.writable = true
            s.write = () => {}
            s.destroy = () => {}
            s.setTimeout = () => {}
            return s
        }

        beforeEach(() => {
            origRelease = client_pool.release_client
            client_pool.release_client = () => {}
            hmail.todo = { rcpt_to: [] }
            hmail.try_deliver = () => {}
            hmail.logerror = () => {}
        })

        afterEach(() => {
            client_pool.release_client = origRelease
        })

        it('error then timeout does not throw ERR_UNHANDLED_ERROR', () => {
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            socket.emit('error', new Error('connection refused'))
            assert.doesNotThrow(() => socket.emit('timeout'), 'timeout after error must not crash')
        })

        it('timeout then error does not throw ERR_UNHANDLED_ERROR', () => {
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            socket.emit('timeout')
            assert.doesNotThrow(
                () => socket.emit('error', new Error('late error')),
                'error after timeout must not crash',
            )
        })

        it('multiple timeouts do not throw ERR_UNHANDLED_ERROR', () => {
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            socket.emit('timeout')
            assert.doesNotThrow(() => socket.emit('timeout'), 'second timeout must not crash')
        })

        it('records socket error, timeout, and close in mx_errors', async () => {
            for (const event of ['error', 'timeout', 'close']) {
                const socket = makeSocket()
                hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
                socket.emit(event, event === 'error' ? new Error('boom') : undefined)
                socket.emit('close')
                await tick()
            }
            assert.deepEqual(hmail.mx_errors, [
                '1.2.3.4:25 Error: boom',
                '1.2.3.4:25 socket timeout waiting on connect',
                '1.2.3.4:25 closed connection',
            ])
        })

        it('records an unwritable socket in mx_errors', async () => {
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            socket.writable = false
            await say(socket, '220 hi')
            assert.deepEqual(hmail.mx_errors, ['1.2.3.4:25 socket not writable'])
        })

        it('parses a lower-case AUTH keyword', async () => {
            const writes = []
            const socket = makeSocket()
            socket.write = (line) => writes.push(line)
            hmail.todo = { rcpt_to: [], mail_from: { format: () => '<>' }, domain: 'example.com' }
            const auth_mx = { ...mx, tls: 'none', auth_user: 'u', auth_pass: 'p' }
            hmail.try_deliver_host_on_socket(auth_mx, '127.0.0.1', 25, socket)
            await say(socket, '220 hi', '250-smarthost', '250-size 1000', '250 auth plain login')
            assert.equal(writes.at(-1), `AUTH PLAIN ${Buffer.from('\0u\0p').toString('base64')}\r\n`)
        })

        for (const [desc, from, to, ehlo, params] of [
            ['a non-ASCII recipient', 'a@example.com', 'jösé@example.com', 'SMTPUTF8', ' SMTPUTF8'],
            ['a non-ASCII sender', 'jösé@example.com', 'b@example.com', 'SMTPUTF8', ' SMTPUTF8'],
            ['ASCII addresses', 'a@example.com', 'b@example.com', 'SMTPUTF8', ''],
            ['a server without SMTPUTF8', 'a@example.com', 'b@exämple.com', '8BITMIME', ''],
        ]) {
            it(`MAIL FROM ${params ? 'declares' : 'omits'} SMTPUTF8 for ${desc}`, async () => {
                const writes = []
                const socket = makeSocket()
                socket.write = (line) => writes.push(line)
                hmail.todo = {
                    rcpt_to: [new Address('<c@example.com>'), new Address(`<${to}>`)],
                    mail_from: new Address(`<${from}>`),
                    domain: 'example.com',
                }
                hmail.try_deliver_host_on_socket({ ...mx, tls: 'none' }, '127.0.0.1', 25, socket)
                await say(socket, '220 hi', '250-relay', `250 ${ehlo}`)
                assert.equal(writes.at(-1), `MAIL FROM:<${from}>${params}\r\n`)
            })
        }

        for (const [auth_type, steps, expected] of [
            ['plain', [], ['C: AUTH PLAIN [redacted]']],
            ['login', ['334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6'], ['C: AUTH LOGIN', 'C: [redacted]', 'C: [redacted]']],
            ['cram-md5', ['334 PDEyMzQ1QGV4YW1wbGUuY29tPg=='], ['C: AUTH CRAM-MD5', 'C: [redacted]']],
        ]) {
            it(`keeps AUTH ${auth_type} credentials out of the protocol log`, async () => {
                const logged = []
                hmail.logprotocol = (msg) => logged.push(msg)
                const socket = makeSocket()
                hmail.todo = { rcpt_to: [], mail_from: { format: () => '<>' }, domain: 'example.com' }
                const auth_mx = { ...mx, tls: 'none', auth_user: 'alice', auth_pass: 's3cret', auth_type }
                hmail.try_deliver_host_on_socket(auth_mx, '127.0.0.1', 25, socket)
                await say(socket, '220 hi', '250-smarthost', '250 AUTH PLAIN LOGIN CRAM-MD5', ...steps)
                const sent = logged.filter((l) => l.startsWith('C: '))
                assert.deepEqual(sent.slice(-expected.length), expected)
            })
        }

        it('redacts an AUTH LOGIN credential whose base64 looks like AUTH', async () => {
            const logged = []
            hmail.logprotocol = (msg) => logged.push(msg)
            const socket = makeSocket()
            hmail.todo = { rcpt_to: [], mail_from: { format: () => '<>' }, domain: 'example.com' }
            // base64('iKa') is 'aUth'
            const auth_mx = { ...mx, tls: 'none', auth_user: 'iKa', auth_pass: 'iKa', auth_type: 'login' }
            hmail.try_deliver_host_on_socket(auth_mx, '127.0.0.1', 25, socket)
            await say(socket, '220 hi', '250-smarthost', '250 AUTH LOGIN', '334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6')
            const sent = logged.filter((l) => l.startsWith('C: '))
            assert.deepEqual(sent.slice(-3), ['C: AUTH LOGIN', 'C: [redacted]', 'C: [redacted]'])
        })

        it('drops an MX that streams continuation lines', async () => {
            let next_mx = 0
            hmail.try_deliver = () => next_mx++
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            await say(socket, '220 hi')
            for (let i = 0; i < 101; i++) socket.emit('line', `250-cap ${i}\r\n`)
            await tick()
            assert.equal(next_mx, 1)
            assert.deepEqual(hmail.mx_errors, ['1.2.3.4:25 oversized reply'])
        })

        it('accepts a multi-line reply under the cap', async () => {
            const writes = []
            const socket = makeSocket()
            socket.write = (line) => writes.push(line)
            hmail.todo = { rcpt_to: [], mail_from: { format: () => '<>' } }
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            await say(socket, '220 hi')
            for (let i = 0; i < 99; i++) socket.emit('line', `250-cap ${i}\r\n`)
            await say(socket, '250 OK')
            assert.deepEqual(hmail.mx_errors, [])
            assert.equal(writes.at(-1), 'MAIL FROM:<>\r\n')
        })

        it('waits for each reply as long as RFC 5321 §4.5.3.2 says', async () => {
            const timeouts = []
            const socket = makeSocket()
            socket.setTimeout = (ms) => timeouts.push(ms / 1000)
            socket.pipe = () => {}
            hmail.todo = { rcpt_to: [new Address('<r@example.com>')], mail_from: new Address('<s@example.com>') }
            hmail.data_stream = () => {
                const stream = new EventEmitter()
                stream.pipe = () => setImmediate(() => stream.emit('end'))
                return stream
            }
            hmail.try_deliver_host_on_socket({ ...mx, tls: 'none' }, '192.0.2.1', 25, socket)
            const steps = [
                ['greeting', '220 hi'],
                ['EHLO', '250 hi'],
                ['MAIL', '250 ok'],
                ['RCPT', '250 ok'],
                ['DATA', '354 go'],
            ]
            const seen = {}
            for (const [name, line] of steps) {
                seen[name] = timeouts.at(-1)
                await say(socket, line)
            }
            await tick()
            ;[seen.block, seen.dot] = timeouts.slice(-2)
            assert.deepEqual(seen, {
                greeting: 300,
                EHLO: 300,
                MAIL: 300,
                RCPT: 300,
                DATA: 120,
                block: 180,
                dot: 600,
            })
        })

        it('accepts a reply line with no text (RFC 5321 §4.2)', async () => {
            const writes = []
            const socket = makeSocket()
            socket.write = (line) => writes.push(line)
            hmail.todo = { rcpt_to: [], mail_from: { format: () => '<>' } }
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            await say(socket, '220', '250')
            assert.deepEqual(hmail.mx_errors, [])
            assert.deepEqual(writes, ['EHLO test\r\n', 'MAIL FROM:<>\r\n'])
        })

        it('tries the next MX after a reply it cannot parse', async () => {
            let next_mx = 0
            let bounced = 0
            hmail.try_deliver = () => next_mx++
            hmail.bounce = () => bounced++
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '1.2.3.4', 25, socket)
            await say(socket, 'SSH-2.0-OpenSSH_9.6')
            assert.equal(bounced, 0)
            assert.equal(next_mx, 1)
            assert.deepEqual(hmail.mx_errors, ['1.2.3.4:25 unrecognized response: SSH-2.0-OpenSSH_9.6'])
        })

        it('brackets IPv6 hosts in mx_errors', async () => {
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '2001:db8::1', 25, socket)
            socket.emit('close')
            await tick()
            assert.deepEqual(hmail.mx_errors, ['[2001:db8::1]:25 closed connection'])
        })

        it('brackets IPv6 hosts in log messages', async () => {
            const logged = []
            hmail.logerror = (msg) => logged.push(msg)
            const socket = makeSocket()
            hmail.try_deliver_host_on_socket(mx, '2001:db8::1', 25, socket)
            socket.emit('close')
            await tick()
            assert.match(logged[0], /^\[2001:db8::1\]:25 closed connection/)
        })
    })

    describe('Tried all MXs', () => {
        let origGetClient
        let origLocalMxOk
        let deferred
        let warned

        // hmail.js binds its queue globals on setImmediate
        before(() => new Promise(setImmediate))

        beforeEach(() => {
            origGetClient = client_pool.get_client
            origLocalMxOk = obc.cfg.local_mx_ok
            deferred = null
            warned = null
            hmail.todo = { domain: 'example.com', notes: {}, rcpt_to: [{ original: 'u@example.com' }] }
            hmail.logerror = () => {}
            hmail.loginfo = () => {}
            hmail.logwarn = (m) => {
                warned = m
            }
            hmail.temp_fail = (err, extra) => {
                deferred = { err, mx_errors: extra.mx_errors }
            }
        })

        afterEach(() => {
            client_pool.get_client = origGetClient
            obc.cfg.local_mx_ok = origLocalMxOk
        })

        it('passes per-MX failures to temp_fail out-of-band, not in err or the DSN', async () => {
            const errors = ['mx1.example.com:25 connect ECONNREFUSED', 'mx2.example.com:25 socket timeout']
            hmail.mxlist = []
            hmail.mx_errors = [...errors]
            await hmail.try_deliver()

            assert.deepEqual(deferred, { err: 'Tried all MXs example.com', mx_errors: errors })
            assert.equal(warned, `Tried all MXs example.com: ${errors.join('; ')}`)
            const rcpt = hmail.todo.rcpt_to[0]
            assert.equal(rcpt.dsn_status, '5.1.2')
            assert.equal(rcpt.dsn_msg, 'Tried all MXs example.com')
        })

        it('keeps per-MX failures out of the bounce once retries are exhausted', async () => {
            let bounced
            hmail.temp_fail = Hmail.prototype.temp_fail
            hmail.bounce = (err) => {
                bounced = err
            }
            hmail.num_failures = obc.cfg.temp_fail_intervals.length
            hmail.mxlist = []
            hmail.mx_errors = ['10.0.0.5:25 Error: connect ECONNREFUSED']
            await hmail.try_deliver()
            assert.equal(bounced, 'Too many failures (Tried all MXs example.com)')
        })

        it('logs no usable MX hosts when none were attempted', async () => {
            hmail.mxlist = []
            await hmail.try_deliver()
            assert.deepEqual(deferred, { err: 'Tried all MXs example.com', mx_errors: [] })
            assert.equal(warned, 'Tried all MXs example.com: no usable MX hosts')
        })

        it('delivers on the socket get_client connects', async () => {
            const sock = new EventEmitter()
            let delivered_on
            client_pool.get_client = async () => sock
            hmail.try_deliver_host_on_socket = (mx, host, port, socket) => (delivered_on = [host, port, socket])
            hmail.mxlist = [{ exchange: '192.0.2.1', port: 25 }]
            await hmail.try_deliver()
            assert.deepEqual(delivered_on, ['192.0.2.1', 25, sock])
        })

        it('records get_client failures', async () => {
            client_pool.get_client = async () => {
                throw new Error('connect ECONNREFUSED')
            }
            hmail.mxlist = [{ exchange: '192.0.2.1', port: 25 }]
            await hmail.try_deliver()
            assert.deepEqual(deferred.mx_errors, ['192.0.2.1:25 connect ECONNREFUSED'])
        })

        it('formats IPv6 and socket path endpoints unambiguously', async () => {
            client_pool.get_client = async () => {
                throw new Error('boom')
            }
            hmail.mxlist = [
                { exchange: '2001:db8::1', port: 25 },
                { path: '/var/run/lmtp.sock', using_lmtp: true },
            ]
            await hmail.try_deliver()
            assert.deepEqual(deferred.mx_errors, ['[2001:db8::1]:25 boom', '/var/run/lmtp.sock boom'])
        })

        it('records skipped local MXs', async () => {
            obc.cfg.local_mx_ok = false
            hmail.is_local_mx = async () => true
            hmail.mxlist = [{ exchange: '127.0.0.1', from_dns: true }]
            await hmail.try_deliver()
            assert.deepEqual(deferred.mx_errors, ['127.0.0.1 skipped: local MX'])
        })

        describe('when this host is one of the MXs (RFC 5321 §5.1)', () => {
            const mxs = [
                { exchange: '192.0.2.10', priority: 10, from_dns: 'primary.example.com' },
                { exchange: '192.0.2.20', priority: 20, from_dns: 'backup.example.com' },
                { exchange: '192.0.2.21', priority: 20, from_dns: 'backup2.example.com' },
                { exchange: '192.0.2.30', priority: 30, from_dns: 'backup3.example.com' },
            ]
            const tried = async () => {
                let list
                hmail.try_deliver = () => (list = hmail.mxlist.map((mx) => mx.exchange))
                await hmail.found_mx(structuredClone(mxs))
                return list
            }

            beforeEach(() => {
                obc.cfg.local_mx_ok = false
                hmail.is_local_mx = async (mx) => mx.exchange === '192.0.2.20'
            })

            it('tries only the MXs preferred over itself', async () => {
                assert.deepEqual(await tried(), ['192.0.2.10'])
                assert.deepEqual(hmail.mx_errors, [
                    '192.0.2.20 skipped: local MX',
                    '192.0.2.21 skipped: not preferred over local MX (20)',
                    '192.0.2.30 skipped: not preferred over local MX (20)',
                ])
            })

            it('tries none when it is the most preferred MX', async () => {
                hmail.is_local_mx = async (mx) => mx.exchange === '192.0.2.10'
                assert.deepEqual(await tried(), [])
            })

            it('local_mx_ok keeps every MX', async () => {
                obc.cfg.local_mx_ok = true
                assert.deepEqual(await tried(), ['192.0.2.10', '192.0.2.20', '192.0.2.21', '192.0.2.30'])
            })
        })

        it('found_mx resets mx_errors from a prior attempt', async () => {
            hmail.mx_errors = ['stale']
            hmail.try_deliver = () => {}
            await hmail.found_mx([{ exchange: '192.0.2.1', priority: 10 }])
            assert.deepEqual(hmail.mx_errors, [])
        })
    })

    describe('inet_prefer', () => {
        let orig
        beforeEach(() => {
            orig = obc.cfg.inet_prefer
            hmail.try_deliver = () => {}
        })
        afterEach(() => {
            obc.cfg.inet_prefer = orig
        })

        const order = async (prefer, mxs) => {
            obc.cfg.inet_prefer = prefer
            await hmail.found_mx(mxs)
            return hmail.mxlist.map((mx) => mx.exchange)
        }

        it('v4 orders by family only within a priority (RFC 5321 §5.1)', async () => {
            const mxs = [
                { exchange: '2001:db8::10', priority: 10 },
                { exchange: '192.0.2.10', priority: 10 },
                { exchange: '2001:db8::20', priority: 20 },
                { exchange: '192.0.2.20', priority: 20 },
            ]
            assert.deepEqual(await order('v4', mxs), ['192.0.2.10', '2001:db8::10', '192.0.2.20', '2001:db8::20'])
        })

        it('v6 does not try a less preferred MX first', async () => {
            const mxs = [
                { exchange: '192.0.2.10', priority: 10 },
                { exchange: '2001:db8::20', priority: 20 },
            ]
            assert.deepEqual(await order('v6', mxs), ['192.0.2.10', '2001:db8::20'])
        })
    })

    describe('route hook', () => {
        let original_run_hooks
        let route_plugin
        let found
        let asked
        let failed

        beforeEach(() => {
            original_run_hooks = plugins.run_hooks
            route_plugin = () => [constants.cont]
            found = null
            asked = null
            failed = null
            plugins.run_hooks = (hook, object, arg) => {
                if (hook === 'route') return object.route_respond(...route_plugin(arg))
                if (hook === 'get_mx') asked = arg
            }
            hmail.todo = { domain: 'example.com', notes: {}, rcpt_to: [{ original: 'u@example.com' }] }
            hmail.found_mx = (mxs) => {
                found = mxs
            }
            hmail.temp_fail = (err) => {
                failed = { temp: err }
            }
            hmail.bounce = (err) => {
                failed = { bounce: err }
            }
            hmail.logwarn = () => {}
            hmail.logerror = () => {}
        })

        afterEach(() => {
            plugins.run_hooks = original_run_hooks
        })

        it('offers a remote destination with no relay', () => {
            hmail.find_route()
            assert.deepEqual(hmail.route, { domain: 'example.com', transport: 'smtp', relay: null })
            assert.equal(asked, 'example.com')
        })

        it('offers the plugin a read-only route', () => {
            let frozen
            route_plugin = (route) => {
                frozen = Object.isFrozen(route)
                return [constants.cont]
            }
            hmail.find_route()
            assert.equal(frozen, true)
        })

        it('keeps the route when OK carries no changes', () => {
            route_plugin = () => [constants.ok]
            hmail.find_route()
            assert.equal(asked, 'example.com')
        })

        it('delivers to a relay without asking get_mx', () => {
            route_plugin = () => [constants.ok, { relay: { host: 'smarthost.example.net', port: 587 } }]
            hmail.find_route()
            assert.equal(asked, null)
            assert.equal(found.length, 1)
            assert.equal(found[0].exchange, 'smarthost.example.net')
            assert.equal(found[0].port, 587)
            assert.equal(found[0].from_dns, undefined)
        })

        it('delivers to a socket path', () => {
            route_plugin = () => [constants.ok, { relay: { path: '/run/dovecot/lmtp' }, transport: 'lmtp' }]
            hmail.find_route()
            assert.equal(found[0].path, '/run/dovecot/lmtp')
            assert.equal(hmail.route.transport, 'lmtp')
            assert.equal(hmail.route.domain, 'example.com')
        })

        it('delivers to a relay with its MX options', () => {
            const relay = {
                host: 'smarthost.example.net',
                port: 587,
                auth_type: 'plain',
                auth_user: 'u',
                auth_pass: 's3cret',
                bind: '192.0.2.5',
                bind_helo: 'out.example.com',
                tls: 'starttls',
            }
            const logged = []
            hmail.logdebug = (msg) => logged.push(msg)
            route_plugin = () => [constants.ok, { relay }]
            hmail.find_route()
            const { host, ...options } = relay
            assert.equal(found[0].exchange, host)
            for (const [key, value] of Object.entries(options)) assert.equal(found[0][key], value, key)
            assert.ok(!logged.join(' ').includes('s3cret'))
        })

        for (const [name, relay] of [
            ['a URL', 'lmtp://u:s3cret@10.0.0.2:2400'],
            ['an MX', { exchange: '10.0.0.2', port: 2400, using_lmtp: true, auth_user: 'u', auth_pass: 's3cret' }],
        ]) {
            it(`delivers to a relay given as ${name}`, () => {
                const logged = []
                hmail.logdebug = (msg) => logged.push(msg)
                route_plugin = () => [constants.ok, { relay }]
                hmail.find_route()
                assert.equal(found[0].exchange, '10.0.0.2')
                assert.equal(found[0].port, 2400)
                assert.equal(found[0].using_lmtp, true)
                assert.equal(found[0].auth_pass, 's3cret')
                assert.ok(!logged.join(' ').includes('s3cret'))
            })
        }

        it('defers a relay that does not parse', () => {
            route_plugin = () => [constants.ok, { relay: 'smtp://[bad' }]
            hmail.find_route()
            assert.equal(found, null)
            assert.deepEqual(failed, { temp: 'Invalid route for example.com' })
        })

        it('asks get_mx for a domain a plugin rewrote', () => {
            route_plugin = () => [constants.ok, { domain: 'example.net' }]
            hmail.find_route()
            assert.equal(asked, 'example.net')
        })

        it('defers a relay with no host or path', () => {
            route_plugin = () => [constants.ok, { relay: { port: 25 } }]
            hmail.find_route()
            assert.equal(found, null)
            assert.deepEqual(failed, { temp: 'Invalid route for example.com' })
        })

        it('defers on DENYSOFT', () => {
            route_plugin = () => [constants.denysoft]
            hmail.find_route()
            assert.deepEqual(failed, { temp: 'Temporary routing error for example.com' })
        })

        it('bounces on DENY', () => {
            route_plugin = () => [constants.deny]
            hmail.find_route()
            assert.deepEqual(failed, { bounce: 'No route for example.com' })
        })
    })

    it('never skips a route relay as a local MX', async () => {
        hmail.route = { domain: 'example.com', transport: 'lmtp', relay: { host: 'localhost', port: 24 } }
        assert.equal(await hmail.is_local_mx({ exchange: '127.0.0.1', from_dns: 'localhost' }), false)
        hmail.route = { domain: 'example.com', transport: 'smtp', relay: null }
        assert.equal(await hmail.is_local_mx({ exchange: '127.0.0.1', from_dns: 'localhost' }), true)
    })

    it('found_mx speaks LMTP to every MX when the route says so', async () => {
        hmail.todo = { domain: 'example.com', notes: {}, rcpt_to: [] }
        hmail.route = { domain: 'example.com', transport: 'lmtp', relay: null }
        hmail.try_deliver = () => {}
        const mx = new net_utils.HarakaMx({ exchange: '192.0.2.1', priority: 10 })
        await hmail.found_mx([mx])
        assert.equal(mx.using_lmtp, true)
    })

    it('sort_mx orders by priority ascending', () => {
        const sorted = hmail.sort_mx([
            { exchange: 'mx2.example.com', priority: 5 },
            { exchange: 'mx1.example.com', priority: 6 },
        ])
        assert.equal(sorted[0].exchange, 'mx2.example.com')
    })

    it('sort_mx shuffles equal-priority entries', () => {
        const sorted = hmail.sort_mx([
            { exchange: 'mx2.example.com', priority: 5 },
            { exchange: 'mx1.example.com', priority: 6 },
            { exchange: 'mx3.example.com', priority: 6 },
        ])
        assert.equal(sorted[0].exchange, 'mx2.example.com')
        assert.ok(['mx1.example.com', 'mx3.example.com'].includes(sorted[1].exchange))
    })

    describe('TLS modes in an SMTP session', () => {
        const auth = `AUTH PLAIN ${Buffer.from('\0u\0p').toString('base64')}\r\n`
        let orig_release, orig_tls, orig_obtls_cfg, socket, writes, upgraded, next_mx, temp_failed, cert_ok

        beforeEach(() => {
            orig_obtls_cfg = hmail.obtls.cfg
            hmail.obtls.cfg = { redis: {} }
            orig_release = client_pool.release_client
            client_pool.release_client = () => {}
            orig_tls = obc.cfg.tls
            obc.cfg.tls = 'opportunistic'
            hmail.todo = { rcpt_to: [], mail_from: { format: () => '<>' }, domain: 'example.com' }
            hmail.try_deliver = () => next_mx++
            hmail.temp_fail = (err) => (temp_failed = err)
            hmail.logerror = () => {}
            next_mx = 0
            temp_failed = null
            writes = []
            upgraded = null
            cert_ok = true
            let encrypted = false
            socket = new EventEmitter()
            socket.writable = true
            socket.write = (line) => writes.push(line)
            socket.end = () => {}
            socket.setTimeout = () => {}
            socket.isEncrypted = () => encrypted
            socket.isSecure = () => encrypted && cert_ok
            socket.upgrade = (opts, cb) => {
                upgraded = opts
                encrypted = true
                cb(cert_ok, null, {}, {})
                socket.emit('secure')
            }
        })

        afterEach(() => {
            client_pool.release_client = orig_release
            obc.cfg.tls = orig_tls
            hmail.obtls.cfg = orig_obtls_cfg
        })

        // each reply waits for pending work, such as the TLS NO-GO lookup before STARTTLS
        const converse = async (mx, lines, tls = 'opportunistic') => {
            obc.cfg.tls = tls
            hmail.try_deliver_host_on_socket({ bind_helo: 'h', exchange: 'relay', ...mx }, '192.0.2.1', 25, socket)
            await say(socket, ...lines)
        }
        const auth_mx = { auth_user: 'u', auth_pass: 'p' }

        it('opportunistic: withholds AUTH when STARTTLS is not offered', async () => {
            await converse(auth_mx, ['220 hi', '250-relay', '250 AUTH PLAIN'])
            assert.ok(!writes.includes(auth))
            assert.equal(writes.at(-1), 'QUIT\r\n')
            assert.deepEqual(hmail.mx_errors, ['192.0.2.1:25 AUTH requires TLS'])
            assert.equal(next_mx, 1)
        })

        it('opportunistic: tries the next MX when EHLO is answered twice', async () => {
            await converse({}, ['220 hi'])
            socket.emit('line', '250 STARTTLS\r\n')
            socket.emit('line', '250 STARTTLS\r\n')
            await tick()
            assert.ok(!writes.includes('STARTTLS\r\n'))
            assert.deepEqual(hmail.mx_errors, ['192.0.2.1:25 sent a reply to no command'])
            assert.equal(next_mx, 1)
        })

        for (const tls of ['opportunistic', 'required', 'verified']) {
            it(`${tls}: tries the next MX when STARTTLS gets a 250`, async () => {
                await converse({}, ['220 hi', '250 STARTTLS', '250 STARTTLS'], tls)
                assert.ok(writes.includes('STARTTLS\r\n'))
                assert.equal(upgraded, null)
                assert.equal(next_mx, 1)
            })
        }

        it('opportunistic: sends AUTH once STARTTLS has secured the session', async () => {
            await converse(auth_mx, ['220 hi', '250-relay', '250-STARTTLS', '250 AUTH PLAIN', '220 go ahead'])
            assert.equal(writes.at(-1), 'EHLO h\r\n')
            await say(socket, '250-relay', '250 AUTH PLAIN')
            assert.equal(writes.at(-1), auth)
        })

        it('none: sends AUTH over plaintext without trying STARTTLS', async () => {
            await converse(auth_mx, ['220 hi', '250-relay', '250-STARTTLS', '250 AUTH PLAIN'], 'none')
            assert.ok(!writes.includes('STARTTLS\r\n'))
            assert.equal(writes.at(-1), auth)
        })

        it('required: tries the next MX when STARTTLS is not offered', async () => {
            await converse({}, ['220 hi', '250 relay'], 'required')
            assert.match(hmail.mx_errors.at(-1), /STARTTLS not offered, tls=required/)
            assert.equal(next_mx, 1)
            assert.equal(temp_failed, null)
        })

        it('required: upgrades without requiring a verified certificate', async () => {
            await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '220 go ahead'], 'required')
            assert.notEqual(upgraded.rejectUnauthorized, true)
        })

        it('verified: upgrades requiring a verified certificate', async () => {
            await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '220 go ahead'], 'verified')
            assert.equal(upgraded.rejectUnauthorized, true)
        })

        it('required: sends MAIL over TLS with an unverified certificate', async () => {
            cert_ok = false
            await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '220 go ahead', '250 relay'], 'required')
            assert.equal(writes.at(-1), 'MAIL FROM:<>\r\n')
            assert.equal(next_mx, 0)
        })

        for (const tls of ['required', 'verified']) {
            it(`${tls}: tries the next MX when EHLO is rejected`, async () => {
                await converse({}, ['220 hi', '502 no EHLO'], tls)
                assert.ok(!writes.includes('HELO h\r\n'))
                assert.match(hmail.mx_errors.at(-1), /EHLO rejected/)
                assert.equal(next_mx, 1)
            })
        }

        it('required: a 4xx to EHLO temp-fails without also trying the next MX', async () => {
            await converse({}, ['220 hi', '421 busy'], 'required')
            assert.equal(writes.at(-1), 'QUIT\r\n')
            assert.match(temp_failed, /Upstream error: 421/)
            assert.equal(next_mx, 0)
        })

        for (const tls of ['required', 'verified']) {
            it(`${tls}: tries the next MX when STARTTLS is rejected`, async () => {
                hmail.bounce = () => assert.fail('bounced')
                await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '554 no TLS for you'], tls)
                assert.match(hmail.mx_errors.at(-1), /STARTTLS refused \(554\)/)
                assert.equal(next_mx, 1)
            })

            it(`${tls}: tries the next MX on RFC 3207's 454 refusal`, async () => {
                await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '454 4.7.0 TLS not available'], tls)
                assert.match(hmail.mx_errors.at(-1), /STARTTLS refused \(454\)/)
                assert.equal(next_mx, 1)
                assert.equal(temp_failed, null)
            })

            it(`${tls}: a TLS handshake error doesn't mark the host non-TLS`, async () => {
                const orig_mark = hmail.obtls.mark_tls_nogo
                let marked = false
                hmail.obtls.mark_tls_nogo = async () => {
                    marked = true
                }
                try {
                    await converse({}, ['220 hi'], tls)
                    socket.emit('error', Object.assign(new Error('handshake failed'), { source: 'tls' }))
                    await tick()
                } finally {
                    hmail.obtls.mark_tls_nogo = orig_mark
                }
                assert.equal(marked, false)
                assert.equal(next_mx, 1)
            })
        }

        it('opportunistic: tries the next MX when the TLS NO-GO check fails', async () => {
            const orig = hmail.obtls.check_tls_nogo
            hmail.obtls.check_tls_nogo = async () => {
                throw new Error('boom')
            }
            try {
                await converse({}, ['220 hi', '250-relay', '250 STARTTLS'])
            } finally {
                hmail.obtls.check_tls_nogo = orig
            }
            assert.ok(!writes.includes('STARTTLS\r\n'))
            assert.equal(writes.at(-1), 'QUIT\r\n')
            assert.match(hmail.mx_errors.at(-1), /session setup failed: boom/)
            assert.equal(next_mx, 1)
        })

        it('opportunistic: tries the next MX when the connection is lost during the TLS NO-GO check', async (t) => {
            t.mock.method(hmail.obtls, 'check_tls_nogo', () => new Promise(() => {}))
            await converse({}, ['220 hi', '250 STARTTLS'])
            socket.emit('close')
            await tick()
            assert.deepEqual(hmail.mx_errors, ['192.0.2.1:25 closed connection'])
            assert.equal(next_mx, 1)
        })

        it('opportunistic: a TLS handshake error marks the host non-TLS', async () => {
            const orig_mark = hmail.obtls.mark_tls_nogo
            let marked = null
            hmail.obtls.mark_tls_nogo = async (host) => {
                marked = host
            }
            try {
                await converse({}, ['220 hi'])
                socket.emit('error', Object.assign(new Error('handshake failed'), { source: 'tls' }))
                await tick()
            } finally {
                hmail.obtls.mark_tls_nogo = orig_mark
            }
            assert.equal(marked, '192.0.2.1')
            assert.equal(next_mx, 1)
        })

        describe('a broken local TLS config', () => {
            let orig_mark, marked
            const config_error = () => Object.assign(new Error('bad ecdhCurve'), { source: 'tls_config' })

            beforeEach(() => {
                orig_mark = hmail.obtls.mark_tls_nogo
                marked = null
                hmail.obtls.mark_tls_nogo = async (host) => {
                    marked = host
                }
                hmail.logwarn = () => {}
                hmail.mxlist = []
            })

            afterEach(() => {
                hmail.obtls.mark_tls_nogo = orig_mark
            })

            it('with TLS NO-GO on, redelivers to the same MX without TLS and leaves it unmarked', async () => {
                hmail.obtls.cfg = { redis: { disable_for_failed_hosts: true } }
                const mx = { bind_helo: 'h', exchange: 'relay' }
                hmail.try_deliver_host_on_socket(mx, '192.0.2.1', 25, socket)
                socket.emit('error', config_error())
                await tick()
                assert.equal(marked, null)
                assert.equal(next_mx, 1)
                assert.equal(hmail.mxlist.length, 1)
                assert.equal(hmail.mxlist[0].exchange, 'relay')
                assert.equal(hmail.mxlist[0].without_tls, true)
                assert.equal(mx.without_tls, undefined, "the plugin's mx object is unchanged")
            })

            it('skips STARTTLS on the redelivery', async () => {
                await converse({ without_tls: true }, ['220 hi', '250-relay', '250 STARTTLS'])
                assert.ok(!writes.includes('STARTTLS\r\n'))
                assert.equal(writes.at(-1), 'MAIL FROM:<>\r\n')
            })

            it('with TLS NO-GO off, tries the next MX', async () => {
                await converse({}, ['220 hi'])
                socket.emit('error', config_error())
                await tick()
                assert.equal(marked, null)
                assert.equal(next_mx, 1)
                assert.deepEqual(hmail.mxlist, [])
            })

            for (const tls of ['required', 'verified']) {
                it(`${tls}: never falls back to plaintext`, async () => {
                    hmail.obtls.cfg = { redis: { disable_for_failed_hosts: true } }
                    await converse({}, ['220 hi'], tls)
                    socket.emit('error', config_error())
                    await tick()
                    assert.equal(marked, null)
                    assert.deepEqual(hmail.mxlist, [])
                })
            }
        })

        it('opportunistic: continues unencrypted on a 454 STARTTLS refusal', async () => {
            await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '454 4.7.0 TLS not available'])
            assert.equal(writes.at(-1), 'MAIL FROM:<>\r\n')
            assert.equal(temp_failed, null)
        })

        it('opportunistic: continues unencrypted when STARTTLS is rejected', async () => {
            hmail.bounce = () => assert.fail('bounced')
            await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '554 no TLS for you'])
            assert.equal(writes.at(-1), 'MAIL FROM:<>\r\n')
            assert.equal(next_mx, 0)
        })

        it('opportunistic: a 421 to STARTTLS ends the session', async () => {
            await converse({}, ['220 hi', '250-relay', '250 STARTTLS', '421 4.3.2 shutting down'])
            assert.ok(!writes.includes('MAIL FROM:<>\r\n'))
            assert.match(temp_failed, /Upstream error: 421/)
        })

        it('opportunistic: skips an MX with AUTH credentials after a HELO fallback', async () => {
            await converse(auth_mx, ['220 hi', '502 no EHLO', '250 relay'])
            assert.ok(!writes.includes('MAIL FROM:<>\r\n'))
            assert.deepEqual(hmail.mx_errors, ['192.0.2.1:25 AUTH requires TLS'])
            assert.equal(next_mx, 1)
        })

        it('opportunistic: sends MAIL after a HELO fallback without AUTH credentials', async () => {
            await converse({}, ['220 hi', '502 no EHLO', '250 relay'])
            assert.equal(writes.at(-1), 'MAIL FROM:<>\r\n')
        })

        it('opportunistic: falls back to HELO when EHLO is rejected', async () => {
            await converse({}, ['220 hi', '502 no EHLO'])
            assert.equal(writes.at(-1), 'HELO h\r\n')
        })
    })

    describe('hosts marked non-TLS', () => {
        let orig, result

        beforeEach(() => {
            orig = {
                release: client_pool.release_client,
                tls: obc.cfg.tls,
                cfg: hmail.obtls.cfg,
                check: hmail.obtls.check_tls_nogo,
            }
            client_pool.release_client = () => {}
            obc.cfg.tls = 'opportunistic'
            hmail.obtls.cfg = { redis: { disable_for_failed_hosts: true } }
            hmail.obtls.check_tls_nogo = async () => '2026-11-30T00:00:00Z'
            result = {}
            for (const l of ['loginfo', 'lognotice', 'logprotocol', 'logdebug', 'logdata', 'logerror']) {
                hmail[l] = () => {}
            }
            hmail.try_deliver = () => (result.next_mx = true)
            hmail.discard = () => {}
            hmail.delivered = () => (result.delivered = true)
            hmail.data_stream = () => Readable.from([])
            hmail.todo = {
                rcpt_to: [new Address('<r@example.com>')],
                mail_from: new Address('<s@example.com>'),
                domain: 'example.com',
            }
        })

        afterEach(() => {
            client_pool.release_client = orig.release
            obc.cfg.tls = orig.tls
            hmail.obtls.cfg = orig.cfg
            hmail.obtls.check_tls_nogo = orig.check
        })

        const session = (mx = {}) =>
            new Promise((resolve) => {
                const socket = new EventEmitter()
                socket.writable = true
                socket.end = () => {}
                socket.setTimeout = () => {}
                socket.write = (line) => {
                    if (line !== '.\r\n') return
                    setImmediate(async () => {
                        await say(socket, '250 queued')
                        resolve()
                    })
                }
                hmail.try_deliver_host_on_socket({ bind_helo: 'h', exchange: 'relay', ...mx }, '192.0.2.1', 25, socket)
                const replies = ['220 hi', '250-relay', '250 STARTTLS', '250 ok', '250 ok', '354 go']
                // each reply waits for the TLS NO-GO lookup and other pending work
                ;(async () => {
                    for (const line of replies) {
                        await tick()
                        socket.emit('line', `${line}\r\n`)
                    }
                    await tick()
                    if (result.next_mx) resolve()
                })()
            })

        it('delivers unencrypted to a host marked non-TLS', async () => {
            await session()
            assert.equal(result.delivered, true)
        })

        it('withholds AUTH and names no_tls_hosts as the way to allow it', async () => {
            await session({ auth_user: 'u', auth_pass: 'p' })
            assert.equal(result.next_mx, true)
            assert.match(hmail.mx_errors.at(-1), /marked non-TLS since 2026-11-30.*no_tls_hosts/)
        })
    })

    describe('get_tls_mode', () => {
        let orig_obtls_cfg, orig_tls

        beforeEach(() => {
            orig_obtls_cfg = hmail.obtls.cfg
            orig_tls = obc.cfg.tls
            obc.cfg.tls = 'opportunistic'
            hmail.obtls.cfg = { force_tls_hosts: ['1.2.3.4', 'hit.example.com'], no_tls_hosts: ['10.0.0.5'] }
            hmail.todo = { domain: 'miss.example.com' }
        })

        afterEach(() => {
            hmail.obtls.cfg = orig_obtls_cfg
            obc.cfg.tls = orig_tls
        })

        it('defaults to outbound.ini tls', () => {
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5' }), 'opportunistic')
        })

        it('force_tls_hosts matches by IP, MX name, and domain', () => {
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.4' }), 'verified')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', from_dns: 'hit.example.com' }), 'verified')
            hmail.todo = { domain: 'hit.example.com' }
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5' }), 'verified')
        })

        it('no_tls_hosts lowers to none', () => {
            assert.equal(hmail.get_tls_mode({ exchange: 'mx.example.com' }, '10.0.0.5'), 'none')
        })

        it('no_tls_hosts matches the MX hostname after DNS resolution', () => {
            hmail.obtls.cfg.no_tls_hosts.push('plain.example.com')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', from_dns: 'plain.example.com' }), 'none')
        })

        it('no_tls_hosts matches the recipient domain, but not for a server that gets a login', () => {
            hmail.obtls.cfg.no_tls_hosts.push('miss.example.com', 'relay.example.net')
            const login = { auth_user: 'u', auth_pass: 'p' }
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5' }), 'none')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', auth_user: 'u' }), 'none')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', ...login }), 'opportunistic')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', ...login, tls: 'verified' }), 'verified')
            // the server itself is listed
            assert.equal(hmail.get_tls_mode({ exchange: '10.0.0.5', ...login }), 'none')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', from_dns: 'relay.example.net', ...login }), 'none')
        })

        it('todo.force_tls raises to required', () => {
            hmail.todo = { domain: 'miss.example.com', force_tls: true }
            assert.equal(hmail.get_tls_mode({ exchange: '10.0.0.5' }), 'required')
        })

        it('force_tls_hosts wins over no_tls_hosts', () => {
            hmail.obtls.cfg.no_tls_hosts.push('1.2.3.4')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.4' }), 'verified')
        })

        it('follows outbound.ini tls', () => {
            obc.cfg.tls = 'required'
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5' }), 'required')
        })

        it('per-MX tls wins over outbound.ini tls', () => {
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', tls: 'none' }), 'none')
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', tls: 'required' }), 'required')
        })

        it('per-MX tls survives HarakaMx normalization', () => {
            const mx = new net_utils.HarakaMx({ exchange: '1.2.3.5', tls: 'required' })
            assert.equal(hmail.get_tls_mode(mx), 'required')
        })

        it('host lists still override per-MX tls', () => {
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.4', tls: 'none' }), 'verified')
            assert.equal(hmail.get_tls_mode({ exchange: '10.0.0.5', tls: 'required' }), 'none')
        })

        it('ignores an invalid per-MX tls', () => {
            assert.equal(hmail.get_tls_mode({ exchange: '1.2.3.5', tls: 'bogus' }), 'opportunistic')
        })
    })

    describe('deferred_respond delay', () => {
        let logged

        beforeEach(() => {
            logged = null
            hmail.path = 'test/queue/does-not-exist'
            hmail.temp_fail = () => {} // the constructor's async read of the missing path would re-defer
            hmail.loginfo = (m) => {
                if (m.startsWith('Temp failing')) logged = m
            }
            hmail.bounce = () => {}
        })

        const cases = [
            ['uses params.delay on cont', constants.cont, undefined, { delay: 60, err: 'x' }, 60],
            ['uses denysoft msg as seconds', constants.denysoft, '120', { delay: 60, err: 'x' }, 120],
            [
                'falls back to params.delay on non-numeric denysoft msg',
                constants.denysoft,
                'later',
                { delay: 60, err: 'x' },
                60,
            ],
            [
                'falls back to params.delay on empty denysoft msg',
                constants.denysoft,
                undefined,
                { delay: 60, err: 'x' },
                60,
            ],
            ['uses 0 when params.delay is missing', constants.cont, undefined, { err: 'x' }, 0],
            ['honors a numeric 0 denysoft msg', constants.denysoft, 0, { delay: 60, err: 'x' }, 0],
            ['clamps negative delay to 0', constants.denysoft, '-5', { delay: 60, err: 'x' }, 0],
        ]

        for (const [name, retval, msg, params, expected] of cases) {
            it(name, async () => {
                await hmail.deferred_respond(retval, msg, params)
                assert.equal(logged, `Temp failing ${hmail.filename} for ${expected} seconds: x`)
            })
        }

        it('tolerates missing params', async () => {
            await hmail.deferred_respond(constants.cont, undefined, undefined)
            assert.equal(logged, `Temp failing ${hmail.filename} for 0 seconds: undefined`)
        })
    })

    describe('deferred_respond when the queue file rename fails', () => {
        const file = '1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka'
        let bounced, released, retried

        const timers = () => queuelib.temp_fail_queue.queue.filter((timer) => timer.id === file)

        beforeEach(async (tc) => {
            bounced = released = retried = null
            const file_path = path.join(queuelib.queue_dir, file)
            fs.copyFileSync(path.join('test/queue', file), file_path)
            hmail = new Hmail(file, file_path, {})
            await onEvent(hmail, 'ready')
            hmail.logerror = () => {}
            hmail.bounce = (err) => (bounced = err)
            hmail.next_cb = () => (released = true)
            tc.mock.method(queuelib.delivery_queue, 'push', (item) => (retried = item))
        })

        afterEach(() => {
            queuelib.temp_fail_queue.queue = queuelib.temp_fail_queue.queue.filter((timer) => timer.id !== file)
            fs.rmSync(path.join(queuelib.queue_dir, file), { force: true })
        })

        it('retries later from the same file', async (tc) => {
            tc.mock.method(fs.promises, 'rename', async () => {
                throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
            })
            await hmail.deferred_respond(constants.cont, undefined, { delay: 60, err: 'x' })

            assert.equal(bounced, null)
            assert.ok(released)
            assert.ok(fs.existsSync(hmail.path))
            assert.equal(timers().length, 1)
            timers()[0].cb()
            assert.equal(retried, hmail)
        })

        it('bounces when the file is gone', async () => {
            fs.rmSync(hmail.path)
            await hmail.deferred_respond(constants.cont, undefined, { delay: 60, err: 'x' })

            assert.match(bounced, /^Error re-queueing email: .*ENOENT/)
            assert.equal(timers().length, 0)
        })
    })
    describe('LMTP per-recipient replies', () => {
        let orig_release, result

        beforeEach(() => {
            orig_release = client_pool.release_client
            client_pool.release_client = () => {}
            result = {}
            for (const l of ['loginfo', 'lognotice', 'logprotocol', 'logdebug', 'logdata', 'logerror']) {
                hmail[l] = () => {}
            }
            hmail.try_deliver = () => (result.next_mx = true)
            hmail.discard = () => {}
            hmail.delivered = (ip, port, mode, host, resp, ok) => {
                result.delivered = ok.map(String)
                hmail.delivered_respond(constants.cont)
            }
            hmail.split_to_new_recipients = async (recips, why) => {
                result[/temporarily/.test(why) ? 'deferred' : 'bounced'] = recips.map(String)
                return { temp_fail() {}, bounce() {} }
            }
            hmail.data_stream = () => Readable.from([])
        })

        afterEach(() => {
            client_pool.release_client = orig_release
        })

        // resolves once Haraka has sent the final dot and the replies are processed,
        // or has quit without sending DATA
        // then(socket) runs after the replies, e.g. to drop the connection
        const deliver = (count, replies, then = () => {}, { rcpt_replies, lmtp = true, data_reply = '354 go' } = {}) =>
            new Promise((resolve) => {
                const rcpts = Array.from({ length: count }, (_, i) => new Address(`<r${i}@example.com>`))
                hmail.todo = { rcpt_to: rcpts, mail_from: new Address('<s@example.com>'), domain: 'example.com' }
                let data_sent = false
                const socket = new EventEmitter()
                socket.writable = true
                socket.end = () => {}
                socket.setTimeout = () => {}
                socket.write = (line) => {
                    if (line === 'DATA\r\n') data_sent = true
                    if (line === 'QUIT\r\n' && !(data_sent && data_reply.startsWith('3')))
                        return setImmediate(resolve, result)
                    if (line !== '.\r\n') return
                    setImmediate(async () => {
                        for (const reply of replies) socket.emit('line', `${reply}\r\n`)
                        await tick()
                        then(socket)
                        await tick()
                        resolve(result)
                    })
                }
                const mx = { bind_helo: 'h', exchange: 'mx', using_lmtp: lmtp }
                hmail.try_deliver_host_on_socket(mx, '192.0.2.1', lmtp ? 24 : 25, socket)
                rcpt_replies ??= rcpts.map(() => '250 ok')
                say(socket, '220 hi', '250 hello', '250 ok', ...rcpt_replies, data_reply)
            })

        it('attributes a failure after a success to the right recipient', async () => {
            assert.deepEqual(await deliver(2, ['250 ok', '550 no such user']), {
                delivered: ['<r0@example.com>'],
                bounced: ['<r1@example.com>'],
            })
        })

        it('attributes a failure before a success to the right recipient', async () => {
            assert.deepEqual(await deliver(2, ['550 no such user', '250 ok']), {
                delivered: ['<r1@example.com>'],
                bounced: ['<r0@example.com>'],
            })
        })

        it('bounces once, for only the recipients whose requeue failed', async () => {
            const bounces = []
            hmail.split_to_new_recipients = () => Promise.reject(new Error('disk full'))
            hmail.bounce = (msg) => bounces.push([msg, hmail.todo.rcpt_to.map(String)])
            await deliver(3, ['250 ok', '450 later', '550 no'])
            await tick()
            assert.deepEqual(bounces, [
                ['Error splitting to new recipients: disk full; disk full', ['<r1@example.com>', '<r2@example.com>']],
            ])
        })

        it('bounces a failed requeue even when the other hand-off throws', async () => {
            const bounces = []
            hmail.split_to_new_recipients = (recips) =>
                /r1/.test(recips)
                    ? Promise.resolve({
                          temp_fail() {
                              throw new Error('boom')
                          },
                      })
                    : Promise.reject(new Error('disk full'))
            hmail.bounce = (msg) => bounces.push([msg, hmail.todo.rcpt_to.map(String)])
            await deliver(3, ['250 ok', '450 later', '550 no'])
            await tick()
            assert.deepEqual(bounces, [['Error splitting to new recipients: disk full', ['<r2@example.com>']]])
        })

        it('splits delivered, deferred, and bounced recipients', async () => {
            assert.deepEqual(await deliver(3, ['250 ok', '452 mailbox full', '550 no such user']), {
                delivered: ['<r0@example.com>'],
                deferred: ['<r1@example.com>'],
                bounced: ['<r2@example.com>'],
            })
        })

        it('does not count per-recipient replies as one oversized reply', async () => {
            const res = await deliver(101, Array(101).fill('250 ok'))
            assert.equal(res.delivered.length, 101)
            assert.equal(res.next_mx, undefined)
        })

        it('on an oversized reply, keeps earlier outcomes and defers only the rest', async () => {
            const oversized = Array.from({ length: 101 }, (_, i) => `250-junk ${i}`)
            assert.deepEqual(await deliver(4, ['250 ok', '550 no such user', ...oversized]), {
                delivered: ['<r0@example.com>'],
                bounced: ['<r1@example.com>'],
                deferred: ['<r2@example.com>', '<r3@example.com>'],
            })
        })

        it('tries the next MX on an oversized first reply', async () => {
            const oversized = Array.from({ length: 101 }, (_, i) => `250-junk ${i}`)
            assert.deepEqual(await deliver(2, oversized), { next_mx: true })
        })

        for (const [name, drop] of [
            ['closes', (socket) => socket.emit('close')],
            ['errors', (socket) => socket.emit('error', new Error('ECONNRESET'))],
        ]) {
            it(`when the connection ${name} mid-replies, keeps earlier outcomes and defers only the rest`, async () => {
                assert.deepEqual(await deliver(3, ['250 ok', '550 no such user'], drop), {
                    delivered: ['<r0@example.com>'],
                    bounced: ['<r1@example.com>'],
                    deferred: ['<r2@example.com>'],
                })
            })

            it(`tries the next MX when the connection ${name} before any reply`, async () => {
                assert.deepEqual(await deliver(2, [], drop), { next_mx: true })
            })
        }

        for (const code of ['251', '252']) {
            it(`SMTP: delivers to recipients accepted with ${code}`, async () => {
                const rcpt_replies = [`${code} will forward`, `${code} will forward`]
                assert.deepEqual(await deliver(2, ['250 queued'], undefined, { rcpt_replies, lmtp: false }), {
                    delivered: ['<r0@example.com>', '<r1@example.com>'],
                })
            })
        }

        it('SMTP: counts 250 and 251 recipients as delivered', async () => {
            const rcpt_replies = ['250 ok', '251 will forward', '550 no such user']
            assert.deepEqual(await deliver(3, ['250 queued'], undefined, { rcpt_replies, lmtp: false }), {
                delivered: ['<r0@example.com>', '<r1@example.com>'],
                bounced: ['<r2@example.com>'],
            })
        })

        it('attributes replies to recipients accepted with 251', async () => {
            const rcpt_replies = ['251 will forward', '250 ok']
            assert.deepEqual(await deliver(2, ['550 no such user', '250 ok'], undefined, { rcpt_replies }), {
                delivered: ['<r1@example.com>'],
                bounced: ['<r0@example.com>'],
            })
        })

        it('SMTP: defers a recipient refused with 552 (RFC 5321 §4.5.3.1.10)', async () => {
            const rcpt_replies = ['250 ok', '552 5.5.3 too many recipients']
            assert.deepEqual(await deliver(2, ['250 queued'], undefined, { rcpt_replies, lmtp: false }), {
                delivered: ['<r0@example.com>'],
                deferred: ['<r1@example.com>'],
            })
        })

        it('SMTP: bounces a message refused with 552 after DATA', async () => {
            hmail.bounce = () => (result.bounced_message = true)
            assert.deepEqual(await deliver(1, ['552 message too big'], undefined, { lmtp: false }), {
                bounced_message: true,
            })
        })

        it('SMTP: defers the message, and withholds its body, when DATA gets a 250', async () => {
            let body_read = false
            hmail.data_stream = () => {
                body_read = true
                return Readable.from([])
            }
            hmail.temp_fail = (err) => (result.temp_failed = err)
            assert.deepEqual(await deliver(1, [], undefined, { lmtp: false, data_reply: '250 sure' }), {
                temp_failed: 'Upstream error: 250 sure',
            })
            assert.equal(body_read, false)
        })

        it('SMTP: an unexpected reply to DATA defers with a 4.x.x DSN status', async () => {
            hmail.temp_fail = () => {}
            await deliver(1, [], undefined, { lmtp: false, data_reply: '250 2.0.0 sure' })
            const [rcpt] = hmail.todo.rcpt_to
            assert.equal(rcpt.dsn_action, 'delayed')
            assert.equal(rcpt.dsn_status, '4.5.0')
            assert.equal(rcpt.dsn_smtp_extc, '2.0.0')
        })

        for (const [name, data_reply, replies, status] of [
            ['an unexpected reply to DATA', '250 2.0.0 sure', [], '4.5.0'],
            ['a 4xx to DATA', '451 4.3.0 busy', [], '4.3.0'],
            ['a 4xx to the final dot', '354 go', ['451 4.3.0 busy'], '4.3.0'],
        ]) {
            it(`SMTP: ${name} still bounces refused recipients`, async () => {
                const rcpt_replies = ['250 ok', '550 5.1.1 no such user', '450 4.2.1 later']
                assert.deepEqual(await deliver(3, replies, undefined, { rcpt_replies, lmtp: false, data_reply }), {
                    deferred: ['<r2@example.com>', '<r0@example.com>'],
                    bounced: ['<r1@example.com>'],
                })
                assert.deepEqual(
                    hmail.todo.rcpt_to.map((rcpt) => rcpt.dsn_status),
                    [status, '5.1.1', '4.2.1'],
                )
            })
        }

        it('SMTP: a 4xx to DATA defers the whole message when nobody was refused', async () => {
            hmail.temp_fail = (err) => (result.temp_failed = err)
            assert.deepEqual(await deliver(2, [], undefined, { lmtp: false, data_reply: '451 4.3.0 busy' }), {
                temp_failed: 'Upstream error: 451 4.3.0 busy',
            })
        })

        it('on an unexpected reply code, keeps earlier outcomes and defers only the rest', async () => {
            assert.deepEqual(await deliver(3, ['250 ok', '550 no such user', '351 later']), {
                delivered: ['<r0@example.com>'],
                bounced: ['<r1@example.com>'],
                deferred: ['<r2@example.com>'],
            })
        })

        describe('after QUIT', () => {
            const quit = async (then) => {
                let socket
                const released = []
                client_pool.release_client = (s) => released.push(s)
                await deliver(1, ['250 queued'], (s) => (socket = s), { lmtp: false })
                assert.deepEqual(result.delivered, ['<r0@example.com>'])
                assert.deepEqual(released, [])
                then(socket)
                assert.deepEqual(released, [socket])
                assert.equal(result.next_mx, undefined)
            }

            for (const [name, then] of [
                ['the server answers without closing', (s) => s.emit('line', '221 bye\r\n')],
                ['the server never answers', (s) => s.emit('timeout')],
                ['the connection errors', (s) => s.emit('error', new Error('ECONNRESET'))],
                ['the connection closes', (s) => s.emit('close')],
            ]) {
                it(`releases the socket when ${name}`, () => quit(then))
            }
        })

        for (const [name, then] of [
            ['rejects the message', (s) => s.emit('line', '552 too big\r\n')],
            ['drops the connection', (s) => s.emit('close')],
        ]) {
            it(`closes the queue file when the server ${name} mid-body`, async () => {
                hmail.bounce = () => {}
                const body = new Readable({ read() {} })
                let socket
                hmail.data_stream = () => {
                    setImmediate(() => then(socket))
                    return body
                }
                const { try_deliver_host_on_socket } = hmail
                hmail.try_deliver_host_on_socket = function (mx, host, port, s) {
                    socket = s
                    return try_deliver_host_on_socket.call(this, mx, host, port, s)
                }
                deliver(1, [], undefined, { lmtp: false })
                await onEvent(body, 'close')
                assert.equal(body.destroyed, true)
            })
        }

        it('never ends a message that it could not read in full', async () => {
            const written = []
            hmail.data_stream = () =>
                new Readable({
                    read() {
                        this.destroy(new Error('EIO'))
                    },
                })
            const { try_deliver_host_on_socket } = hmail
            hmail.try_deliver_host_on_socket = function (mx, host, port, s) {
                const { write } = s
                s.write = (line) => write(written.push(line) && line)
                return try_deliver_host_on_socket.call(this, mx, host, port, s)
            }
            deliver(1, [], undefined, { lmtp: false })
            for (let i = 0; i < 20 && !result.next_mx; i++) await tick()
            assert.equal(result.next_mx, true)
            assert.equal(written.at(-1), 'DATA\r\n')
        })

        it('releases the socket when the server is gone before QUIT', async () => {
            const released = []
            client_pool.release_client = (s) => released.push(s)
            let socket
            const { try_deliver_host_on_socket } = hmail
            hmail.try_deliver_host_on_socket = function (mx, host, port, s) {
                socket = s
                s.on('line', (line) => {
                    if (line.startsWith('250 queued')) s.writable = false
                })
                return try_deliver_host_on_socket.call(this, mx, host, port, s)
            }
            await deliver(1, ['250 queued'], undefined, { lmtp: false })
            assert.deepEqual(result.delivered, ['<r0@example.com>'])
            assert.deepEqual(released, [socket])
        })

        it('delivers nobody when every recipient fails', async () => {
            assert.deepEqual(await deliver(2, ['452 mailbox full', '550 no such user']), {
                deferred: ['<r0@example.com>'],
                bounced: ['<r1@example.com>'],
            })
        })
    })
})

const TOOLONG_FIXTURE = 'test/queue/1509000000000_1509000000000_0_99999_ToLong_1_haraka'

const makeToolongFixture = () => {
    const buf = Buffer.alloc(50)
    buf.writeUInt32BE(9999, 0) // declares 9999 bytes but file has only 46 after the header
    buf.write('{"domain":"example.com"', 4)
    fs.writeFileSync(TOOLONG_FIXTURE, buf)
}

describe('outbound/hmail.HMailItem — queue file loading', () => {
    before(makeToolongFixture)

    it('loads a valid queue file', async () => {
        const h = new Hmail(
            '1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka',
            'test/queue/1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka',
            {},
        )
        await onEvent(h, 'ready')
        assert.ok(h)
    })

    it('loads a TODO with multibyte chars without error', async () => {
        const h = new Hmail('1507509981169_1507509981169_0_61403_e0Y0Ym_1_qfile', 'test/fixtures/todo_qfile.txt', {})
        await onEvent(h, 'ready')
        assert.ok(h)
    })

    it('emits error on too-short declared TODO length', async () => {
        const h = new Hmail(
            '1507509981169_1507509981169_0_61403_e0Y0Ym_1_haraka',
            'test/queue/1507509981169_1507509981169_0_61403_e0Y0Ym_1_haraka',
            {},
        )
        const err = await new Promise((resolve) => {
            h.once('ready', () => resolve(null))
            h.once('error', resolve)
        })
        assert.ok(err, 'expected an error for truncated TODO')
    })

    it('emits error on too-long declared TODO length', async () => {
        // Recreate fixture in case a prior run renamed it to the error queue
        makeToolongFixture()
        const h = new Hmail('1509000000000_1509000000000_0_99999_ToLong_1_haraka', TOOLONG_FIXTURE, {})
        const err = await new Promise((resolve) => {
            h.once('ready', () => resolve(null))
            h.once('error', resolve)
        })
        assert.ok(err, 'expected an error for oversized TODO')
    })

    it('skips zero-length file without crash', async () => {
        const h = new Hmail('1507509981169_1507509981169_0_61403_e0Y0Ym_2_zero', 'test/queue/zero-length', {})
        await new Promise((resolve) => {
            h.once('ready', resolve)
            h.once('error', resolve)
        })
        assert.ok(h)
    })

    it('releases queue slot when stat fails on exhausted-retry item (regression #3560)', async () => {
        // When fs.stat fails and num_failures already equals temp_fail_intervals.length,
        // temp_fail() calls convert_temp_failed_to_bounce() while this.todo is null.
        // That must not crash, and must call next_cb() to release the queue slot.
        // The attempts field in the filename sets num_failures at construction; the
        // increment in temp_fail() then overflows with this.todo still null.
        const attempts = obc.cfg.temp_fail_intervals.length
        const fname = `1508455115683_1508455115683_${attempts}_90253_9Q4o4V_1_haraka`
        const h = new Hmail(fname, '/nonexistent/path/that/cannot/be/stat/ed', {})
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('next_cb was never called')), 2000)
            h.next_cb = () => {
                clearTimeout(timer)
                resolve()
            }
        })
        assert.equal(h.todo, null, 'todo must remain null — file was never readable')
    })

    describe('queue file removal', () => {
        const finish = async (method, target) => {
            const errors = []
            const hmail = Object.create(Hmail.prototype)
            Object.assign(hmail, {
                path: target,
                logerror: (msg) => errors.push(msg),
                lognotice: () => {},
                next_cb: () => {},
            })
            hmail[method]()
            await new Promise((resolve) => setTimeout(resolve, 50))
            return errors
        }

        for (const method of ['discard', 'double_bounce']) {
            it(`${method} logs a queue file it cannot remove`, async () => {
                // unlink refuses a directory on every platform
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-unlink-'))
                try {
                    const errors = await finish(method, dir)
                    assert.equal(errors.length, 1)
                    assert.match(errors[0], /^Can't remove finished .*, so a restart will resend it/)
                } finally {
                    fs.rmdirSync(dir)
                }
            })

            it(`${method} is quiet when the file is already gone`, async () => {
                assert.deepEqual(await finish(method, path.join(os.tmpdir(), 'haraka-no-such-file')), [])
            })
        }
    })

    describe('split_to_new_recipients', () => {
        const qfile = '1507509981169_1507509981169_0_61403_e0Y0Ym_2_qfile'
        let h, first, created

        beforeEach(async () => {
            await fs.promises.mkdir(queuelib.queue_dir, { recursive: true })
            h = new Hmail(qfile, 'test/fixtures/todo_qfile.txt', {})
            await onEvent(h, 'ready')
            h.todo.rcpt_to.push(new Address('<second@example.com>'))
            first = h.todo.rcpt_to[0]
            created = []
        })

        afterEach(() => {
            for (const file of created) fs.rmSync(file, { force: true })
        })

        const body = (hmail) =>
            new Promise((resolve, reject) => {
                const chunks = []
                const ds = hmail.data_stream()
                ds.on('data', (c) => chunks.push(c))
                ds.on('end', () => resolve(Buffer.concat(chunks).toString()))
                ds.on('error', reject)
            })

        it('queues a copy of the message for the named recipients', async () => {
            const split = await h.split_to_new_recipients([first], 'test')
            created.push(split.path)
            assert.notEqual(split, h)
            assert.deepEqual(split.todo.rcpt_to.map(String), [String(first)])
            assert.equal(await body(split), await body(h))
        })

        it('keeps the arrival time and the number of failures', async () => {
            h.num_failures = 3
            const split = await h.split_to_new_recipients([first], 'test')
            created.push(split.path)
            assert.equal(split.num_failures, 3)
            const { arrival, attempts } = outbound.qfile.parts(split.filename)
            assert.equal(arrival, 1507509981169)
            assert.equal(attempts, 3)
        })

        it('keeps the reply to each recipient for the bounce', async () => {
            Object.assign(first, {
                reason: '550 5.1.1 User unknown',
                dsn_action: 'failed',
                dsn_status: '5.1.1',
                dsn_smtp_code: 550,
                dsn_smtp_extc: '5.1.1',
                dsn_smtp_response: 'User unknown',
            })
            const split = await h.split_to_new_recipients([first], 'test')
            created.push(split.path)
            const bounce = (
                await split.populate_bounce_message(new Address('<>'), first, 'Some recipients failed', [])
            ).join('')
            assert.match(bounce, /^Action: failed\r$/m)
            assert.match(bounce, /^Status: 5\.1\.1\r$/m)
            assert.match(bounce, /550 5\.1\.1 User unknown/)
        })

        it('starts an attempt without the replies of the one before', (tc) => {
            Object.assign(first, { reason: '450 greylisted', dsn_smtp_code: '450', dsn_remote_mta: 'mx.example.com' })
            tc.mock.method(plugins, 'run_hooks', () => {})
            h._send()
            h.extend_rcpt_with_dsn(first, { code: 550, msg: 'No Such Domain', cls: 5, sub: 1, det: 2 })
            const bounce = h
                .populate_bounce_message_with_headers(new Address('<>'), first, 'No Such Domain', new Header())
                .join('')
            assert.match(bounce, /^Status: 5\.1\.2/m)
            assert.doesNotMatch(bounce, /greylisted|Diagnostic-Code|Remote-MTA/)
        })

        it('reports the 5xx that refused the whole message as the reason for each recipient', async () => {
            first.reason = '450 greylisted'
            const socket = new EventEmitter()
            Object.assign(socket, { writable: true, write() {}, destroy() {}, end() {}, setTimeout() {}, name: 'mock' })
            h.bounce = () => {}
            h.try_deliver_host_on_socket({ exchange: 'mx.example.com', bind_helo: 'me' }, 'mx.example.com', 25, socket)
            await say(socket, '220 hi', '250 mx', '550 5.7.1 blocked')
            for (const rcpt of h.todo.rcpt_to) assert.equal(rcpt.reason, '550 5.7.1 blocked')
        })

        it('keeps the reply to a refused recipient when the message is refused later', async () => {
            const socket = new EventEmitter()
            Object.assign(socket, { writable: true, write() {}, destroy() {}, end() {}, setTimeout() {}, name: 'mock' })
            h.bounce = () => {}
            h.try_deliver_host_on_socket({ exchange: 'mx.example.com', bind_helo: 'me' }, 'mx.example.com', 25, socket)
            const lines = ['220 hi', '250 mx', '250 ok', '550 5.1.1 User unknown', '250 ok', '554 5.7.1 Spam']
            await say(socket, ...lines)
            assert.deepEqual(
                h.todo.rcpt_to.map((r) => [r.reason, r.dsn_status]),
                [
                    ['550 5.1.1 User unknown', '5.1.1'],
                    ['554 5.7.1 Spam', '5.7.1'],
                ],
            )
        })

        it('rejects, and removes its temp file, when the message cannot be read', async () => {
            const before = fs.readdirSync(queuelib.queue_dir)
            h.data_stream = () => {
                throw new Error('queue file gone')
            }
            await assert.rejects(h.split_to_new_recipients([first], 'test'), /queue file gone/)
            assert.deepEqual(fs.readdirSync(queuelib.queue_dir), before)
        })

        it('rejects, and removes its temp file, when the queue file cannot be renamed', async () => {
            const before = fs.readdirSync(queuelib.queue_dir)
            const orig = fs.promises.rename
            fs.promises.rename = async () => {
                throw new Error('EXDEV')
            }
            try {
                await assert.rejects(h.split_to_new_recipients([first], 'test'), /EXDEV/)
            } finally {
                fs.promises.rename = orig
            }
            assert.deepEqual(fs.readdirSync(queuelib.queue_dir), before)
        })

        it('rejects, leaving the new queue file quarantined, when it cannot be loaded', async () => {
            const before = new Set(fs.readdirSync(queuelib.queue_dir))
            h.data_stream = () => Readable.from([Buffer.from('not a queue file')])
            const orig = outbound.build_todo
            outbound.build_todo = async () => {}
            try {
                await assert.rejects(h.split_to_new_recipients([first], 'test'), /loading /)
            } finally {
                outbound.build_todo = orig
            }
            const added = fs.readdirSync(queuelib.queue_dir).filter((f) => !before.has(f))
            created.push(...added.map((f) => path.join(queuelib.queue_dir, f)))
            assert.equal(added.length, 1)
            assert.match(added[0], /^error\./)
        })

        for (const [step, method] of [
            ['stat', (tc, fail) => tc.mock.method(fs.promises, 'stat', fail)],
            ['read', (tc, fail) => tc.mock.method(Hmail.prototype, '_stream_bytes_from', fail)],
        ]) {
            const failWith = (tc, code) =>
                method(tc, async () => {
                    throw Object.assign(new Error(`${code}: ${step}`), { code })
                })

            it(`queues the copy when its ${step} fails with a transient error`, async (tc) => {
                const mocked = failWith(tc, 'EMFILE')
                const split = await h.split_to_new_recipients([first], 'test')
                created.push(split.path)
                mocked.mock.restore()

                const loaded = new Hmail(split.filename, split.path, {})
                await onEvent(loaded, 'ready')
                assert.deepEqual(split.todo.rcpt_to.map(String), [String(first)])
                assert.equal(JSON.stringify(split.todo), JSON.stringify(loaded.todo))
                assert.equal(split.data_start, loaded.data_start)
                assert.equal(split.file_size, loaded.file_size)
                assert.equal(await body(split), await body(h))
            })

            it(`rejects when the copy is gone at its ${step}`, async (tc) => {
                const before = new Set(fs.readdirSync(queuelib.queue_dir))
                failWith(tc, 'ENOENT')
                await assert.rejects(h.split_to_new_recipients([first], 'test'), /loading .*ENOENT/)
                const added = fs.readdirSync(queuelib.queue_dir).filter((f) => !before.has(f))
                created.push(...added.map((f) => path.join(queuelib.queue_dir, f)))
            })
        }

        for (const [code, sent] of [
            ['EMFILE', true],
            ['ENOENT', false],
        ]) {
            it(`${sent ? 'sends' : 'does not send'} a bounce when reading the message fails with ${code}`, async (tc) => {
                h.data_stream = () =>
                    new Readable({
                        read() {
                            this.destroy(Object.assign(new Error(`${code}: read`), { code }))
                        },
                    })
                h.bounce_error = new Error('550 no such user')
                const outcome = await new Promise((resolve) => {
                    tc.mock.method(outbound, 'send_email', (from, to, contents) => resolve(contents))
                    h.double_bounce = () => resolve(null)
                    h.bounce_respond(constants.cont)
                })
                if (sent) assert.match(outcome, /^Final-Recipient: rfc822;/m)
                else assert.equal(outcome, null)
            })
        }

        for (const [verdict, sent] of [
            ['denysoft', true],
            ['deny', false],
            ['ok', false],
        ]) {
            it(`${sent ? 'sends' : 'suppresses'} the bounce when a bounce hook answers ${verdict}`, async (tc) => {
                h.bounce_error = new Error('550 no such user')
                const outcome = await new Promise((resolve) => {
                    tc.mock.method(outbound, 'send_email', () => resolve('sent'))
                    h.discard = () => resolve('suppressed')
                    h.bounce_respond(constants[verdict])
                })
                assert.equal(outcome, sent ? 'sent' : 'suppressed')
            })
        }

        for (const [intervals, delay] of [
            [[60, 120], 120],
            [[], 300],
        ]) {
            it(`keeps the message when its bounce cannot be queued, intervals=[${intervals}]`, async (tc) => {
                tc.mock.property(obc.cfg, 'temp_fail_intervals', intervals)
                tc.mock.method(outbound, 'process_delivery', async () => {
                    throw new Error('ENOSPC')
                })
                h = await h.split_to_new_recipients([first], 'test')
                h.num_failures = 5
                h.bounce_error = new Error('550 no such user')
                const retry = await new Promise((resolve) => {
                    tc.mock.method(queuelib.temp_fail_queue, 'add', (file, ms) => resolve({ file, ms }))
                    h.bounce_respond(constants.cont)
                })
                created.push(h.path)
                assert.deepEqual(retry, { file: h.filename, ms: delay * 1000 })
                const reloaded = new Hmail(h.filename, h.path, {})
                await onEvent(reloaded, 'ready')
                assert.deepEqual(reloaded.todo.rcpt_to.map(String), h.todo.rcpt_to.map(String))
                assert.equal(await body(reloaded), await body(h))
            })
        }

        it('saves only the recipients it still has to answer for', async () => {
            h = await h.split_to_new_recipients([first], 'test')
            created.push(h.path)
            const second = new Address('<second@example.com>')
            h.todo.rcpt_to = [second]
            const before = await body(h)
            await h.save_todo()
            const reloaded = new Hmail(h.filename, h.path, {})
            await onEvent(reloaded, 'ready')
            assert.deepEqual(reloaded.todo.rcpt_to.map(String), [String(second)])
            assert.equal(await body(reloaded), before)

            h.todo.notes.set('grown', 'x'.repeat(h.data_start))
            await assert.rejects(h.save_todo(), /has grown/)
        })

        it('rejects when the queue file cannot be written', async () => {
            const orig = queuelib.queue_dir
            queuelib.queue_dir = path.resolve('test', 'no-such-queue-dir')
            try {
                await assert.rejects(h.split_to_new_recipients([first], 'test'), /ENOENT/)
            } finally {
                queuelib.queue_dir = orig
            }
        })

        it('split_failed bounces once, for only the recipients it could not requeue', () => {
            const second = h.todo.rcpt_to[1]
            const third = new Address('<third@example.com>')
            h.todo.rcpt_to.push(third)
            const bounced = []
            h.bounce = (msg) => bounced.push(msg)
            h.logerror = () => {}
            h.split_failed([
                { err: new Error('disk full'), recipients: [second] },
                { err: new Error('disk full'), recipients: [third] },
            ])
            assert.deepEqual(bounced, ['Error splitting to new recipients: disk full; disk full'])
            assert.deepEqual(h.todo.rcpt_to, [second, third])
            for (const rcpt of h.todo.rcpt_to) assert.match(rcpt.dsn_msg, /disk full/)
            assert.equal(first.dsn_msg, undefined)
        })
    })

    it('lifecycle: reads and writes a queue file', async () => {
        const h = new Hmail('1507509981169_1507509981169_0_61403_e0Y0Ym_2_qfile', 'test/fixtures/todo_qfile.txt', {})

        await onEvent(h, 'ready')

        const tmpdir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'haraka-hmail-'))
        const tmpfile = path.join(tmpdir, 'delete-me')
        const ws = new fs.WriteStream(tmpfile)

        await outbound.build_todo(h.todo, ws)
        await new Promise((resolve, reject) => {
            h.data_stream().pipe(ws)
            ws.on('close', resolve)
            ws.on('error', reject)
        })

        assert.equal(fs.statSync(tmpfile).size, 4204)
        fs.rmSync(tmpdir, { recursive: true })
    })
})
