import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { Duplex } from 'node:stream'

import config from '@haraka/config'
import * as constants from '@haraka/constants'
import DSN from '@haraka/dsn'
import { Address } from '@haraka/email-address'
import { Header } from '@haraka/email-message'
import * as net_utils from '@haraka/net-utils'

import connection from '../connection.js'
import Server from '../server.js'
import transaction from '../transaction.js'
import ResultStore from '@haraka/results'
import plugins from '../plugins.js'
import outbound from '../outbound/index.js'
import logger from '../logger.js'

const t = {}

// Expose SMTP result constants as globals (DENY, DENYSOFT, etc.)
constants.import(global)

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeClient(opts = {}) {
    return {
        remotePort: opts.remotePort ?? null,
        remoteAddress: opts.remoteAddress ?? null,
        localPort: opts.localPort ?? null,
        localAddress: opts.localAddress ?? null,
        destroy: () => {},
        pause: () => {},
        resume: () => {},
    }
}

function makeServer(ip = null) {
    return {
        ip_address: ip,
        address() {
            return this.ip_address
        },
    }
}

const setUp = () => {
    t.connection = connection.createConnection(makeClient(), makeServer(), Server.cfg)
}

// Captures what a connection answers, and which hooks it runs, without running them.
function recordVerdicts(tc, conn = t.connection) {
    const seen = { replies: [], codes: [], disconnect: 0, reset: 0, hooks: [], params: [] }
    conn.respond = (code, msg, cb) => {
        seen.codes.push(Number(code))
        seen.replies.push(msg)
        cb?.()
    }
    conn.disconnect = () => seen.disconnect++
    conn.reset_transaction = (cb) => {
        seen.reset++
        cb?.()
    }
    conn.resume = () => {}
    tc.mock.method(plugins, 'run_hooks', (hook, _conn, params) => {
        seen.hooks.push(hook)
        seen.params.push(params)
    })
    return seen
}

function withTransaction(conn = t.connection) {
    conn.transaction = transaction.createTransaction('txn-1', connection.cfg)
    conn.transaction.results = new ResultStore(conn)
    conn.transaction.mail_from = new Address('<from@example.com>')
    conn.transaction.rcpt_to = [new Address('<to@example.com>')]
    return conn.transaction
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('connection', () => {
    describe('initial properties', () => {
        beforeEach(setUp)

        it('remote object defaults', () => {
            assert.deepEqual(t.connection.remote, {
                ip: null,
                port: null,
                host: null,
                info: null,
                closed: false,
                is_private: false,
                is_local: false,
                every_hop_local: null,
            })
        })

        it('local object defaults', () => {
            assert.equal(t.connection.local.ip, null)
            assert.equal(t.connection.local.port, null)
            assert.ok(t.connection.local.host, 'local.host is set')
        })

        it('tls object defaults', () => {
            assert.deepEqual(t.connection.tls, {
                enabled: false,
                advertised: false,
                verified: false,
                cipher: {},
            })
        })

        it('hello object defaults', () => {
            assert.equal(t.connection.hello.host, null)
            assert.equal(t.connection.hello.verb, null)
        })

        it('proxy object defaults', () => {
            assert.equal(t.connection.proxy.allowed, false)
            assert.equal(t.connection.proxy.applied, false)
            assert.equal(t.connection.proxy.ip, null)
            assert.equal(t.connection.proxy.type, null)
            assert.equal(t.connection.proxy.timer, null)
        })

        it('notes object exists', () => {
            assert.ok(t.connection.notes, 'notes is set')
            assert.equal(typeof t.connection.notes, 'object')
        })

        it('transaction is null', () => {
            assert.equal(t.connection.transaction, null)
        })

        it('capabilities is null', () => {
            assert.equal(t.connection.capabilities, null)
        })

        it('remote.is_private and remote.is_local default to false', () => {
            assert.equal(t.connection.remote.is_private, false)
            assert.equal(t.connection.remote.is_local, false)
        })
    })

    describe('private IP connection', () => {
        beforeEach(() => {
            t.connection = connection.createConnection(
                makeClient({
                    remotePort: 2525,
                    remoteAddress: '172.16.15.1',
                    localPort: 25,
                    localAddress: '172.16.15.254',
                }),
                makeServer('172.16.15.254'),
                Server.cfg,
            )
        })

        it('remote.is_private is true', () => {
            assert.equal(t.connection.remote.is_private, true)
        })

        it('remote.is_local is false', () => {
            assert.equal(t.connection.remote.is_local, false)
        })

        it('remote.port is set', () => {
            assert.equal(t.connection.remote.port, 2525)
        })
    })

    describe('link-local IPv6 connection with a scoped address', () => {
        beforeEach(() => {
            t.connection = connection.createConnection(
                makeClient({
                    remotePort: 2525,
                    remoteAddress: 'fe80::2%br-14220a73fd79',
                    localPort: 25,
                    localAddress: 'fe80::1%br-14220a73fd79',
                }),
                makeServer({ address: '::', port: 25 }),
                Server.cfg,
            )
        })

        it('remote.ip drops the zone ID', () => {
            assert.equal(t.connection.remote.ip, 'fe80::2')
        })

        it('local.ip drops the zone ID', () => {
            assert.equal(t.connection.local.ip, 'fe80::1')
        })
    })

    describe('loopback connection', () => {
        beforeEach(() => {
            t.connection = connection.createConnection(
                makeClient({ remotePort: 2525, remoteAddress: '127.0.0.2', localPort: 25, localAddress: '172.0.0.1' }),
                makeServer('127.0.0.1'),
                Server.cfg,
            )
        })

        it('remote.is_private is true', () => {
            assert.equal(t.connection.remote.is_private, true)
        })

        it('remote.is_local is true', () => {
            assert.equal(t.connection.remote.is_local, true)
        })
    })

    describe('unix socket connection', () => {
        beforeEach(() => {
            t.connection = connection.createConnection(makeClient(), makeServer('/run/smtp.sock'), Server.cfg)
        })

        it('is kept, as a loopback client', () => {
            assert.equal(t.connection.remote.ip, '127.0.0.1')
            assert.equal(t.connection.local.ip, '127.0.0.1')
            assert.equal(t.connection.remote.is_local, true)
        })
    })

    describe('remote.every_hop_local', () => {
        const connect = (remoteAddress) =>
            connection.createConnection(
                makeClient({ remotePort: 2525, remoteAddress, localPort: 25, localAddress: '127.0.0.1' }),
                makeServer('127.0.0.1'),
                Server.cfg,
            )

        it('is true for a loopback peer', () => {
            assert.equal(connect('127.0.0.1').remote.every_hop_local, true)
        })

        it('is false for a remote peer', () => {
            assert.equal(connect('203.0.113.5').remote.every_hop_local, false)
        })

        it('is false when a remote relay vouches for a loopback client', () => {
            const conn = connect('203.0.113.5')
            conn.set('remote.ip', '127.0.0.1')
            assert.equal(conn.remote.is_local, true)
            assert.equal(conn.remote.every_hop_local, false)
        })

        it('is false when a loopback relay vouches for a remote client', () => {
            const conn = connect('127.0.0.1')
            conn.set('remote.ip', '203.0.113.5')
            assert.equal(conn.remote.every_hop_local, false)
        })

        it('stays false once any hop was remote', () => {
            const conn = connect('127.0.0.1')
            conn.set('remote.ip', '203.0.113.5')
            conn.set('remote.ip', '127.0.0.1')
            assert.equal(conn.remote.every_hop_local, false)
        })

        it('INTERNALCMD is refused when a remote relay vouches for a loopback client', () => {
            const conn = connect('203.0.113.5')
            conn.set('remote.ip', '127.0.0.1')
            const responses = []
            conn.respond = (code, msg) => responses.push([code, msg])
            conn.cmd_internalcmd('gracefulShutdown')
            assert.deepEqual(responses, [[501, 'INTERNALCMD not allowed remotely']])
        })
    })

    describe('get_remote', () => {
        beforeEach(setUp)

        it('formats host and IP', () => {
            t.connection.remote.host = 'a.host.tld'
            t.connection.remote.ip = '172.16.199.198'
            assert.equal(t.connection.get_remote('host'), 'a.host.tld [172.16.199.198]')
        })

        it('falls back to bracketed IP when no host', () => {
            t.connection.remote.ip = '172.16.199.198'
            assert.equal(t.connection.get_remote('host'), '[172.16.199.198]')
        })

        it('DNSERROR suppresses hostname', () => {
            t.connection.remote.host = 'DNSERROR'
            t.connection.remote.ip = '172.16.199.198'
            assert.equal(t.connection.get_remote('host'), '[172.16.199.198]')
        })

        it('NXDOMAIN suppresses hostname', () => {
            t.connection.remote.host = 'NXDOMAIN'
            t.connection.remote.ip = '172.16.199.198'
            assert.equal(t.connection.get_remote('host'), '[172.16.199.198]')
        })

        for (const [code, host] of [
            ['ENOTFOUND', 'NXDOMAIN'],
            [undefined, 'DNSERROR'],
        ]) {
            it(`records rDNS error ${code ?? '(no code)'} as ${host}`, () => {
                const originalRunHooks = plugins.run_hooks
                plugins.run_hooks = () => {}
                try {
                    t.connection.rdns_response(Object.assign(new Error('rDNS failed'), { code }), [])
                } finally {
                    plugins.run_hooks = originalRunHooks
                }
                assert.equal(t.connection.remote.host, host)
            })
        }
    })

    describe('local.info', () => {
        beforeEach(setUp)

        it('contains Haraka/version', () => {
            assert.match(t.connection.local.info, /Haraka\/\d+\.\d+/)
        })

        it('does not read the version per connection', (tc) => {
            const pkg = path.resolve(import.meta.dirname, '..', 'package.json')
            const readFileSync = tc.mock.method(fs, 'readFileSync')
            connection.createConnection(makeClient(), makeServer(), Server.cfg)
            const reads = readFileSync.mock.calls.filter((c) => path.resolve(String(c.arguments[0])) === pkg)
            assert.equal(reads.length, 0)
        })
    })

    describe('get_capabilities', () => {
        beforeEach(setUp)

        it('returns empty array by default', () => {
            assert.deepEqual(t.connection.get_capabilities(), [])
        })
    })

    describe('relaying', () => {
        beforeEach(setUp)

        it('defaults to false', () => {
            assert.equal(t.connection.relaying, false)
        })

        it('set() and get() round-trip on connection', () => {
            t.connection.set('relaying', 'crocodiles')
            assert.equal(t.connection.get('relaying'), 'crocodiles')
            assert.equal(t.connection.relaying, 'crocodiles')
            assert.equal(t.connection._relaying, 'crocodiles')
        })

        it('direct assignment round-trips', () => {
            t.connection.relaying = 'alligators'
            assert.equal(t.connection.get('relaying'), 'alligators')
            assert.equal(t.connection._relaying, 'alligators')
        })

        it('set() with a transaction updates txn, not connection', () => {
            t.connection.transaction = {}
            t.connection.set('relaying', 'txn-only')
            assert.equal(t.connection.get('relaying'), 'txn-only')
            assert.equal(t.connection._relaying, false)
            assert.equal(t.connection.transaction._relaying, 'txn-only')
        })
    })

    describe('get / set', () => {
        beforeEach(setUp)

        it('sets and gets a single-level property', () => {
            t.connection.set('encoding', true)
            assert.ok(t.connection.encoding)
            assert.ok(t.connection.get('encoding'))
        })

        it('sets and gets a two-level property', () => {
            t.connection.set('local.host', 'test')
            assert.equal(t.connection.local.host, 'test')
            assert.equal(t.connection.get('local.host'), 'test')
        })

        it('sets and gets a three-level property', () => {
            t.connection.set('some.fine.example', true)
            assert.ok(t.connection.some.fine.example)
            assert.ok(t.connection.get('some.fine.example'))
        })

        it('sets hello.verb via set()', () => {
            t.connection.set('hello', 'verb', 'EHLO')
            assert.equal(t.connection.hello.verb, 'EHLO')
        })

        it('sets proxy fields via set()', () => {
            t.connection.set('proxy', 'ip', '172.16.15.1')
            t.connection.set('proxy', 'type', 'haproxy')
            t.connection.set('proxy', 'allowed', true)
            assert.equal(t.connection.proxy.ip, '172.16.15.1')
            assert.equal(t.connection.proxy.type, 'haproxy')
            assert.equal(t.connection.proxy.allowed, true)
        })

        it('has normalised connection properties after set()', () => {
            t.connection.set('remote', 'ip', '172.16.15.1')
            t.connection.set('hello', 'verb', 'EHLO')
            t.connection.set('tls', 'enabled', true)
            assert.equal(t.connection.remote.ip, '172.16.15.1')
            assert.equal(t.connection.remote.port, null)
            assert.equal(t.connection.hello.verb, 'EHLO')
            assert.equal(t.connection.hello.host, null)
            assert.equal(t.connection.tls.enabled, true)
        })
    })

    describe('queue_msg', () => {
        beforeEach(setUp)

        it('returns supplied message when given', () => {
            assert.equal(t.connection.queue_msg(1, 'test message'), 'test message')
        })

        it('returns default DENY message', () => {
            assert.equal(t.connection.queue_msg(DENY), 'Message denied')
            assert.equal(t.connection.queue_msg(DENYDISCONNECT), 'Message denied')
        })

        it('returns default DENYSOFT message', () => {
            assert.equal(t.connection.queue_msg(DENYSOFT), 'Message denied temporarily')
            assert.equal(t.connection.queue_msg(DENYSOFTDISCONNECT), 'Message denied temporarily')
        })

        it('returns empty string for unrecognised code', () => {
            assert.equal(t.connection.queue_msg('hello'), '')
        })
    })

    describe('respond', () => {
        beforeEach(setUp)

        it('returns undefined when disconnected', () => {
            t.connection.state = constants.connection.state.DISCONNECTED
            assert.equal(t.connection.respond(200, 'your lucky day'), undefined)
            assert.equal(t.connection.respond(550, 'you are jacked'), undefined)
        })

        it('ignores late responses while disconnecting', () => {
            const conn = t.connection
            const { CMD, DISCONNECTING } = constants.connection.state
            let writes = 0
            let callback_calls = 0
            conn.state = DISCONNECTING
            conn.client.write = (buf) => {
                writes += buf.length
            }
            assert.equal(
                conn.respond(250, 'late response', () => callback_calls++),
                undefined,
            )
            assert.equal(conn.state, DISCONNECTING)
            assert.equal(writes, 0)
            assert.equal(callback_calls, 1)
            conn.state = CMD
        })

        it('formats a simple 200 response', () => {
            assert.equal(t.connection.respond(200, 'you may pass Go'), '200 you may pass Go\r\n')
        })

        it('formats a DSN 200 response', () => {
            assert.equal(t.connection.respond(200, DSN.create(200, 'you may pass Go')), '200 2.0.0 you may pass Go\r\n')
        })

        it('DSN overrides response code', () => {
            assert.equal(
                t.connection.respond(450, DSN.create(550, 'This domain is not in use')),
                '550 5.0.0 This domain is not in use\r\n',
            )
        })

        it('DSN addr_bad_dest_system (5.1.2)', () => {
            assert.equal(
                t.connection.respond(550, DSN.addr_bad_dest_system('Domain not in use', 550)),
                '550 5.1.2 Domain not in use\r\n',
            )
        })

        it('sends the bare code when the message is blank (RFC 5321 §4.2)', () => {
            for (const blank of ['', ' ', '\n', [], ['', ' ']]) {
                assert.equal(t.connection.respond(250, blank), '250\r\n', JSON.stringify(blank))
            }
        })

        it('keeps the uuid on a blank rejection', () => {
            const saved = connection.cfg.uuid.deny_chars
            connection.cfg.uuid.deny_chars = 6
            try {
                assert.match(t.connection.respond(550, ' '), /^550 \[\w{6}@[^\]]+\]\r\n$/)
            } finally {
                connection.cfg.uuid.deny_chars = saved
            }
        })

        it('puts the uuid after an enhanced status code (RFC 2034 §4)', () => {
            const saved = connection.cfg.uuid.deny_chars
            connection.cfg.uuid.deny_chars = 6
            const tag = String.raw`\[\w{6}@[^\]]+\]`
            try {
                assert.match(
                    t.connection.respond(530, '5.7.0 Authentication required'),
                    new RegExp(`^530 5\\.7\\.0 ${tag} Authentication required\r\n$`),
                )
                assert.match(
                    t.connection.respond(550, DSN.addr_bad_dest_system('Domain not in use', 550)),
                    new RegExp(`^550 5\\.1\\.2 ${tag} Domain not in use\r\n$`),
                )
                assert.match(
                    t.connection.respond(550, ['5.1.1 first', '5.1.1 second']),
                    new RegExp(`^550-5\\.1\\.1 ${tag} first\r\n550 5\\.1\\.1 ${tag} second\r\n$`),
                )
                assert.match(t.connection.respond(550, '5.7.1'), new RegExp(`^550 5\\.7\\.1 ${tag}\r\n$`))
                assert.match(t.connection.respond(550, 'no way'), new RegExp(`^550 ${tag} no way\r\n$`))
            } finally {
                connection.cfg.uuid.deny_chars = saved
            }
        })

        it('formats multi-line response from array', () => {
            const resp = t.connection.respond(250, ['Hello', 'World'])
            assert.ok(resp.includes('250-Hello\r\n'), 'first line uses dash')
            assert.ok(resp.includes('250 World\r\n'), 'last line uses space')
        })

        it('formats multi-line response from newline-separated string', () => {
            const resp = t.connection.respond(250, 'Hello\nWorld')
            assert.ok(resp.includes('250-Hello\r\n'), 'first line uses dash')
            assert.ok(resp.includes('250 World\r\n'), 'last line uses space')
        })

        it('last_response is updated when client has a write method', () => {
            // When client.write is defined, respond() writes to the socket and
            // stores the formatted buffer in last_response.
            let written = ''
            t.connection.client.write = (buf) => {
                written += buf
            }
            t.connection.respond(250, 'OK')
            assert.ok(written.includes('250 OK'), 'data written to socket')
            assert.ok(t.connection.last_response.includes('250 OK'), 'last_response updated')
        })

        it('an empty AUTH challenge is "334" SP (RFC 4954 §4)', () => {
            assert.equal(t.connection.respond(334, ''), '334 \r\n')
            assert.equal(t.connection.respond(334, ' '), '334 \r\n')
        })
    })

    describe('pause and resume', () => {
        beforeEach(setUp)

        it('restores previous state when still paused at resume', () => {
            t.connection.state = constants.connection.state.PAUSE_SMTP
            t.connection.pause()
            t.connection.resume()
            assert.equal(t.connection.state, constants.connection.state.PAUSE_SMTP)
        })

        it('does not overwrite state changed while paused', () => {
            t.connection.state = constants.connection.state.PAUSE_SMTP
            t.connection.pause()
            t.connection.state = constants.connection.state.CMD
            t.connection.resume()
            assert.equal(t.connection.state, constants.connection.state.CMD)
        })
    })

    describe('RFC 5321 reply codes', () => {
        let codes
        let disconnected

        beforeEach(() => {
            setUp()
            codes = []
            disconnected = 0
            const conn = t.connection
            conn.respond = (code, msg, cb) => {
                codes.push(Number(code))
                if (cb) cb()
            }
            conn.disconnect = () => disconnected++
            conn.reset_transaction = (cb) => cb?.()
        })

        it('421 to an overlong command line, which closes the session (§3.8)', () => {
            const conn = t.connection
            conn.state = constants.connection.state.CMD
            conn.current_data = Buffer.from(`MAIL FROM:<${'a'.repeat(600)}`)
            conn._process_data()
            assert.deepEqual(codes, [421])
            assert.equal(disconnected, 1)
        })

        it('214 to HELP (§4.1.1.8)', () => {
            t.connection.cmd_help()
            assert.deepEqual(codes, [214])
        })

        it('502 to EXPN, 500 to an unknown command (§3.5.2)', () => {
            t.connection.current_line = 'EXPN staff'
            t.connection.unrecognized_command_respond(constants.cont)
            t.connection.current_line = 'BOGUS'
            t.connection.unrecognized_command_respond(constants.cont)
            assert.deepEqual(codes, [502, 500])
        })

        it('504 to an AUTH mechanism no plugin handled (RFC 4954 §4)', () => {
            const reply = (line, retval = constants.cont) => {
                t.connection.current_line = line
                t.connection.unrecognized_command_respond(retval)
            }
            reply('AUTH FOO') // AUTH was not offered
            t.connection.notes.allowed_auth_methods = ['PLAIN']
            reply('AUTH FOO')
            reply('auth foo bar')
            reply('AUTH')
            reply('AUTHFOO')
            reply('AUTH PLAIN abc') // offered, but the plugin threw
            assert.deepEqual(codes, [500, 504, 504, 500, 500, 500])
        })

        it('501 to VRFY with no argument; hooks get the argument (§4.1.1.6)', () => {
            const orig = plugins.run_hooks
            const hooked = []
            plugins.run_hooks = (hook, conn, params) => hooked.push([hook, params])
            try {
                t.connection.cmd_vrfy('')
                t.connection.cmd_vrfy('user@example.com')
            } finally {
                plugins.run_hooks = orig
            }
            assert.deepEqual(codes, [501])
            assert.deepEqual(hooked, [['vrfy', ['user@example.com']]])
        })

        it('552 to a message over the size limit (RFC 1870 §6.1)', () => {
            const conn = t.connection
            const saved = connection.cfg.max.bytes
            connection.cfg.max.bytes = 1000
            try {
                conn.hello = { host: 'client.example', verb: 'EHLO' }
                conn.esmtp = true
                conn.capabilities = ['mx.example Hello', 'SIZE 1000']
                conn.cmd_mail('FROM:<a@example.com> SIZE=2000')
            } finally {
                connection.cfg.max.bytes = saved
            }
            withTransaction()
            conn.max_data_exceeded_respond(constants.cont)
            assert.deepEqual(codes, [552, 552])
        })

        it('421 when a plugin defers and disconnects (§3.8)', () => {
            const conn = t.connection
            conn.hello = { host: 'client.example', verb: 'EHLO' }
            withTransaction()
            for (const method of [
                'helo_respond',
                'ehlo_respond',
                'vrfy_respond',
                'mail_respond',
                'rcpt_respond',
                'data_respond',
            ]) {
                conn[method](constants.denysoftdisconnect, 'try later')
            }
            assert.deepEqual(codes, [421, 421, 421, 421, 421, 421])
        })

        it('503 to commands after a 554 greeting, until QUIT (§3.1)', () => {
            const conn = t.connection
            conn.loop_respond(554, 'Denied')
            conn.process_line(Buffer.from('MAIL FROM:<a@example.com>\r\n'))
            conn.loop_respond(421, 'Come back later')
            conn.process_line(Buffer.from('MAIL FROM:<a@example.com>\r\n'))
            assert.deepEqual(codes, [554, 503, 421, 421])
        })
    })

    describe('loop_respond', () => {
        beforeEach(setUp)

        it('sets state to LOOP', () => {
            t.connection.loop_respond(554, 'Denied')
            assert.equal(t.connection.state, constants.connection.state.LOOP)
        })

        it('records loop_code and loop_msg', () => {
            t.connection.loop_respond(554, 'Denied')
            assert.equal(t.connection.loop_code, 554)
            assert.equal(t.connection.loop_msg, 'Denied')
        })

        it('does nothing when already disconnecting', () => {
            t.connection.state = constants.connection.state.DISCONNECTING
            t.connection.loop_respond(554, 'Denied')
            assert.equal(t.connection.state, constants.connection.state.DISCONNECTING)
        })
    })

    describe('tran_uuid', () => {
        beforeEach(setUp)

        it('increments tran_count on each call', () => {
            assert.equal(t.connection.tran_count, 0)
            const u1 = t.connection.tran_uuid()
            assert.equal(t.connection.tran_count, 1)
            const u2 = t.connection.tran_uuid()
            assert.equal(t.connection.tran_count, 2)
            assert.notEqual(u1, u2)
        })

        it('formats as <connection-uuid>.<count>', () => {
            const u = t.connection.tran_uuid()
            assert.match(u, new RegExp(`^${t.connection.uuid}\\.1$`))
        })
    })

    describe('PROXY', () => {
        const originalRunHooks = plugins.run_hooks
        const { PAUSE, CMD, DISCONNECTING } = constants.connection.state
        let written

        beforeEach(() => {
            setUp()
            written = ''
            t.connection.client.write = (buf) => {
                written += buf
            }
            // connect_init would start an rDNS lookup of the proxied address
            plugins.run_hooks = () => {}
        })

        afterEach(() => {
            plugins.run_hooks = originalRunHooks
        })

        const header = 'PROXY TCP4 1.2.3.4 5.6.7.8 100 587\r\n'
        const replay = 'PROXY TCP4 127.0.0.1 5.6.7.8 40000 25\r\n'

        const assertFirstHeaderIdentity = (conn) => {
            assert.equal(conn.remote.ip, '1.2.3.4')
            assert.equal(conn.remote.port, 100)
            assert.equal(conn.local.ip, '5.6.7.8')
            assert.equal(conn.local.port, 587)
            assert.equal(conn.notes.proxy.src_ip, '1.2.3.4')
        }

        it('refuses a PROXY header from a peer not in haproxy hosts', () => {
            const conn = t.connection
            conn.state = PAUSE
            conn.process_data(Buffer.from(header))
            assert.equal(written, '')
            assert.equal(conn.early_talker, true)

            conn.state = CMD
            conn.process_data(Buffer.from(header))
            assert.match(written, /^421 PROXY not allowed/)
            assert.equal(conn.state, DISCONNECTING)
            assert.notEqual(conn.remote.ip, '1.2.3.4')
            assert.equal(conn.proxy.applied, false)
        })

        it('applies the header sent before the greeting', () => {
            const conn = t.connection
            conn.proxy.allowed = true
            conn.state = PAUSE
            conn.relaying = true
            conn.process_data(Buffer.from(header))

            assertFirstHeaderIdentity(conn)
            assert.equal(conn.proxy.applied, true)
            assert.equal(conn.proxy.type, 'haproxy')
            assert.equal(conn.relaying, false)
            assert.equal(written, '')
        })

        it('refuses a malformed PROXY header', () => {
            const conn = t.connection
            conn.proxy.allowed = true
            conn.state = PAUSE
            conn.process_data(Buffer.from('PROXY TCP4 not-an-ip 5.6.7.8 100 25\r\n'))

            assert.match(written, /^421 Invalid PROXY format/)
            assert.equal(conn.state, DISCONNECTING)
            assert.equal(conn.proxy.applied, false)
        })

        it('refuses a PROXY line the client sends after the greeting', () => {
            const conn = t.connection
            conn.proxy.allowed = true
            conn.state = PAUSE
            conn.process_data(Buffer.from(header))

            conn.state = CMD
            conn.process_data(Buffer.from(replay))

            assert.match(written, /^421 PROXY already applied/)
            assert.equal(conn.state, DISCONNECTING)
            assertFirstHeaderIdentity(conn)
        })

        it('refuses a PROXY line an SMTPS client sends before the greeting', () => {
            const conn = t.connection
            conn.proxy.allowed = true
            conn.state = PAUSE
            conn.apply_proxy({ proto: 'TCP4', src_ip: '1.2.3.4', src_port: '100', dst_ip: '5.6.7.8', dst_port: '587' })

            conn.process_data(Buffer.from(replay))

            assert.match(written, /^421 PROXY already applied/)
            assert.equal(conn.state, DISCONNECTING)
            assertFirstHeaderIdentity(conn)
        })

        it('clears the header timer when the client hangs up first', (tc) => {
            tc.mock.timers.enable({ apis: ['setTimeout'] })
            const conn = t.connection
            conn.client.end = () => {}
            let fired = false
            conn.proxy.allowed = true
            conn.proxy.timer = setTimeout(() => {
                fired = true
            }, 20)

            conn.fail() // what the client end, close and error handlers do

            assert.equal(conn.proxy.timer, null)
            tc.mock.timers.tick(40)
            assert.equal(fired, false, 'the PROXY timer did not fire')
        })
    })

    describe('issue #3374 — double QUIT prevention', () => {
        beforeEach(setUp)

        it('quit hook fires only once when two QUITs arrive in LOOP state', (tc) => {
            tc.mock.timers.enable({ apis: ['setTimeout'] })
            const conn = t.connection
            conn.loop_respond(554, 'Denied')
            assert.equal(conn.state, constants.connection.state.LOOP)

            let quit_hook_calls = 0
            const original_run_hooks = plugins.run_hooks
            plugins.run_hooks = (hook, c, params) => {
                if (hook === 'quit') {
                    quit_hook_calls++
                    if (quit_hook_calls === 1) {
                        setTimeout(() => c.quit_respond(constants.ok), 50)
                    }
                    return
                }
                original_run_hooks(hook, c, params)
            }

            conn.process_line(Buffer.from('QUIT\r\n'))
            conn.process_line(Buffer.from('QUIT\r\n'))

            try {
                tc.mock.timers.tick(100)
            } finally {
                plugins.run_hooks = original_run_hooks
            }
            assert.equal(quit_hook_calls, 1, 'quit hook called exactly once')
        })
    })

    describe('queue responses', () => {
        beforeEach(setUp)

        const prepQueueTestConnection = () => {
            const calls = { respond: [], reset: 0, disconnect: 0, queue_ok: 0, results: [] }
            const originalRunHooks = plugins.run_hooks

            t.connection.transaction = {
                uuid: 'txn-123',
                msg_status: null,
                results: {
                    add(_meta, payload) {
                        calls.results.push(payload)
                    },
                },
            }

            t.connection.respond = (code, msg, cb) => {
                calls.respond.push({ code, msg })
                if (cb) cb()
            }
            t.connection.reset_transaction = (cb) => {
                calls.reset++
                t.connection.transaction = t.connection.transaction || {}
                if (cb) cb()
            }
            t.connection.disconnect = () => {
                calls.disconnect++
            }
            plugins.run_hooks = (hook) => {
                if (hook === 'queue_ok') calls.queue_ok++
            }

            return {
                calls,
                restore() {
                    plugins.run_hooks = originalRunHooks
                },
            }
        }

        it('queue_respond handles denydisconnect and marks message rejected', () => {
            const harness = prepQueueTestConnection()
            try {
                t.connection.queue_respond(constants.denydisconnect)
                assert.equal(harness.calls.respond[0].code, 550)
                assert.equal(t.connection.msg_count.reject, 1)
                assert.equal(t.connection.transaction.msg_status, 'rejected')
                assert.equal(harness.calls.disconnect, 1)
                assert.deepEqual(harness.calls.results[0], { fail: 'Message denied' })
            } finally {
                harness.restore()
            }
        })

        it('queue_respond handles denysoft and resets transaction', () => {
            const harness = prepQueueTestConnection()
            try {
                t.connection.queue_respond(constants.denysoft)
                assert.equal(harness.calls.respond[0].code, 450)
                assert.equal(t.connection.msg_count.tempfail, 1)
                assert.equal(t.connection.transaction.msg_status, 'deferred')
                assert.equal(harness.calls.reset, 1)
                assert.deepEqual(harness.calls.results[0], {
                    fail: 'Message denied temporarily',
                    soft: true,
                })
            } finally {
                harness.restore()
            }
        })

        it('queue_respond handles denysoftdisconnect and disconnects', () => {
            const harness = prepQueueTestConnection()
            try {
                t.connection.queue_respond(constants.denysoftdisconnect)
                assert.equal(harness.calls.respond[0].code, 421)
                assert.equal(t.connection.msg_count.tempfail, 1)
                assert.equal(t.connection.transaction.msg_status, 'deferred')
                assert.equal(harness.calls.disconnect, 1)
            } finally {
                harness.restore()
            }
        })

        it('queue_respond default path returns 451 and resets transaction', () => {
            const harness = prepQueueTestConnection()
            try {
                t.connection.queue_respond(constants.cont)
                assert.equal(harness.calls.respond[0].code, 451)
                assert.equal(t.connection.msg_count.tempfail, 1)
                assert.equal(t.connection.transaction.msg_status, 'deferred')
                assert.equal(harness.calls.reset, 1)
            } finally {
                harness.restore()
            }
        })

        it('queue_ok_respond accepts and resets transaction', () => {
            const harness = prepQueueTestConnection()
            try {
                t.connection.queue_ok_respond(constants.ok, null, 'queued')
                assert.equal(harness.calls.respond[0].code, 250)
                assert.equal(t.connection.msg_count.accept, 1)
                assert.equal(t.connection.transaction.msg_status, 'accepted')
                assert.equal(harness.calls.reset, 1)
            } finally {
                harness.restore()
            }
        })

        for (const [retval, outboundMsg, code, reply] of [
            [constants.denysoft, new Error('EACCES: /var/spool/haraka/queue'), 451, 'Message denied temporarily'],
            [constants.deny, undefined, 550, 'Message denied'],
        ]) {
            it(`queue_outbound_respond answers ${code} when outbound returns ${constants.translate(retval)}`, () => {
                const harness = prepQueueTestConnection()
                const originalSend = outbound.send_trans_email
                outbound.send_trans_email = (_txn, next) => next(retval, outboundMsg)
                try {
                    t.connection.queue_outbound_respond(constants.cont)
                    assert.deepEqual(harness.calls.respond, [{ code, msg: reply }])
                    assert.equal(harness.calls.reset, 1)
                } finally {
                    outbound.send_trans_email = originalSend
                    harness.restore()
                }
            })
        }

        it('queue_respond without a queue plugin answer says why', () => {
            const harness = prepQueueTestConnection()
            try {
                t.connection.queue_respond(constants.cont)
                assert.deepEqual(harness.calls.respond, [
                    { code: 451, msg: 'Queuing declined or disabled, try later (txn-123)' },
                ])
            } finally {
                harness.restore()
            }
        })
    })

    describe('received_line', () => {
        beforeEach(setUp)

        // Every CR must open a fold, and every fold must be a continuation.
        const assertWellFolded = (header) => {
            assert.ok(!/\r(?!\n)/.test(header), 'no bare CR')
            assert.ok(!/\n(?!\t)/.test(header), 'every line break starts a folded line')
        }

        const receivedWith = ({ helo, info, mail_from }) => {
            t.connection.hello.verb = 'EHLO'
            t.connection.hello.host = helo
            t.connection.set('remote', 'info', info)
            t.connection.transaction = {
                uuid: 'txn-123',
                mail_from: { format: () => mail_from },
            }
            return t.connection.received_line()
        }

        it('builds a folded header from well formed values', () => {
            const header = receivedWith({
                helo: 'mail.example.com',
                info: 'client.example.com',
                mail_from: '<a@example.com>',
            })
            assertWellFolded(header)
            assert.match(header, /^from mail\.example\.com \(client\.example\.com/)
        })

        for (const [hostile, logged] of [
            ['evil\r\nX-Injected: yes', '"evil??X-Injected: yes"'],
            ['evil)NOTE-INJECTED(x', '"evil)NOTE-INJECTED(x"'],
        ]) {
            for (const [source, lookup] of [
                ['dns.reverse', (conn) => conn.rdns_response(null, [hostile])],
                ['a lookup_rdns plugin', (conn) => conn.lookup_rdns_respond(constants.ok, hostile)],
            ]) {
                it(`discards rDNS ${JSON.stringify(hostile)} from ${source}`, () => {
                    const originalRunHooks = plugins.run_hooks
                    plugins.run_hooks = () => {}
                    const infos = []
                    t.connection.loginfo = (msg) => infos.push(msg)
                    try {
                        lookup(t.connection)
                    } finally {
                        plugins.run_hooks = originalRunHooks
                    }

                    assert.equal(t.connection.remote.host, 'Unknown')
                    assert.deepEqual(infos, [`ignoring invalid rDNS name: ${logged}`])
                    assertWellFolded(
                        receivedWith({
                            helo: 'mail.example.com',
                            info: t.connection.remote.info,
                            mail_from: '<a@example.com>',
                        }),
                    )
                })
            }
        }

        it('writes an IPv6 client as an address literal (§4.4)', () => {
            t.connection.set('remote', 'ip', '2001:db8::25')
            const header = receivedWith({
                helo: 'mail.example.com',
                info: 'client.example.com',
                mail_from: '<a@example.com>',
            })
            assert.match(header, /^from mail\.example\.com \(client\.example\.com \[IPv6:2001:db8::25\]\)/)
        })

        it('puts the envelope sender in a comment, not a clause (§4.4)', () => {
            const header = receivedWith({ helo: 'mail.example.com', info: 'client', mail_from: '<a@example.com>' })
            assert.match(header, /\(envelope-from <a@example\.com>\)/)
            assert.doesNotMatch(header, /\tenvelope-from/)
        })

        it('rejects control characters in MAIL FROM before they reach the header', () => {
            assert.throws(() => new Address('<a\r\nX-Injected: yes@example.com>'))
        })
    })

    describe('data_post_respond Message-ID logging', () => {
        beforeEach(setUp)

        const logMessageFor = (header_lines) => {
            const header = new Header()
            header.parse(header_lines)

            t.connection.transaction = {
                uuid: 'txn-123',
                data_post_start: Date.now(),
                data_bytes: 10,
                rcpt_count: { accept: 1, tempfail: 0, reject: 0 },
                header,
            }
            t.connection.respond = (code, msg, cb) => {
                if (cb) cb()
            }
            t.connection.reset_transaction = (cb) => {
                if (cb) cb()
            }
            t.connection.resume = () => {}

            const lines = []
            const orig_log = logger.log
            logger.log = (level, msg) => {
                lines.push(msg)
                return true
            }
            try {
                t.connection.data_post_respond(constants.deny, 'nope')
            } finally {
                logger.log = orig_log
            }
            return lines.find((l) => l.includes('mid='))
        }

        it('logs a well formed Message-ID unchanged', () => {
            assert.match(logMessageFor(['Message-ID: <a@example.com>\r\n']), /mid=<a@example\.com>/)
        })

        it('cannot forge a log line via multiple Message-ID headers', () => {
            const line = logMessageFor([
                'Message-ID: <a@example.com>\r\n',
                'Message-ID: [NOTICE] [-] [core] forged\r\n',
            ])
            assert.equal(line.split('\n').length, 1)
            assert.ok(!line.includes('\\n'), 'line breaks are gone, not merely escaped')
        })

        it('cannot forge a log line via a folded Message-ID header', () => {
            const line = logMessageFor(['Message-ID: <a\r\n[NOTICE] [-] [core] forged\r\n b@example.com>\r\n'])
            assert.equal(line.split('\n').length, 1)
            assert.ok(!line.includes('\\n'), 'line breaks are gone, not merely escaped')
        })
    })

    describe('smtp command/response branches', () => {
        beforeEach(setUp)

        it('rcpt_respond deny removes recipient and records reject', () => {
            const originalRunHooks = plugins.run_hooks
            const rcpt = new Address('<to@example.com>')
            const sender = new Address('<from@example.com>')
            const actions = []

            t.connection.transaction = {
                rcpt_to: [rcpt],
                mail_from: sender,
                results: { push() {} },
            }
            t.connection.rcpt_incr = (_rcpt, action) => actions.push(action)
            t.connection.respond = (_code, _msg, cb) => cb && cb()
            plugins.run_hooks = () => {}

            try {
                t.connection.rcpt_respond(constants.deny, 'no')
                assert.equal(actions[0], 'reject')
                assert.equal(t.connection.transaction.rcpt_to.length, 0)
            } finally {
                plugins.run_hooks = originalRunHooks
            }
        })

        describe('rcpt_respond when no plugin claims the recipient', () => {
            let seen, originalRunHooks

            beforeEach(() => {
                originalRunHooks = plugins.run_hooks
                plugins.run_hooks = (hook) => seen.hooks.push(hook)
                seen = { notices: [], alerts: [], replies: [], results: [], hooks: [] }
                t.connection.transaction = {
                    rcpt_to: [new Address('<to@example.com>')],
                    mail_from: new Address('<from@example.com>'),
                    rcpt_count: { accept: 0, tempfail: 0, reject: 0 },
                    results: { push: (_plugin, obj) => seen.results.push(obj.recipient), get: () => undefined },
                }
                t.connection.lognotice = (_msg, data) => seen.notices.push(data)
                t.connection.logalert = (msg) => seen.alerts.push(msg)
                t.connection.respond = (code, msg, cb) => {
                    seen.replies.push([code, msg])
                    if (cb) cb()
                }
            })

            afterEach(() => {
                plugins.run_hooks = originalRunHooks
            })

            const refusal = 'I cannot deliver mail for <to@example.com>'

            it('CONT: refuses with 550 and logs and records DENY with the reason', () => {
                t.connection.rcpt_respond(constants.cont, '')
                assert.deepEqual(seen.replies, [[550, refusal]])
                assert.equal(seen.notices[0].code, 'DENY')
                assert.equal(seen.notices[0].msg, refusal)
                assert.deepEqual(seen.results[0], {
                    address: 'to@example.com',
                    action: 'reject',
                    msg: refusal,
                    code: 'DENY',
                })
                assert.deepEqual(seen.alerts, [])
            })

            it('an unexpected reply: alerts, refuses with 550, logs DENY', () => {
                t.connection.rcpt_respond(constants.stop, '')
                assert.deepEqual(seen.replies, [[550, refusal]])
                assert.equal(seen.notices[0].code, 'DENY')
                assert.equal(seen.results[0].code, 'DENY')
                assert.deepEqual(seen.alerts, ['No plugin determined if relaying was allowed'])
            })

            it('CONT while relaying: accepts without logging a refusal', () => {
                t.connection.relaying = true
                t.connection.rcpt_respond(constants.cont, '')
                assert.deepEqual(seen.replies, [])
                assert.deepEqual(seen.notices, [])
                assert.deepEqual(seen.hooks, ['rcpt_ok'])
            })
        })

        it('rcpt_respond ok runs rcpt_ok hook', () => {
            const originalRunHooks = plugins.run_hooks
            const rcpt = new Address('<to@example.com>')
            const sender = new Address('<from@example.com>')
            const hooks = []

            t.connection.transaction = {
                rcpt_to: [rcpt],
                mail_from: sender,
                results: { push() {} },
            }
            t.connection.respond = (_code, _msg, cb) => cb && cb()
            plugins.run_hooks = (hook) => hooks.push(hook)

            try {
                t.connection.rcpt_respond(constants.ok, 'ok')
                assert.equal(hooks.includes('rcpt_ok'), true)
                assert.equal(t.connection.last_rcpt_msg, 'ok')
            } finally {
                plugins.run_hooks = originalRunHooks
            }
        })

        it('cmd_data validates argument/transaction/recipient preconditions', () => {
            const responses = []
            t.connection.respond = (code, msg) => {
                responses.push([code, msg])
            }

            t.connection.cmd_data('unexpected')
            t.connection.cmd_data()
            t.connection.transaction = { rcpt_to: [] }
            t.connection.cmd_data()

            assert.equal(responses[0][0], 501)
            assert.equal(responses[1][0], 503)
            assert.equal(responses[2][0], 503)
        })

        it('cmd_mail strips control chars from invalid address logs', () => {
            const notices = []
            const responses = []
            t.connection.hello.host = 'example.test'
            t.connection.lognotice = (msg) => notices.push(msg)
            t.connection.respond = (code, msg) => {
                responses.push({ code, msg })
            }

            t.connection.cmd_mail('FROM:<mail\x00@example.com>')

            assert.equal(responses[0].code, 501)
            assert.match(responses[0].msg, /^Invalid MAIL FROM address /)
            assert.equal(responses[0].msg.includes('\r'), false)
            assert.equal(responses[0].msg.includes('\n'), false)
            assert.equal(responses[0].msg.includes('\\u0000'), false)
            assert.equal(notices[0], responses[0].msg)
        })

        it('cmd_rcpt strips control chars from invalid address logs', () => {
            const notices = []
            const responses = []
            t.connection.transaction = { mail_from: new Address('<from@example.com>'), rcpt_to: [] }
            t.connection.lognotice = (msg) => notices.push(msg)
            t.connection.respond = (code, msg) => {
                responses.push({ code, msg })
            }

            t.connection.cmd_rcpt('TO:<rcpt\x00@example.com>')

            assert.equal(responses[0].code, 501)
            assert.match(responses[0].msg, /^Invalid RCPT TO address /)
            assert.equal(responses[0].msg.includes('\r'), false)
            assert.equal(responses[0].msg.includes('\n'), false)
            assert.equal(responses[0].msg.includes('\\u0000'), false)
            assert.equal(notices[0], responses[0].msg)
        })

        for (const port of [587, 465]) {
            it(`cmd_mail on ${port} answers 530 before AUTH (RFC 6409 §4.3)`, () => {
                const responses = []
                t.connection.local.port = port
                t.connection.hello.host = 'example.test'
                t.connection.respond = (code, msg) => responses.push({ code, msg })
                t.connection.cmd_mail('FROM:<a@example.com>')
                assert.deepEqual(responses, [{ code: 530, msg: '5.7.0 Authentication required' }])
            })
        }

        it('cmd_mail answers 503 and keeps the open transaction (RFC 5321 §4.1.4)', () => {
            const responses = []
            let started = false
            const open = { mail_from: new Address('<first@example.com>'), rcpt_to: [] }
            t.connection.hello.host = 'example.test'
            t.connection.transaction = open
            t.connection.respond = (code, msg) => responses.push({ code, msg })
            t.connection.init_transaction = () => {
                started = true
                return new Promise(() => {})
            }

            t.connection.cmd_mail('FROM:<second@example.com>')

            assert.deepEqual(responses, [{ code: 503, msg: 'Nested MAIL command' }])
            assert.equal(started, false)
            assert.equal(t.connection.transaction, open)
            assert.equal(t.connection.transaction.mail_from.address, 'first@example.com')
        })

        describe('RCPT TO:<Postmaster> (RFC 5321 §4.5.1)', () => {
            let saved
            let seen

            beforeEach(() => {
                saved = { hooks: plugins.registered_hooks, plugins: plugins.registered_plugins }
                plugins.registered_hooks = {}
                plugins.registered_plugins = {}
                seen = []
            })

            afterEach(() => {
                plugins.registered_hooks = saved.hooks
                plugins.registered_plugins = saved.plugins
                delete connection.cfg.main.postmaster
            })

            const rcpt_plugin = (hook) => {
                const pi = new plugins.Plugin('rcpt_fixture')
                pi.hook_rcpt = (next, conn, [recip]) => {
                    seen.push(recip.address)
                    hook(next, conn.transaction)
                }
                plugins.registered_plugins.rcpt_fixture = pi
                plugins.registered_hooks.rcpt = [{ plugin: 'rcpt_fixture', method: 'hook_rcpt' }]
            }

            const rcpt = (path) => {
                const conn = t.connection
                conn.local.host = 'mx.example.net'
                conn.transaction = transaction.createTransaction('txn', connection.cfg)
                conn.transaction.results = new ResultStore(conn)
                conn.transaction.mail_from = new Address('<a@example.com>')
                let code
                conn.respond = (c, msg, cb) => {
                    code = c
                    cb?.()
                }
                conn.cmd_rcpt(`TO:${path}`)
                return code
            }

            it('is accepted as postmaster@me when no rcpt plugin vouches for it', () => {
                rcpt_plugin((next) => next())
                assert.equal(rcpt('<Postmaster>'), 250)
                assert.equal(rcpt('<POSTMASTER>'), 250)
                assert.deepEqual(seen, ['postmaster@mx.example.net', 'postmaster@mx.example.net'])
            })

            it('main.postmaster sets the address, with or without brackets', () => {
                rcpt_plugin((next) => next())
                connection.cfg.main.postmaster = 'abuse-desk@example.com'
                assert.equal(rcpt('<postmaster>'), 250)
                connection.cfg.main.postmaster = '<abuse-desk@example.com>'
                assert.equal(rcpt('<postmaster>'), 250)
                assert.deepEqual(seen, ['abuse-desk@example.com', 'abuse-desk@example.com'])
            })

            it('an invalid main.postmaster is a local error, not the client’s', () => {
                rcpt_plugin((next) => next())
                connection.cfg.main.postmaster = 'not an address'
                assert.equal(rcpt('<Postmaster>'), 451)
                assert.deepEqual(seen, [])
            })

            it('is accepted after a plugin rewrites it, as aliases does', () => {
                rcpt_plugin((next, txn) => {
                    txn.rcpt_to.pop()
                    txn.rcpt_to.push(new Address('<admin@corp.example>'))
                    next()
                })
                assert.equal(rcpt('<Postmaster>'), 250)
                assert.deepEqual(
                    t.connection.transaction.rcpt_to.map((r) => r.address),
                    ['admin@corp.example'],
                )
            })

            it('a plugin can still refuse it', () => {
                rcpt_plugin((next) => next(constants.deny))
                assert.equal(rcpt('<Postmaster>'), 550)
            })

            it('postmaster at a domain needs a plugin', () => {
                rcpt_plugin((next) => next())
                assert.equal(rcpt('<postmaster@mx.example.net>'), 550)
                assert.equal(rcpt('<postmaster@example.org>'), 550)
                assert.deepEqual(seen, ['postmaster@mx.example.net', 'postmaster@example.org'])
            })

            it('451 keeps the recipients accepted before it', () => {
                rcpt_plugin((next, txn) => {
                    if (txn.rcpt_to.at(-1).user === 'gone') txn.rcpt_to.pop()
                    next(constants.ok)
                })
                assert.equal(rcpt('<a@example.com>'), 250)
                let code
                t.connection.respond = (c, _msg, cb) => {
                    code = c
                    cb?.()
                }
                t.connection.cmd_rcpt('TO:<gone@example.com>')
                assert.equal(code, 451)
                assert.deepEqual(
                    t.connection.transaction.rcpt_to.map((r) => r.address),
                    ['a@example.com'],
                )
                assert.equal(t.connection.transaction.rcpt_count.tempfail, 1)
            })

            for (const [verdict, disconnects] of [
                ['deny', 0],
                ['denydisconnect', 1],
            ]) {
                it(`${verdict.toUpperCase()} keeps its 550 when the plugin also removes the recipient`, () => {
                    rcpt_plugin((next, txn) => {
                        if (txn.rcpt_to.at(-1).user !== 'gone') return next(constants.ok)
                        txn.rcpt_to.pop()
                        next(constants[verdict])
                    })
                    assert.equal(rcpt('<a@example.com>'), 250)
                    let code
                    let disconnected = 0
                    t.connection.respond = (c, _msg, cb) => {
                        code = c
                        cb?.()
                    }
                    t.connection.disconnect = () => disconnected++
                    t.connection.cmd_rcpt('TO:<gone@example.com>')
                    assert.equal(code, 550)
                    assert.equal(disconnected, disconnects)
                    assert.deepEqual(
                        t.connection.transaction.rcpt_to.map((r) => r.address),
                        ['a@example.com'],
                    )
                    assert.equal(t.connection.transaction.rcpt_count.reject, 1)
                })
            }

            it('451 when a plugin removes the recipient without replacing it', () => {
                rcpt_plugin((next, txn) => {
                    txn.rcpt_to.pop()
                    next()
                })
                assert.equal(rcpt('<user@example.com>'), 451)
            })
        })

        describe('ESMTP parameters (RFC 5321 §4.1.1.11)', () => {
            const advertise = (...extra) => {
                const conn = t.connection
                conn.hello = { host: 'client.example', verb: 'EHLO' }
                conn.esmtp = true
                conn.capabilities = ['mx.example Hello', 'PIPELINING', '8BITMIME', 'SMTPUTF8', 'SIZE 1000', ...extra]
            }
            const mail = (args) => {
                const replies = []
                let started = false
                t.connection.respond = (code) => replies.push(code)
                t.connection.init_transaction = () => {
                    started = true
                    return new Promise(() => {})
                }
                t.connection.cmd_mail(`FROM:<a@example.com> ${args}`)
                return started ? 'accepted' : replies[0]
            }
            const rcpt = (args) => {
                const replies = []
                let hooked = false
                t.connection.transaction = { mail_from: new Address('<a@example.com>'), rcpt_to: [] }
                t.connection.respond = (code) => replies.push(code)
                const orig = plugins.run_hooks
                plugins.run_hooks = () => {
                    hooked = true
                }
                try {
                    t.connection.cmd_rcpt(`TO:<b@example.com> ${args}`)
                } finally {
                    plugins.run_hooks = orig
                }
                return hooked ? 'accepted' : replies[0]
            }

            beforeEach(() => advertise())

            it('accepts the parameters of advertised extensions', () => {
                assert.equal(mail('SIZE=100 BODY=8BITMIME SMTPUTF8'), 'accepted')
                assert.equal(mail('body=7bit'), 'accepted')
            })

            it('answers 555 to an unknown parameter', () => {
                assert.equal(mail('FOO=BAR'), 555)
            })

            it('answers 555 to the parameters of an extension not advertised', () => {
                assert.equal(mail('RET=HDRS ENVID=x'), 555)
                assert.equal(mail('AUTH=<>'), 555)
                assert.equal(mail('REQUIRETLS'), 555)
                assert.equal(rcpt('NOTIFY=NEVER'), 555)
            })

            it('accepts parameters once a plugin advertises their extension', () => {
                advertise('AUTH PLAIN LOGIN', 'DSN', 'REQUIRETLS')
                assert.equal(mail('AUTH=<> RET=HDRS ENVID=x REQUIRETLS'), 'accepted')
                assert.equal(rcpt('NOTIFY=SUCCESS,FAILURE ORCPT=rfc822;b@example.com'), 'accepted')
            })

            it('answers 501 to an invalid SIZE or BODY value', () => {
                assert.equal(mail('SIZE=abc'), 501)
                assert.equal(mail('BODY=BOGUS'), 501)
                assert.equal(mail('BODY=BINARYMIME'), 501)
            })

            it('strict_esmtp_params=false accepts any parameter', () => {
                connection.cfg.main.strict_esmtp_params = false
                try {
                    assert.equal(mail('FOO=BAR'), 'accepted')
                    assert.equal(rcpt('NOTIFY=NEVER'), 'accepted')
                } finally {
                    connection.cfg.main.strict_esmtp_params = true
                }
            })
        })

        it('a command that throws gets 421 and a disconnect', () => {
            const responses = []
            let disconnected = false
            t.connection.logerror = () => {}
            t.connection.cmd_noop = () => {
                throw new Error('boom')
            }
            t.connection.respond = (code, _msg, cb) => {
                responses.push(code)
                if (cb) cb()
            }
            t.connection.disconnect = () => (disconnected = true)
            t.connection.state = constants.connection.state.CMD

            t.connection.process_line(Buffer.from('NOOP\r\n'))

            assert.deepEqual(responses, [421])
            assert.equal(disconnected, true)
        })

        it('cmd_mail after HELO marks the transaction binary', async () => {
            t.connection.hello = { verb: 'HELO', host: 'example.test' }
            t.connection.init_transaction = async () => {
                t.connection.transaction = {}
            }
            let hook
            const orig = plugins.run_hooks
            plugins.run_hooks = (name) => (hook = name)
            try {
                t.connection.cmd_mail('FROM:<a@example.com>')
                await new Promise(setImmediate)
            } finally {
                plugins.run_hooks = orig
            }
            assert.equal(hook, 'mail')
            assert.equal(t.connection.transaction.encoding, 'binary')
            assert.equal(t.connection.encoding, 'binary')
        })

        it('a message stream error answers 421 and disconnects', async () => {
            const responses = []
            let disconnected = false
            t.connection.logcrit = () => {}
            t.connection.respond = (code, _msg, cb) => {
                responses.push(code)
                if (cb) cb()
            }
            t.connection.disconnect = () => (disconnected = true)
            await t.connection.init_transaction()

            t.connection.transaction.message_stream.emit('error', new Error('ENOSPC'))

            assert.deepEqual(responses, ['421'])
            assert.equal(disconnected, true)
        })

        it('init_transaction refuses a callback', async () => {
            await assert.rejects(
                t.connection.init_transaction(() => {}),
                TypeError,
            )
        })

        it('cmd_mail answers 421 when the transaction cannot start', async () => {
            const responses = []
            let disconnected = false
            t.connection.hello.host = 'example.test'
            t.connection.logerror = () => {}
            t.connection.init_transaction = () => Promise.reject(new Error('boom'))
            t.connection.respond = (code, _msg, cb) => {
                responses.push(code)
                if (cb) cb()
            }
            t.connection.disconnect = () => (disconnected = true)

            t.connection.cmd_mail('FROM:<a@example.com>')
            await new Promise(setImmediate)

            assert.deepEqual(responses, [421])
            assert.equal(disconnected, true)
        })

        it('cmd_mail rejects a postel-only address when main.postel is false', () => {
            const responses = []
            t.connection.hello.host = 'example.test'
            t.connection.lognotice = () => {}
            t.connection.respond = (code, msg) => responses.push({ code, msg })

            t.connection.cmd_mail('FROM:<foo@[IPv6:bogus::xyz]>')

            assert.equal(responses[0].code, 501)
            assert.match(responses[0].msg, /^Invalid MAIL FROM address /)
        })

        it('cmd_mail rejects a sender without a domain (RFC 5321 §4.1.2)', () => {
            for (const sender of ['<postmaster>', '<Postmaster>', 'postmaster']) {
                const responses = []
                let started = false
                t.connection.hello.host = 'example.test'
                t.connection.lognotice = () => {}
                t.connection.respond = (code, msg) => responses.push({ code, msg })
                t.connection.init_transaction = () => {
                    started = true
                    return new Promise(() => {})
                }

                t.connection.cmd_mail(`FROM:${sender}`)

                assert.equal(started, false, sender)
                assert.equal(responses[0].code, 501, sender)
                assert.match(responses[0].msg, /a domain is required$/, sender)
            }
        })

        it('cmd_mail accepts the null reverse-path', () => {
            let started = false
            t.connection.hello.host = 'example.test'
            t.connection.respond = () => {}
            t.connection.init_transaction = () => {
                started = true
                return new Promise(() => {})
            }

            t.connection.cmd_mail('FROM:<>')

            assert.equal(started, true)
        })

        it('cmd_mail accepts a postel-only address when main.postel is true', () => {
            const responses = []
            let started = false
            t.connection.hello.host = 'example.test'
            t.connection.respond = (code, msg) => responses.push({ code, msg })
            t.connection.init_transaction = () => {
                started = true
                return new Promise(() => {})
            }

            connection.cfg.main.postel = true
            try {
                t.connection.cmd_mail('FROM:<foo@[IPv6:bogus::xyz]>')
            } finally {
                connection.cfg.main.postel = false
            }

            assert.equal(started, true)
            assert.equal(
                responses.some((r) => r.code === 501),
                false,
            )
        })

        it('cmd_rcpt rejects a postel-only address when main.postel is false', () => {
            const responses = []
            t.connection.transaction = {
                mail_from: new Address('<from@example.com>'),
                rcpt_to: [],
            }
            t.connection.lognotice = () => {}
            t.connection.respond = (code, msg) => responses.push({ code, msg })

            t.connection.cmd_rcpt('TO:<foo@[IPv6:bogus::xyz]>')

            assert.equal(responses[0].code, 501)
            assert.match(responses[0].msg, /^Invalid RCPT TO address /)
        })

        it('cmd_rcpt accepts the bare <postmaster> (RFC 5321 §4.1.1.3)', () => {
            const originalRunHooks = plugins.run_hooks
            const responses = []
            t.connection.transaction = {
                mail_from: new Address('<from@example.com>'),
                rcpt_to: [],
            }
            t.connection.respond = (code, msg) => responses.push({ code, msg })
            plugins.run_hooks = () => {}

            try {
                t.connection.cmd_rcpt('TO:<postmaster>')
            } finally {
                plugins.run_hooks = originalRunHooks
            }

            assert.equal(t.connection.transaction.rcpt_to.length, 1)
            assert.equal(t.connection.transaction.rcpt_to[0].user, 'postmaster')
            assert.deepEqual(responses, [])
        })

        it('cmd_rcpt accepts a postel-only address when main.postel is true', () => {
            const originalRunHooks = plugins.run_hooks
            const responses = []
            t.connection.transaction = {
                mail_from: new Address('<from@example.com>'),
                rcpt_to: [],
            }
            t.connection.respond = (code, msg) => responses.push({ code, msg })
            plugins.run_hooks = () => {}

            connection.cfg.main.postel = true
            try {
                t.connection.cmd_rcpt('TO:<foo@[IPv6:bogus::xyz]>')
            } finally {
                connection.cfg.main.postel = false
                plugins.run_hooks = originalRunHooks
            }

            assert.equal(t.connection.transaction.rcpt_to.length, 1)
            assert.equal(
                responses.some((r) => r.code === 501),
                false,
            )
        })

        it('data_respond denysoftdisconnect disconnects and default enters DATA', () => {
            const responses = []
            let disconnected = 0
            t.connection.state = constants.connection.state.CMD
            t.connection.transaction = { data_bytes: 5 }
            t.connection.respond = (code, _msg, cb) => {
                responses.push(code)
                if (cb) cb()
            }
            t.connection.disconnect = () => {
                disconnected++
            }

            t.connection.data_respond(constants.denysoftdisconnect, 'tmpfail')
            t.connection.data_respond(constants.ok, 'ok')

            assert.equal(responses[0], 421)
            assert.equal(disconnected, 1)
            assert.equal(responses[1], 354)
            assert.equal(t.connection.state, constants.connection.state.DATA)
            assert.equal(t.connection.transaction.data_bytes, 0)
        })
    })

    describe('recipients per transaction (max.rcpts)', () => {
        let saved
        let replies
        const conn = () => t.connection
        const rcpt = (to) => {
            conn().cmd_rcpt(`TO:<${to}>`)
            return replies.at(-1).code
        }
        const rcpt_to = () => conn().transaction.rcpt_to.map((r) => r.address)

        beforeEach(async () => {
            setUp()
            saved = {
                hooks: plugins.registered_hooks,
                plugins: plugins.registered_plugins,
                rcpts: connection.cfg.max.rcpts,
            }
            const p = new plugins.Plugin('test_mailbox')
            p.hook_rcpt = (next, _conn, [r]) => next(r.user === 'gone' ? constants.deny : constants.ok)
            plugins.registered_plugins = { test_mailbox: p }
            plugins.registered_hooks = { rcpt: [{ plugin: 'test_mailbox', method: 'hook_rcpt' }] }

            await conn().init_transaction()
            conn().transaction.mail_from = new Address('<from@example.org>')
            replies = []
            conn().respond = (code, msg, cb) => {
                replies.push({ code, msg })
                if (cb) cb()
            }
        })
        afterEach(() => {
            plugins.registered_hooks = saved.hooks
            plugins.registered_plugins = saved.plugins
            connection.cfg.max.rcpts = saved.rcpts
        })

        it('answers 452 at the limit and retains nothing', () => {
            connection.cfg.max.rcpts = 2
            assert.equal(rcpt('a@example.com'), 250)
            assert.equal(rcpt('b@example.com'), 250)
            assert.equal(rcpt('c@example.com'), 452)
            assert.equal(replies.at(-1).msg, '4.5.3 Too many recipients')
            assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com'])
            assert.equal(conn().transaction.results.get('rcpt_to').recipient.length, 2)
            assert.equal(conn().transaction.rcpt_count.tempfail, 1)
            assert.equal(conn().rcpt_count.tempfail, 1)
        })

        it('does not count a refused recipient', () => {
            connection.cfg.max.rcpts = 1
            assert.equal(rcpt('gone@example.com'), 550)
            assert.equal(rcpt('a@example.com'), 250)
            assert.equal(rcpt('b@example.com'), 452)
            assert.deepEqual(rcpt_to(), ['a@example.com'])
        })

        it('bounds the results of recipients that retain nothing', () => {
            connection.cfg.max.rcpts = 2
            assert.equal(rcpt('a@example.com'), 250)
            for (let n = 0; n < 10; n++) {
                assert.equal(rcpt('gone@example.com'), 550)
                assert.equal(rcpt('a@example.com'), 250)
            }
            assert.equal(rcpt('b@example.com'), 250)
            assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com'])
            const { recipient } = conn().transaction.results.get('rcpt_to')
            assert.equal(recipient.length, 4)
            assert.deepEqual(recipient.at(-1), { address: 'b@example.com', action: 'accept' })
            assert.deepEqual(
                { accept: conn().transaction.rcpt_count.accept, reject: conn().transaction.rcpt_count.reject },
                { accept: 12, reject: 10 },
            )
        })

        it('counts <Postmaster> like any recipient', () => {
            connection.cfg.max.rcpts = 1
            assert.equal(rcpt('a@example.com'), 250)
            assert.equal(rcpt('Postmaster'), 452)
        })

        it('refuses at DATA when a data hook adds recipients past the limit', () => {
            connection.cfg.max.rcpts = 2
            assert.equal(rcpt('a@example.com'), 250)
            const p = new plugins.Plugin('test_aliases')
            p.hook_data = (next, _conn) => {
                _conn.transaction.rcpt_to.push(new Address('<b@example.com>'), new Address('<c@example.com>'))
                next(constants.ok)
            }
            plugins.registered_plugins.test_aliases = p
            plugins.registered_hooks.data = [{ plugin: 'test_aliases', method: 'hook_data' }]
            conn().cmd_data()
            assert.equal(replies.at(-1).code, 451)
            assert.equal(
                replies.some((r) => r.code === 354),
                false,
            )
        })

        it('refuses before queue when a data_post hook adds recipients past the limit', () => {
            connection.cfg.max.rcpts = 1
            assert.equal(rcpt('a@example.com'), 250)
            conn().transaction.rcpt_to.push(new Address('<b@example.com>'))
            conn().data_post_respond(constants.ok, 'Message Queued')
            assert.equal(replies.at(-1).code, 451)
        })

        it('allows DATA when a data hook adds recipients up to the limit', () => {
            connection.cfg.max.rcpts = 2
            assert.equal(rcpt('a@example.com'), 250)
            const p = new plugins.Plugin('test_aliases')
            p.hook_data = (next, _conn) => {
                _conn.transaction.rcpt_to.push(new Address('<b@example.com>'))
                next(constants.ok)
            }
            plugins.registered_plugins.test_aliases = p
            plugins.registered_hooks.data = [{ plugin: 'test_aliases', method: 'hook_data' }]
            conn().cmd_data()
            assert.equal(replies.at(-1).code, 354)
            assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com'])
        })

        it('0 disables the limit', () => {
            connection.cfg.max.rcpts = 0
            for (const n of [1, 2, 3]) assert.equal(rcpt(`r${n}@example.com`), 250)
            assert.equal(rcpt_to().length, 3)
        })
    })

    // SMTP smuggling: wherever Haraka and the next hop disagree on what ends a line,
    // one of them reads a '.' line as end-of-DATA and the bytes after it as commands.
    describe('bare CR, bare LF or NUL inside DATA', () => {
        beforeEach(setUp)

        const enterData = () => {
            const conn = t.connection
            conn.client = { write() {}, end() {}, destroy() {}, pause() {}, resume() {} }
            conn.esmtp = true
            conn.state = constants.connection.state.DATA
            const seen = { stored: [], replies: [], commands: [], data_done: 0 }
            conn.transaction = {
                data_bytes: 0,
                notes: {},
                header: { get_all: () => [] },
                header_lines: [],
                add_header() {},
                add_data: (l) => seen.stored.push(String(l)),
                end_data: () => new Promise(() => {}),
            }
            conn.auth_results = () => ''
            conn.auth_results_clean = () => {}
            const respond = conn.respond.bind(conn)
            conn.respond = (code, msg, cb) => {
                seen.replies.push(code)
                respond(code, msg, cb)
            }
            const data_done = conn.data_done.bind(conn)
            conn.data_done = () => {
                seen.data_done++
                data_done()
            }
            conn.cmd_mail = (args) => seen.commands.push(`MAIL ${args}`)
            return seen
        }

        it('does not end DATA at <LF>.<CRLF>, and drops the connection', () => {
            const seen = enterData()
            t.connection.process_data(Buffer.from('body\n.\r\nMAIL FROM:<forged@example.com>\r\n'))
            assert.equal(seen.data_done, 0, 'the dot after a bare LF is not a terminator')
            assert.deepEqual(seen.replies, [451])
            assert.ok(t.connection.state >= constants.connection.state.DISCONNECTING, 'connection dropped')
            assert.deepEqual(seen.commands, [], 'the smuggled MAIL FROM never runs')
            assert.deepEqual(seen.stored, [], 'the bare-LF line is not stored as content')
        })

        it('keeps a 1000-octet text line intact (RFC 5321 §4.5.3.1.6)', () => {
            const seen = enterData()
            const line = `${'x'.repeat(998)}\r\n`
            t.connection.process_data(Buffer.from(`${line}.\r\n`))
            assert.deepEqual(seen.stored, [line])
            assert.equal(t.connection.transaction.notes.data_line_length_exceeded, undefined)
        })

        it('does not count the dot added by dot-stuffing toward the limit', () => {
            const seen = enterData()
            const line = `..${'x'.repeat(997)}\r\n`
            t.connection.process_data(Buffer.from(`${line}.\r\n`))
            assert.deepEqual(seen.stored, [line])
            assert.equal(t.connection.transaction.notes.data_line_length_exceeded, undefined)
        })

        it('wraps a text line longer than 1000 octets', () => {
            const seen = enterData()
            t.connection.process_data(Buffer.from(`${'x'.repeat(999)}\r\n.\r\n`))
            assert.deepEqual(seen.stored, [`${'x'.repeat(998)}\r\n`, ' x\r\n'])
            assert.equal(t.connection.transaction.notes.data_line_length_exceeded, true)
        })

        it('leaves a CRLF line and a real terminator untouched', () => {
            const seen = enterData()
            t.connection.process_data(Buffer.from('body\r\n.\r\n'))
            assert.deepEqual(seen.stored, ['body\r\n'])
            assert.equal(seen.data_done, 1)
            assert.deepEqual(seen.replies, [])
        })

        it('accepts DATA after its own folded Received header', async () => {
            const conn = t.connection
            conn.client = { write() {}, end() {}, destroy() {}, pause() {}, resume() {} }
            const replies = []
            const respond = conn.respond.bind(conn)
            conn.respond = (code, msg, cb) => {
                replies.push(code)
                respond(code, msg, cb)
            }
            const run_hooks = plugins.run_hooks
            plugins.run_hooks = (hook, c) => {
                if (hook === 'data') c.data_respond(constants.cont)
            }
            try {
                await conn.init_transaction()
                conn.transaction.mail_from = new Address('<a@example.com>')
                conn.transaction.rcpt_to = [new Address('<b@example.com>')]
                conn.cmd_data()
                conn.process_data(Buffer.from('Subject: x\r\n\r\nbody\r\n'))

                assert.deepEqual(replies, [354])
                assert.equal(conn.state, constants.connection.state.DATA)
                assert.match(conn.transaction.header.get('Received'), /\n\tby /)
            } finally {
                plugins.run_hooks = run_hooks
            }
        })

        it('ends DATA at .<CR><CR><LF>, as Postfix does', () => {
            const seen = enterData()
            t.connection.process_data(Buffer.from('body\r\n.\r\r\nMAIL FROM:<forged@example.com>\r\n'))
            assert.equal(seen.data_done, 1)
            assert.deepEqual(seen.stored, ['body\r\n'], 'the dot line is not stored as content')
            assert.deepEqual(seen.commands, [], 'the smuggled MAIL FROM never runs')
        })

        it('collapses doubled CRs before LF to CRLF', () => {
            const seen = enterData()
            t.connection.process_data(Buffer.from('one\r\r\n\r\r\r\ntwo\r\n.\r\n'))
            assert.deepEqual(seen.stored, ['one\r\n', '\r\n', 'two\r\n'])
            assert.equal(seen.data_done, 1)
            assert.deepEqual(seen.replies, [])
        })

        for (const input of ['body\r.\r\n', 'a\rb\r\n', '.\r.\r\n']) {
            it(`drops the connection on a bare CR: ${JSON.stringify(input)}`, () => {
                const seen = enterData()
                t.connection.process_data(Buffer.from(`${input}MAIL FROM:<forged@example.com>\r\n`))
                assert.equal(seen.data_done, 0)
                assert.deepEqual(seen.replies, [451])
                assert.ok(t.connection.state >= constants.connection.state.DISCONNECTING, 'connection dropped')
                assert.deepEqual(seen.commands, [])
                assert.deepEqual(seen.stored, [], 'the bare-CR line is not stored as content')
            })
        }

        // GHSA-cj9m-j47q-fvm4
        for (const input of ['body\r\n\0.\r\n', 'a\0b\r\n', '\0\r\n']) {
            it(`drops the connection on a NUL: ${JSON.stringify(input)}`, () => {
                const seen = enterData()
                t.connection.process_data(Buffer.from(`${input}MAIL FROM:<forged@example.com>\r\n.\r\n`))
                assert.equal(seen.data_done, 0)
                assert.deepEqual(seen.replies, [554])
                assert.ok(t.connection.state >= constants.connection.state.DISCONNECTING, 'connection dropped')
                assert.deepEqual(seen.commands, [])
                assert.ok(!seen.stored.some((l) => l.includes('\0')), 'the NUL line is not stored as content')
                assert.ok(!seen.stored.some((l) => l.includes('forged')), 'nothing after it is stored')
            })
        }
    })

    // GHSA-rp4q-8m6x-c43c receiving side: commands pipelined after end-of-DATA are the
    // sink for dot-stuffing smuggling. data_done soft-pauses (keeps reading, but
    // PAUSE_DATA stops processing) so current_data reliably holds anything pipelined
    // before the reply. Those bytes may be attacker-authored, so respond() runs none of
    // them -- not even the RSET/MAIL FROM that RFC 2920 sec 3.1 would allow here -- and
    // answers 503 per complete command, since sec 3.1 correlates responses by count.
    describe('pipelining after end of DATA', () => {
        const states = constants.connection.state
        beforeEach(setUp)

        // drives the real _process_data/process_line/data_done path into the post-DATA
        // window; end_data is async in reality, so leaving its promise pending is what
        // holds the connection there
        const enterDataWindow = () => {
            t.connection.transaction = {
                data_bytes: 0,
                notes: {},
                header: { get_all: () => [] },
                header_lines: [],
                add_header() {},
                add_data() {},
                end_data: () => new Promise(() => {}),
            }
            t.connection.auth_results = () => ''
            t.connection.auth_results_clean = () => {}
            t.connection.state = states.DATA
            t.connection.esmtp = true
        }

        const armReply = ({ current = null } = {}) => {
            enterDataWindow()
            t.connection.data_done()
            t.connection.current_data = current
            const calls = { written: '', disconnect: 0, funcRan: 0 }
            t.connection.client = {
                write(buf) {
                    calls.written += buf
                },
            }
            t.connection.disconnect = () => {
                calls.disconnect++
            }
            t.connection._process_data = () => {}
            return calls
        }

        const repliesOf = (calls) => calls.written.trim().split('\r\n')

        it('refuses a smuggled command group, preserving the reply and bookkeeping', () => {
            const smuggled = 'MAIL FROM:<evil@x>\r\nRCPT TO:<victim@y>\r\nDATA\r\n'
            const calls = armReply({ current: Buffer.from(smuggled) })
            t.connection.respond(250, 'Message Queued', () => {
                calls.funcRan++
            })
            const replies = repliesOf(calls)
            assert.match(replies[0], /^250 /, 'true reply preserved (no false 554)')
            assert.deepEqual(
                replies.slice(1).map((r) => r.slice(0, 3)),
                ['503', '503', '503'],
                'one 503 per smuggled command',
            )
            assert.equal(calls.funcRan, 1, 'completion bookkeeping runs')
            assert.equal(calls.disconnect, 0, 'connection kept for reuse')
            assert.equal(t.connection.current_data, null, 'smuggled group never runs')
            assert.equal(t.connection.awaiting_data_reply, false)
        })

        // RFC 2920 sec 3.1 would allow this group, but we cannot tell it apart from a
        // smuggled one, so it is refused rather than run
        it('refuses a pipelined RSET/MAIL FROM, answering each with 503', () => {
            const calls = armReply({ current: Buffer.from('RSET\r\nMAIL FROM:<next@ok>\r\n') })
            t.connection.respond(250, 'Message Queued', () => {
                calls.funcRan++
            })
            const replies = repliesOf(calls)
            assert.match(replies[0], /^250 /)
            assert.deepEqual(
                replies.slice(1).map((r) => r.slice(0, 3)),
                ['503', '503'],
                'response count matches command count',
            )
            assert.equal(calls.funcRan, 1)
            assert.equal(t.connection.current_data, null, 'not run')
        })

        it('a plugin that pauses and resumes after end of DATA does not reopen the message', async () => {
            enterDataWindow()
            const conn = t.connection
            const added = []
            conn.transaction.add_data = (line) => added.push(line.toString())
            const socket = { pause: 0, written: '' }
            conn.client.pause = () => socket.pause++
            conn.client.write = (buf) => (socket.written += buf)

            conn.process_data(Buffer.from('body\r\n.\r\nEVIL\r\n'))
            conn.pause()
            conn.process_data(Buffer.from('MAIL FROM:<evil@example.com>\r\n.\r\n'))
            conn.resume()
            conn.resume()
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(conn.state, states.PAUSE_DATA)
            assert.deepEqual(added, ['body\r\n'])
            assert.equal(socket.pause, 0, 'the socket keeps reading, so the reply can count the commands')

            conn.respond(250, 'Message Queued')
            assert.deepEqual(
                socket.written
                    .trim()
                    .split('\r\n')
                    .map((r) => r.slice(0, 3)),
                ['250', '503', '503', '503'],
            )
            assert.equal(conn.state, states.CMD)
        })

        it('answers only the DATA reply when a compliant client pipelines nothing', () => {
            const calls = armReply()
            t.connection.respond(250, 'Message Queued')
            assert.deepEqual(repliesOf(calls), ['250 Message Queued'], 'no spurious 503')
            assert.equal(t.connection.awaiting_data_reply, false, 'flag cleared')
        })

        it('counts only complete commands, discarding a trailing partial', () => {
            const calls = armReply({ current: Buffer.from('MAIL FROM:<a@b>\r\nRSE') })
            t.connection.respond(250, 'Message Queued')
            const replies = repliesOf(calls)
            assert.equal(replies.length, 2, 'one 503 for the one complete command')
            assert.match(replies[1], /^503 /)
            assert.equal(t.connection.current_data, null, 'partial bytes discarded too')
        })

        // a command longer than line_length must still be counted; otherwise respond()
        // emits fewer 503s than commands and the client's response correlation desyncs
        it('answers a 503 for an overlong pipelined command', () => {
            const big = `MAIL FROM:<${'a'.repeat(600)}@x>\r\n` // > cfg.max.line_length
            const calls = armReply({ current: Buffer.from(`${big}RCPT TO:<v@y>\r\nDATA\r\n`) })
            t.connection.respond(250, 'Message Queued')
            const codes = repliesOf(calls).map((r) => r.slice(0, 3))
            assert.deepEqual(codes, ['250', '503', '503', '503'], 'one 503 per command, overlong included')
        })

        it('preserves a deny reply too (no result rewrite)', () => {
            const calls = armReply({ current: Buffer.from('MAIL FROM:<a@b>\r\n') })
            t.connection.respond(550, 'Message denied')
            assert.match(repliesOf(calls)[0], /^550 /)
            assert.equal(calls.disconnect, 0)
        })

        it('leaves ordinary replies untouched (flag not set)', () => {
            const calls = armReply({ current: Buffer.from('MAIL FROM:<x@y>\r\n') })
            t.connection.state = states.CMD
            t.connection.respond(250, 'OK')
            assert.deepEqual(repliesOf(calls), ['250 OK'])
            assert.ok(t.connection.current_data?.length, 'ordinary reply leaves current_data alone')
        })

        // a pipelined QUIT cannot smuggle a transaction, but it is refused with everything
        // else so the window has no exceptions to reason about
        it('refuses a pipelined QUIT instead of closing the session', (tc, done) => {
            const calls = armReply({ current: Buffer.from('QUIT\r\n') })
            t.connection.respond(250, 'Message Queued')
            setImmediate(() => {
                const replies = repliesOf(calls)
                assert.match(replies[0], /^250 /)
                assert.match(replies[1], /^503 /, 'QUIT answered, not silently dropped')
                assert.ok(!replies.some((r) => r.startsWith('221')), 'session not closed by the pipelined QUIT')
                done()
            })
        })

        it('data_done soft-pauses (does not client.pause) and arms the reply window', () => {
            let clientPaused = false
            enterDataWindow()
            let ended = false
            t.connection.transaction.end_data = () => {
                ended = true
                return new Promise(() => {})
            }
            t.connection.client = {
                pause() {
                    clientPaused = true
                },
            }
            t.connection.data_done()
            assert.equal(t.connection.state, states.PAUSE_DATA, 'processing gated')
            assert.equal(clientPaused, false, 'socket kept reading (no hard pause)')
            assert.equal(t.connection.awaiting_data_reply, true, 'reply window armed')
            assert.equal(ended, true, 'no premature reject; end_data runs')
        })

        describe('when end_data fails', () => {
            let unhandled, replies, onUnhandled

            beforeEach(() => {
                enterDataWindow()
                t.connection.client = { pause() {} }
                unhandled = []
                replies = []
                onUnhandled = (err) => unhandled.push(err)
                process.on('unhandledRejection', onUnhandled)
                t.connection.logerror = () => {}
                t.connection.respond = (code, _msg, cb) => {
                    replies.push(code)
                    if (cb) cb()
                }
                t.connection.disconnect = () => {
                    t.connection.state = states.DISCONNECTING
                }
            })

            afterEach(() => {
                process.off('unhandledRejection', onUnhandled)
            })

            it('a spool write failure, already answered by the stream listener, gets no second reply', async () => {
                t.connection.transaction.end_data = () => {
                    // the message stream's 'error' listener runs before the rejection is seen
                    t.connection.respond(421, 'Internal Server Error', () => t.connection.disconnect())
                    return Promise.reject(new Error('ENOSPC'))
                }
                const logged = []
                t.connection.logdebug = (msg) => logged.push(msg)
                t.connection.data_done()
                await new Promise(setImmediate)
                assert.deepEqual(replies, [421])
                assert.deepEqual(unhandled, [])
                assert.equal(t.connection.transaction.data_post_start, undefined)
                assert.deepEqual(logged, ['end_data failed: ENOSPC'])
            })

            it('any other failure answers 421 and disconnects', async () => {
                t.connection.transaction.end_data = () => Promise.reject(new Error('parse failed'))
                t.connection.data_done()
                await new Promise(setImmediate)
                assert.deepEqual(replies, [421])
                assert.equal(t.connection.state, states.DISCONNECTING)
                assert.deepEqual(unhandled, [])
            })
        })

        it('caps a post-DATA flood and disconnects', () => {
            let disconnected = 0
            enterDataWindow()
            t.connection.data_done()
            t.connection.current_data = null
            t.connection._process_data = () => {}
            t.connection.disconnect = () => {
                disconnected++
            }
            t.connection.process_data(Buffer.alloc(9000, 0x41)) // > MAX_POST_DATA_BYTES
            assert.equal(disconnected, 1, 'flood dropped')
            assert.equal(t.connection.current_data, null)
        })

        it('caps a flood arriving in the same read as the end-of-DATA terminator', () => {
            let disconnected = 0
            enterDataWindow()
            t.connection.disconnect = () => {
                disconnected++
            }
            t.connection.process_data(Buffer.concat([Buffer.from('.\r\n'), Buffer.alloc(9000, 0x41)]))
            assert.equal(t.connection.state, states.PAUSE_DATA, 'real terminator parse soft-paused')
            assert.equal(t.connection.awaiting_data_reply, true, 'window armed mid-read')
            assert.equal(disconnected, 1, 'flood dropped on the arming read')
            assert.equal(t.connection.current_data, null)
        })

        it('does not charge pipelined bytes against the DATA line length limit', () => {
            enterDataWindow()
            // under MAX_POST_DATA_BYTES, so the flood cap leaves these bytes buffered
            t.connection.process_data(Buffer.concat([Buffer.from('.\r\n'), Buffer.alloc(5000, 0x41)]))
            assert.equal(t.connection.awaiting_data_reply, true)
            assert.equal(
                t.connection.transaction.notes.data_line_length_exceeded,
                undefined,
                'completed transaction not flagged by post-DATA bytes',
            )
            assert.equal(t.connection.current_data.length, 5000, 'buffer left unwrapped')
        })

        it('is one-shot: a compliant next command after the DATA reply is normal', () => {
            const calls = armReply()
            t.connection.respond(250, 'Message Queued') // the DATA reply
            assert.equal(t.connection.awaiting_data_reply, false, 'flag cleared')
            t.connection.current_data = Buffer.from('MAIL FROM:<next@ok>\r\n')
            calls.written = ''
            t.connection.respond(250, 'sender OK')
            assert.deepEqual(repliesOf(calls), ['250 sender OK'])
            assert.ok(t.connection.current_data?.length, 'next command left for normal processing')
        })
    })

    describe('pipelined command scheduling', () => {
        beforeEach(setUp)

        // respond() used to call _process_data() directly, so a group of N pipelined
        // commands nested N respond() frames before any of them unwound
        it('defers buffered commands so respond does not recurse', () => {
            const conn = t.connection
            conn.client = { write() {}, destroy() {}, pause() {}, resume() {} }
            conn.esmtp = true
            conn.state = constants.connection.state.CMD
            conn.current_data = Buffer.from('HELP\r\n'.repeat(6))

            let depth = 0
            let deepest = 0
            const process_data = conn._process_data.bind(conn)
            conn._process_data = () => {
                deepest = Math.max(deepest, ++depth)
                try {
                    process_data()
                } finally {
                    depth--
                }
            }

            conn._process_data()
            assert.equal(deepest, 1, 'each reply unwinds before the next command runs')
        })
    })

    describe('pipelining backlog', () => {
        const states = constants.connection.state
        beforeEach(setUp)

        // a socket whose writes complete only on release(), as when the peer is not reading
        const connectSlowReader = () => {
            const pending = []
            let written = ''
            const client = new Duplex({
                read() {},
                write(chunk, _enc, cb) {
                    written += chunk
                    pending.push(cb)
                },
            })
            Object.assign(client, {
                remoteAddress: '192.0.2.1',
                remotePort: 2525,
                localAddress: '192.0.2.2',
                localPort: 25,
            })
            const run_hooks = plugins.run_hooks
            plugins.run_hooks = () => {} // skip the connect hooks
            let conn
            try {
                conn = connection.createConnection(client, makeServer(), Server.cfg)
            } finally {
                plugins.run_hooks = run_hooks
            }
            conn.state = states.CMD
            conn.esmtp = true
            return {
                conn,
                client,
                replies: () => written.split('\r\n').length - 1,
                release() {
                    while (pending.length) pending.shift()()
                },
            }
        }

        it('stops answering a client that does not read its replies', async () => {
            const { conn, client } = connectSlowReader()
            const chunk = Buffer.from('HELP\r\n'.repeat(10000))
            for (let i = 0; i < 8; i++) {
                conn.process_data(chunk)
                await new Promise(setImmediate)
            }
            assert.ok(client.writableLength < 2 * client.writableHighWaterMark, 'unread replies bounded')
            assert.equal(conn.state, states.CMD, 'still connected')
            assert.ok(conn.current_data.length, 'later commands held')
        })

        it('answers the held commands once the client reads', async () => {
            const { conn, replies, release } = connectSlowReader()
            conn.process_data(Buffer.from('HELP\r\n'.repeat(10000)))
            for (let i = 0; i < 1000 && replies() < 10000; i++) {
                release()
                await new Promise(setImmediate)
            }
            assert.equal(replies(), 10000)
        })

        it('drops a client that pipelines without limit while a hook runs', () => {
            const conn = t.connection
            let destroyed = false
            conn.client = { ...makeClient(), end() {}, destroy: () => (destroyed = true) }
            conn.state = states.PAUSE_SMTP
            conn.esmtp = true
            const chunk = Buffer.from('RSET\r\n'.repeat(10000))
            for (let i = 0; i < 64 && conn.state < states.DISCONNECTING; i++) conn.process_data(chunk)
            assert.ok(conn.state >= states.DISCONNECTING, 'disconnected')
            assert.ok(destroyed)
            assert.equal(conn.current_data, null)
        })

        it('holds the lines of an early talker until the hook answers, without spinning', async () => {
            const { conn, replies, release } = connectSlowReader()
            conn.state = states.PAUSE_SMTP
            conn.esmtp = false
            for (let i = 0; i < 100; i++) conn.process_data(Buffer.from('HELP\r\n'))

            const process_data = conn._process_data
            let runs = 0
            conn._process_data = function () {
                runs++
                return process_data.call(this)
            }
            try {
                await new Promise(setImmediate)
                assert.equal(runs, 0, 'nothing runs while the hook is pending')
            } catch (err) {
                conn.state = states.DISCONNECTED // ends the loops, which would hold the test process open
                throw err
            }
            assert.equal(conn.early_talker, true)

            conn.respond(250, 'hook answered')
            for (let i = 0; i < 1000 && replies() < 101; i++) {
                release()
                await new Promise(setImmediate)
            }
            assert.equal(replies(), 101)
        })

        it('keeps a large pipeline group while a hook runs', () => {
            const conn = t.connection
            conn.client = { ...makeClient(), end() {} }
            conn.state = states.PAUSE_SMTP
            conn.esmtp = true
            const group = `MAIL FROM:<a@example.com>\r\n${'RCPT TO:<recipient@example.com>\r\n'.repeat(5000)}DATA\r\n`
            conn.process_data(Buffer.from(group))
            assert.equal(conn.state, states.PAUSE_SMTP)
            assert.equal(conn.current_data.length, group.length)
        })
    })

    describe('header injection', () => {
        beforeEach(setUp)

        for (const host of ['evil\rINJECTED', 'evil\r\nINJECTED', 'evil)NOTE-INJECTED(x']) {
            for (const verb of ['helo', 'ehlo']) {
                it(`cmd_${verb} rejects ${JSON.stringify(host)}`, () => {
                    const r = t.connection[`cmd_${verb}`](host)
                    assert.match(String(r), /^501/)
                    assert.equal(t.connection.hello.host, null)
                    assert.deepEqual(t.connection.results.get('helo').fail, ['invalid_host'])
                })
            }
        }

        for (const port of [587, 465]) {
            it(`cmd_ehlo on ${port} takes the address literal for an invalid name`, () => {
                t.connection.remote.ip = '192.0.2.1'
                t.connection.local.port = port
                const infos = []
                t.connection.loginfo = (msg) => infos.push(msg)
                t.connection.cmd_ehlo('evil)NOTE-INJECTED(x')
                assert.equal(t.connection.hello.host, '[192.0.2.1]')
                assert.deepEqual(infos, ['ignoring invalid EHLO name: "evil)NOTE-INJECTED(x"'])
                assert.deepEqual(t.connection.results.get('helo').fail, ['invalid_host'])
                t.connection.transaction = { uuid: 'txn-1', mail_from: { format: () => '<a@example.com>' } }
                assert.match(t.connection.received_line(), /^from \[192\.0\.2\.1\] /)
            })
        }

        it('cmd_ehlo on 587 logs an invalid name without its control characters', () => {
            t.connection.local.port = 587
            const infos = []
            t.connection.loginfo = (msg) => infos.push(msg)
            t.connection.cmd_ehlo('evil\x1b[2J\u009b31mx')
            assert.deepEqual(infos, ['ignoring invalid EHLO name: "evil?[2J?31mx"'])
        })

        it('cmd_helo on 587 tags an IPv6 address literal', () => {
            t.connection.remote.ip = '2001:db8::1'
            t.connection.local.port = 587
            t.connection.cmd_helo('user@example.com')
            assert.equal(t.connection.hello.host, '[IPv6:2001:db8::1]')
        })

        it('cmd_ehlo on 25 rejects an invalid name', () => {
            t.connection.local.port = 25
            assert.match(String(t.connection.cmd_ehlo('ssl://mail.example.com')), /^501/)
            assert.equal(t.connection.hello.host, null)
        })

        it('auth_results strips CR/LF so it cannot inject a header', () => {
            const out = t.connection.auth_results('auth=fail smtp.auth=evil\r\nInjected-Header: pwned')
            assert.ok(!out.includes('\r\nInjected-Header:'))
            // the only CRLF present is the legitimate folding (;\r\n\t)
            assert.equal(out.replace(/;\r\n\t/g, '').includes('\r'), false)
            assert.equal(out.replace(/;\r\n\t/g, '').includes('\n'), false)
        })
    })

    describe('socket events', () => {
        const { CMD, DISCONNECTING, DISCONNECTED } = constants.connection.state

        const connect = (tc, overrides = {}) => {
            const hooks = []
            tc.mock.method(plugins, 'run_hooks', (hook) => hooks.push(hook))
            const client = Object.assign(
                new EventEmitter(),
                {
                    remoteAddress: '192.0.2.1',
                    remotePort: 2525,
                    localAddress: '192.0.2.2',
                    localPort: 25,
                    written: '',
                    destroyed: false,
                    write(buf) {
                        this.written += buf
                    },
                    destroy() {
                        this.destroyed = true
                    },
                    pause() {},
                    resume() {},
                },
                overrides,
            )
            const conn = connection.createConnection(client, makeServer(), Server.cfg)
            return { conn, client, hooks }
        }

        for (const [event, closed] of [
            ['end', true],
            ['close', true],
            ['error', false],
        ]) {
            it(`'${event}' ends the session`, (tc) => {
                const { conn, client, hooks } = connect(tc)
                conn.state = CMD
                client.emit(event, new Error('ECONNRESET'))
                assert.equal(conn.state, DISCONNECTING)
                assert.equal(conn.remote.closed, closed)
                assert.ok(hooks.includes('disconnect'))
            })
        }

        it('ignores a close once disconnecting', (tc) => {
            const { conn, client } = connect(tc)
            conn.state = DISCONNECTING
            client.emit('close')
            assert.equal(conn.remote.closed, false)
        })

        it('answers an idle timeout with 421 and disconnects (RFC 5321 §4.5.3.2)', (tc) => {
            const { conn, client } = connect(tc)
            conn.state = CMD
            client.emit('timeout')
            assert.equal(client.written, '421 timeout\r\n')
            assert.equal(conn.state, DISCONNECTING)
        })

        for (const [state, destroyed] of [
            [DISCONNECTING, false],
            [DISCONNECTED, true],
        ]) {
            it(`sends nothing on a timeout in state ${state}, destroyed: ${destroyed}`, (tc) => {
                const { conn, client } = connect(tc)
                conn.state = state
                client.emit('timeout')
                assert.equal(client.written, '')
                assert.equal(client.destroyed, destroyed)
            })
        }

        it('answers commands from data and drain events', (tc) => {
            const { conn, client } = connect(tc)
            conn.state = CMD
            client.emit('data', Buffer.from('HELP\r\n'))
            assert.match(client.written, /^214 /)

            client.written = ''
            conn.state = CMD
            conn.current_data = Buffer.from('HELP\r\n')
            client.emit('drain')
            assert.match(client.written, /^214 /)
        })

        it('starts the session once a direct TLS client was proxied', (tc) => {
            const { conn, hooks } = connect(tc, { haraka_smtps: { proxy: true } })
            assert.equal(conn.proxy.allowed, true)
            assert.ok(!hooks.includes('connect_init'))
        })

        it('runs connect_init when a trusted PROXY peer sent direct TLS', (tc) => {
            const { conn, hooks } = connect(tc, { haraka_smtps: { peer_allowed: true } })
            assert.equal(conn.proxy.allowed, false)
            assert.ok(hooks.includes('connect_init'))
        })

        it('waits 30 seconds for the PROXY header of a haproxy host', (tc) => {
            tc.mock.timers.enable({ apis: ['setTimeout'] })
            const saved = net_utils.config
            net_utils.set_config(
                config.module_config(
                    import.meta.dirname,
                    path.join(import.meta.dirname, 'fixtures', 'haproxy_allowed'),
                ),
            )
            try {
                const { conn, client, hooks } = connect(tc, { remoteAddress: '127.0.0.1' })
                assert.equal(conn.proxy.allowed, true)
                assert.ok(!hooks.includes('connect_init'))

                tc.mock.timers.tick(29_999)
                assert.equal(client.written, '')
                tc.mock.timers.tick(1)
                assert.equal(client.written, '421 PROXY timeout\r\n')
                assert.equal(conn.state, DISCONNECTING)
            } finally {
                net_utils.set_config(saved)
            }
        })
    })

    describe('setTLS', () => {
        beforeEach(setUp)

        it('records the TLS session and forgets the pre-TLS greeting (RFC 3207 §4.2)', () => {
            const conn = t.connection
            conn.hello.host = 'before.tls'
            const cipher = { name: 'TLS_AES_256_GCM_SHA384', version: 'TLSv1.3' }
            conn.setTLS({ cipher, verified: true, verifyError: undefined })
            assert.equal(conn.hello.host, undefined)
            assert.equal(conn.tls.enabled, true)
            assert.equal(conn.tls.verified, true)
            assert.deepEqual(conn.tls.cipher, cipher)
            assert.deepEqual(conn.notes.tls, {
                authorized: true,
                authorizationError: undefined,
                cipher,
                peerCertificate: undefined,
            })
        })

        it('withdraws the STARTTLS advertisement', () => {
            const conn = t.connection
            conn.tls.advertised = true
            conn.setTLS({ verified: false })
            assert.equal(conn.tls.advertised, false)
        })
    })

    describe('AUTH exchange state (RFC 4954)', () => {
        const { CMD } = constants.connection.state
        let answer

        beforeEach(setUp)

        const send = (tc, line) => {
            const seen = recordVerdicts(tc)
            t.connection.state = CMD
            t.connection.process_line(Buffer.from(`${line}\r\n`))
            const { hooks } = seen
            t.connection.unrecognized_command_respond(...answer)
            return { hooks, codes: seen.codes }
        }

        for (const [name, retval] of [
            ['an unhandled line', constants.cont],
            ['a DENY', constants.deny],
            ['a plugin timeout', constants.denysoft],
        ]) {
            it(`${name} ends the exchange`, (tc) => {
                t.connection.notes.authenticating = true
                answer = [retval]
                send(tc, 'AUTH FOO')
                assert.equal(t.connection.notes.authenticating, false)
            })
        }

        it('454 when a hook times out on an AUTH command or a challenge response', (tc) => {
            answer = [constants.denysoft, 'plugin timeout']
            assert.deepEqual(send(tc, 'AUTH PLAIN abc').codes, [454])
            t.connection.notes.authenticating = true
            assert.deepEqual(send(tc, 'c2VjcmV0').codes, [454])
            assert.equal(t.connection.errors, 0)
        })

        it('500 when a hook times out on another unrecognized command', (tc) => {
            answer = [constants.denysoft]
            assert.deepEqual(send(tc, 'BOGUS').codes, [500])
        })
    })

    describe('HELO and EHLO session state', () => {
        beforeEach(setUp)

        it('HELO drops the extensions an earlier EHLO offered', (tc) => {
            const conn = t.connection
            const seen = recordVerdicts(tc)
            conn.esmtp = true
            conn.capabilities = ['mx.example Hello', 'SIZE 1000']
            conn.cmd_helo('client.example')
            assert.equal(conn.esmtp, false)
            assert.deepEqual(conn.capabilities, []) // a late capabilities hook may still push
            conn.cmd_mail('FROM:<a@example.com> SIZE=100')
            assert.deepEqual(seen.codes, [555])
        })

        it('EHLO decodes UTF-8 again after MAIL in a HELO session', (tc) => {
            recordVerdicts(tc)
            t.connection.encoding = 'binary'
            t.connection.cmd_ehlo('client.example')
            assert.equal(t.connection.encoding, 'utf8')
        })
    })

    describe('process_line', () => {
        const { CMD, PAUSE, PAUSE_SMTP, DISCONNECTING } = constants.connection.state
        beforeEach(setUp)

        it('ignores input after disconnecting', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.state = DISCONNECTING
            t.connection.current_data = null
            t.connection.process_line(Buffer.from('HELP\r\n'))
            t.connection.process_data(Buffer.from('HELP\r\n'))
            assert.deepEqual(seen.codes, [])
            assert.equal(t.connection.current_data, null)
        })

        it('answers a TLS ClientHello on a plaintext port with 501 and disconnects', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.state = CMD
            t.connection.current_data = Buffer.from('more handshake')
            t.connection.process_line(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0xa5, 0x0d, 0x0a]))
            assert.deepEqual(seen.codes, [501])
            assert.equal(seen.disconnect, 1)
            assert.equal(t.connection.current_data, null)
        })

        it('answers 8-bit input after HELO with 501', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.state = CMD
            t.connection.hello.verb = 'HELO'
            t.connection.process_line(Buffer.from('MAIL FROM:<jösé@example.com>\r\n'))
            assert.deepEqual(seen.codes, [501])
            assert.deepEqual(seen.hooks, [])
        })

        it('answers 421 and disconnects when a command throws', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.state = CMD
            t.connection.cmd_help = () => {
                throw new Error('boom')
            }
            t.connection.process_line(Buffer.from('HELP\r\n'))
            assert.deepEqual(seen.codes, [421])
            assert.equal(seen.disconnect, 1)
        })

        for (const [line, params] of [
            ['XYZZY plugh\r\n', ['XYZZY', 'plugh']],
            ['NOOP x\ry\r\n', ['NOOP x\ry']],
        ]) {
            it(`passes ${JSON.stringify(line)} to the unrecognized_command hook`, (tc) => {
                const seen = recordVerdicts(tc)
                t.connection.state = CMD
                t.connection.process_line(Buffer.from(line))
                assert.deepEqual(seen.hooks, ['unrecognized_command'])
                assert.deepEqual(seen.params, [params])
            })
        }

        for (const line of ['NOOP\r\n', 'RSET\r\n', 'HELP\r\n']) {
            it(`hands ${line.trim()} during an AUTH challenge to unrecognized_command (RFC 4954 §4)`, (tc) => {
                const seen = recordVerdicts(tc)
                t.connection.state = CMD
                t.connection.notes.authenticating = true
                t.connection.notes.auth_method = 'PLAIN'
                t.connection.process_line(Buffer.from(line))
                assert.deepEqual(seen.hooks, ['unrecognized_command'])
                assert.deepEqual(seen.params, [[line.trim(), '']])
                assert.deepEqual(seen.codes, [])
            })
        }

        it('still allows QUIT during an AUTH challenge', () => {
            const conn = t.connection
            let quit = false
            conn.state = CMD
            conn.notes.authenticating = true
            conn.cmd_quit = () => (quit = true)
            conn.process_line(Buffer.from('QUIT\r\n'))
            assert.equal(quit, true)
        })

        it('drops a line while a hook runs', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.state = PAUSE_SMTP
            t.connection.process_line(Buffer.from('HELP\r\n'))
            assert.deepEqual(seen.codes, [])
            assert.deepEqual(seen.hooks, [])
        })

        it('throws in a state that takes no lines', () => {
            t.connection.state = PAUSE
            assert.throws(() => t.connection.process_line(Buffer.from('HELP\r\n')), /unknown state/)
        })

        it('treats a command after a non-groupable one as early talking (RFC 2920 §3.1)', () => {
            const conn = t.connection
            conn.state = PAUSE_SMTP
            conn.esmtp = true
            conn.current_data = Buffer.from('HELP\r\nRSET\r\n')
            conn._process_data()
            assert.equal(conn.early_talker, true)
            assert.equal(conn.pipelining, false)
            assert.equal(conn.current_data.length, 12)
        })
    })

    describe('respond to the client', () => {
        beforeEach(setUp)

        it('sends an empty AUTH challenge as 334 (RFC 4954 §4)', () => {
            assert.match(t.connection.respond(334, ''), /^334 +\r\n$/)
        })

        it('disconnects when the socket write throws', () => {
            const conn = t.connection
            let disconnected = 0
            conn.disconnect = () => disconnected++
            conn.client.write = () => {
                throw new Error('EPIPE')
            }
            conn.respond(250, 'OK')
            assert.equal(disconnected, 1)
            assert.equal(conn.last_response, null)
        })

        it('disconnect_respond ends the socket and records the duration', () => {
            const conn = t.connection
            let ended = false
            conn.client.end = () => (ended = true)
            conn.disconnect_respond()
            assert.equal(ended, true)
            assert.equal(conn.state, constants.connection.state.DISCONNECTED)
            assert.equal(typeof conn.results.get('disconnect').duration, 'number')
        })
    })

    describe('transaction lifecycle', () => {
        const { CMD, PAUSE_DATA } = constants.connection.state
        beforeEach(setUp)

        it('holds input while the reset_transaction hook runs', (tc) => {
            const conn = t.connection
            conn.state = CMD
            conn.transaction = transaction.createTransaction('txn-1', connection.cfg)
            let hook_cb
            tc.mock.method(plugins, 'run_hooks', (hook, _conn, cb) => {
                if (hook === 'reset_transaction') hook_cb = cb
            })
            let reset = false
            conn.reset_transaction(() => (reset = true))
            assert.equal(conn.state, PAUSE_DATA)
            assert.equal(reset, false)

            conn.reset_transaction_respond(constants.cont, '', hook_cb)
            assert.equal(reset, true)
            assert.equal(conn.transaction, null)
            assert.equal(conn.state, CMD)
        })

        it('destroys the message when a disconnect interrupts the reset_transaction hook', (tc) => {
            const conn = t.connection
            conn.transaction = transaction.createTransaction('txn-1', connection.cfg)
            const destroy = tc.mock.method(conn.transaction.message_stream, 'destroy')
            const hooks = []
            tc.mock.method(plugins, 'run_hooks', (hook) => hooks.push(hook))
            conn.reset_transaction()
            conn.disconnect()
            assert.equal(destroy.mock.callCount(), 1)
            assert.equal(conn.transaction, null)
            assert.deepEqual(hooks, ['reset_transaction', 'disconnect'])
        })

        it('answers 421 and disconnects on a message_stream error', async (tc) => {
            const seen = recordVerdicts(tc)
            await t.connection.init_transaction()
            t.connection.transaction.message_stream.emit('error', new Error('ENOSPC'))
            assert.deepEqual(seen.codes, [421])
            assert.equal(seen.disconnect, 1)
        })
    })

    describe('session verdicts', () => {
        const { ok, cont, deny, denysoft, denydisconnect, denysoftdisconnect, disconnect } = constants
        const { LOOP } = constants.connection.state
        beforeEach(setUp)

        const outcomes = {
            none: ['', () => {}],
            loop: [', then loops', () => assert.equal(t.connection.state, LOOP)],
            disconnect: [', then disconnects', (seen) => assert.equal(seen.disconnect, 1)],
            keep: [', and keeps the transaction', (seen) => assert.equal(seen.reset, 0)],
            reset: [', then resets the transaction', (seen) => assert.equal(seen.reset, 1)],
            forget_hello: [
                ', then forgets the greeting',
                () => assert.deepEqual(t.connection.hello, { host: null, verb: null }),
            ],
        }

        for (const [method, retval, code, outcome] of [
            ['connect_respond', deny, 554, 'loop'],
            ['connect_respond', denydisconnect, 554, 'disconnect'],
            ['connect_respond', disconnect, 554, 'disconnect'],
            ['connect_respond', denysoft, 421, 'loop'],
            ['connect_respond', denysoftdisconnect, 421, 'disconnect'],
            ['lookup_rdns_respond', deny, 554, 'loop'],
            ['lookup_rdns_respond', denydisconnect, 554, 'disconnect'],
            ['lookup_rdns_respond', disconnect, 554, 'disconnect'],
            ['lookup_rdns_respond', denysoft, 421, 'loop'],
            ['lookup_rdns_respond', denysoftdisconnect, 421, 'disconnect'],
            ['helo_respond', deny, 550, 'forget_hello'],
            ['helo_respond', denydisconnect, 550, 'disconnect'],
            ['helo_respond', denysoft, 450, 'forget_hello'],
            ['ehlo_respond', deny, 550, 'forget_hello'],
            ['ehlo_respond', denydisconnect, 550, 'disconnect'],
            ['ehlo_respond', denysoft, 450, 'forget_hello'],
            ['vrfy_respond', deny, 550, 'keep'],
            ['vrfy_respond', denydisconnect, 550, 'disconnect'],
            ['vrfy_respond', denysoft, 450, 'keep'],
            ['vrfy_respond', denysoftdisconnect, 421, 'disconnect'],
            ['vrfy_respond', ok, 250, 'none'],
            ['vrfy_respond', cont, 252, 'none'],
            ['noop_respond', deny, 500, 'none'],
            ['noop_respond', denydisconnect, 500, 'disconnect'],
            ['noop_respond', cont, 250, 'none'],
            ['unrecognized_command_respond', deny, 500, 'none'],
            ['unrecognized_command_respond', denydisconnect, 521, 'disconnect'],
            ['unrecognized_command_respond', denysoftdisconnect, 421, 'disconnect'],
            ['quit_respond', ok, 221, 'disconnect'],
            ['rset_respond', ok, 250, 'reset'],
            ['max_data_exceeded_respond', denysoft, 450, 'reset'],
            ['data_respond', deny, 554, 'reset'],
            ['data_respond', denydisconnect, 554, 'disconnect'],
            ['data_respond', denysoft, 451, 'reset'],
        ]) {
            const [label, check] = outcomes[outcome]
            it(`${method} answers ${constants.translate(retval)} with ${code}${label}`, (tc) => {
                const seen = recordVerdicts(tc)
                t.connection.hello = { host: 'client.example', verb: 'EHLO' }
                t.connection[method](retval)
                assert.deepEqual(seen.codes, [code])
                if (outcome !== 'disconnect') assert.equal(seen.disconnect, 0)
                check(seen)
            })
        }

        it('unrecognized_command_respond sends nothing for OK and runs the named hook for NEXT_HOOK', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.unrecognized_command_respond(ok)
            t.connection.unrecognized_command_respond(constants.next_hook, 'auth')
            assert.deepEqual(seen.codes, [])
            assert.deepEqual(seen.hooks, ['auth'])
        })

        it('connect_init_respond starts the rDNS lookup', (tc) => {
            const seen = recordVerdicts(tc)
            t.connection.connect_init_respond()
            assert.deepEqual(seen.hooks, ['lookup_rdns'])
        })

        const written = () => {
            let out = ''
            t.connection.client.write = (buf) => (out += buf)
            return () => out
        }

        describe('greeting (RFC 5321 §4.2)', () => {
            const { banner_chars } = connection.cfg.uuid
            const { greeting } = connection.cfg.message
            afterEach(() => {
                connection.cfg.uuid.banner_chars = banner_chars
                connection.cfg.message.greeting = greeting
            })

            it('names the host, then the uuid prefix', () => {
                const conn = t.connection
                const out = written()
                connection.cfg.uuid.banner_chars = 6
                connection.cfg.message.greeting = undefined
                conn.connect_respond(cont)
                assert.equal(
                    out(),
                    `220 ${conn.local.host} ESMTP ${conn.local.info} ready (${conn.uuid.slice(0, 6)})\r\n`,
                )
            })

            it('prefixes a configured multi-line greeting with the host', () => {
                const conn = t.connection
                const out = written()
                connection.cfg.uuid.banner_chars = 4
                connection.cfg.message.greeting = ['Welcome', 'No spam']
                conn.connect_respond(cont)
                assert.equal(
                    out(),
                    `220-${conn.local.host} ESMTP Welcome (${conn.uuid.slice(0, 4)})\r\n220 No spam\r\n`,
                )
            })

            it('sends a plugin message instead', () => {
                const out = written()
                t.connection.connect_respond(cont, 'hi there')
                assert.equal(out(), '220 hi there\r\n')
            })
        })

        it('helo_respond greets the client by its address literal', () => {
            const conn = t.connection
            const out = written()
            conn.remote.ip = '192.0.2.1'
            conn.helo_respond(cont)
            assert.equal(out(), `250 ${conn.local.host} Hello [192.0.2.1], ${connection.cfg.message.helo}\r\n`)
        })

        it('ehlo_respond advertises the core extensions and runs the capabilities hook', (tc) => {
            const seen = recordVerdicts(tc)
            const conn = t.connection
            conn.ehlo_respond(cont)
            assert.deepEqual(conn.capabilities.slice(1), [
                'PIPELINING',
                '8BITMIME',
                'SMTPUTF8',
                `SIZE ${connection.cfg.max.bytes}`,
            ])
            assert.equal(conn.esmtp, true)
            assert.deepEqual(seen.hooks, ['capabilities'])
            assert.deepEqual(seen.codes, [])

            conn.capabilities_respond()
            assert.deepEqual(seen.replies, [conn.capabilities])
        })

        describe('rDNS', () => {
            it('looks up the client when no plugin answers', (tc) => {
                const seen = recordVerdicts(tc)
                tc.mock.method(dns, 'reverse', (ip, cb) => cb(null, ['mail.example.net']))
                t.connection.remote.ip = '192.0.2.1'
                t.connection.lookup_rdns_respond(cont)
                assert.equal(t.connection.remote.host, 'mail.example.net')
                assert.equal(t.connection.remote.info, 'mail.example.net')
                assert.deepEqual(seen.hooks, ['connect'])
            })

            it('records a lookup that throws as DNSERROR', (tc) => {
                const seen = recordVerdicts(tc)
                t.connection.remote.ip = null
                t.connection.lookup_rdns_respond(cont)
                assert.equal(t.connection.remote.host, 'DNSERROR')
                assert.deepEqual(seen.hooks, ['connect'])
            })

            for (const [code, host] of [
                [dns.NOTFOUND, 'NXDOMAIN'],
                [dns.SERVFAIL, 'DNSERROR'],
                [dns.TIMEOUT, 'DNSERROR'],
            ]) {
                it(`records ${code} as ${host}`, (tc) => {
                    recordVerdicts(tc)
                    t.connection.rdns_response(Object.assign(new Error(code), { code }))
                    assert.equal(t.connection.remote.host, host)
                    assert.equal(t.connection.remote.info, host)
                })
            }
        })
    })

    describe('transaction verdicts', () => {
        const { ok, cont, deny, denysoft, denydisconnect, denysoftdisconnect, next_hook } = constants
        beforeEach(setUp)

        for (const [retval, code, action, outcome] of [
            [deny, 550, 'reject', 'reset'],
            [denydisconnect, 550, 'reject', 'disconnect'],
            [denysoft, 450, 'tempfail', 'reset'],
            [denysoftdisconnect, 421, 'tempfail', 'disconnect'],
            [ok, 250, 'accept', 'none'],
        ]) {
            it(`mail_respond answers ${constants.translate(retval)} with ${code} and records ${action}`, (tc) => {
                const seen = recordVerdicts(tc)
                const txn = withTransaction()
                t.connection.mail_respond(retval)
                assert.deepEqual(seen.codes, [code])
                assert.equal(seen.reset, outcome === 'reset' ? 1 : 0)
                assert.equal(seen.disconnect, outcome === 'disconnect' ? 1 : 0)
                const result = txn.results.get('mail_from')
                assert.equal(result.action, action)
                assert.equal(result.address, 'from@example.com')
            })
        }

        for (const [method, retval, code, action, outcome] of [
            ['rcpt_ok_respond', deny, 550, 'reject', 'unwind'],
            ['rcpt_ok_respond', denydisconnect, 550, 'reject', 'disconnect'],
            ['rcpt_ok_respond', denysoft, 450, 'tempfail', 'unwind'],
            ['rcpt_ok_respond', denysoftdisconnect, 421, 'tempfail', 'disconnect'],
            ['rcpt_ok_respond', cont, 250, 'accept', 'keep'],
            ['rcpt_respond', denydisconnect, 550, 'reject', 'disconnect'],
            ['rcpt_respond', denysoft, 450, 'tempfail', 'unwind'],
            ['rcpt_respond', denysoftdisconnect, 421, 'tempfail', 'disconnect'],
            ['rcpt_respond', next_hook, 550, 'reject', 'unwind'],
        ]) {
            it(`${method} answers ${constants.translate(retval)} with ${code} and records ${action}`, (tc) => {
                const seen = recordVerdicts(tc)
                const txn = withTransaction()
                t.connection[method](retval)
                assert.deepEqual(seen.codes, [code])
                assert.equal(t.connection.rcpt_count[action], 1)
                assert.equal(txn.rcpt_count[action], 1)
                assert.equal(seen.disconnect, outcome === 'disconnect' ? 1 : 0)
                assert.equal(txn.rcpt_to.length, outcome === 'unwind' ? 0 : 1)
            })
        }

        it('rcpt_respond accepts for a relaying client when no plugin decides', (tc) => {
            const seen = recordVerdicts(tc)
            withTransaction()
            t.connection.relaying = true
            t.connection.rcpt_respond(cont)
            assert.deepEqual(seen.codes, [])
            assert.deepEqual(seen.hooks, ['rcpt_ok'])
        })

        it('rcpt_respond records the code and reply of a DSN refusal', (tc) => {
            recordVerdicts(tc)
            const txn = withTransaction()
            t.connection.rcpt_respond(deny, DSN.no_such_user())
            assert.deepEqual(txn.results.get('rcpt_to').recipient, [
                { address: 'to@example.com', action: 'reject', msg: '5.1.1 No such user', code: 550 },
            ])
        })

        it('rcpt_ok_respond accepts a duplicate recipient once', (tc) => {
            const seen = recordVerdicts(tc)
            const txn = withTransaction()
            txn.rcpt_to.push(new Address('<to@EXAMPLE.com>'))
            t.connection.rcpt_ok_respond(ok)
            assert.deepEqual(seen.codes, [250])
            assert.deepEqual(
                txn.rcpt_to.map((r) => r.address),
                ['to@example.com'],
            )
        })

        for (const method of ['mail_respond', 'rcpt_respond', 'rcpt_ok_respond', 'data_post_respond']) {
            it(`${method} sends nothing without a transaction`, (tc) => {
                const seen = recordVerdicts(tc)
                t.connection[method](ok)
                assert.deepEqual(seen.codes, [])
            })
        }

        const dataPostTransaction = () => {
            const txn = withTransaction()
            txn.data_post_start = Date.now()
            return txn
        }

        for (const [retval, code, status, outcome] of [
            [deny, 550, 'rejected', 'reset'],
            [denydisconnect, 550, 'rejected', 'disconnect'],
            [denysoft, 450, 'deferred', 'reset'],
            [denysoftdisconnect, 421, 'deferred', 'disconnect'],
        ]) {
            it(`data_post_respond answers ${constants.translate(retval)} with ${code}`, (tc) => {
                const seen = recordVerdicts(tc)
                const txn = dataPostTransaction()
                t.connection.data_post_respond(retval)
                assert.deepEqual(seen.codes, [code])
                assert.equal(txn.msg_status, status)
                assert.equal(t.connection.msg_count[status === 'rejected' ? 'reject' : 'tempfail'], 1)
                assert.equal(seen.reset, outcome === 'reset' ? 1 : 0)
                assert.equal(seen.disconnect, outcome === 'disconnect' ? 1 : 0)
            })
        }

        for (const [relaying, hook] of [
            [false, 'queue'],
            [true, 'queue_outbound'],
        ]) {
            it(`data_post_respond queues via ${hook} when relaying is ${relaying}`, (tc) => {
                const seen = recordVerdicts(tc)
                const txn = dataPostTransaction()
                t.connection.relaying = relaying
                t.connection.notes.authentication_results = ['spf=pass']
                t.connection.data_post_respond(cont)
                assert.deepEqual(seen.hooks, [hook])
                assert.match(txn.header.get('Authentication-Results'), /spf=pass/)
            })
        }

        for (const method of ['queue_respond', 'queue_outbound_respond']) {
            for (const [retval, code, status, outcome] of [
                [deny, 550, 'rejected', 'reset'],
                [denydisconnect, 550, 'rejected', 'disconnect'],
                [denysoft, 450, 'deferred', 'reset'],
                [denysoftdisconnect, 421, 'deferred', 'disconnect'],
            ]) {
                it(`${method} answers ${constants.translate(retval)} with ${code}`, (tc) => {
                    const seen = recordVerdicts(tc)
                    const txn = withTransaction()
                    t.connection[method](retval, 'nope')
                    assert.deepEqual(seen.codes, [code])
                    assert.deepEqual(seen.replies, ['nope (txn-1)'])
                    assert.equal(txn.msg_status, status)
                    assert.deepEqual(txn.results.get('queue').fail, ['nope'])
                    assert.equal(seen.reset, outcome === 'reset' ? 1 : 0)
                    assert.equal(seen.disconnect, outcome === 'disconnect' ? 1 : 0)
                })
            }

            it(`${method} hands OK to the queue_ok hook`, (tc) => {
                const seen = recordVerdicts(tc)
                const txn = withTransaction()
                t.connection[method](ok)
                assert.deepEqual(seen.codes, [])
                assert.deepEqual(seen.hooks, ['queue_ok'])
                assert.deepEqual(seen.params, ['Message Queued (txn-1)'])
                assert.deepEqual(txn.results.get('queue').pass, ['Message Queued'])
            })
        }

        it('queue_respond records an unknown verdict as a message', (tc) => {
            recordVerdicts(tc)
            const txn = withTransaction()
            t.connection.queue_respond(next_hook, 'odd')
            assert.deepEqual(txn.results.get('queue').msg, ['odd'])
        })

        for (const retval of [constants.ok, constants.deny, constants.denysoft, constants.cont]) {
            it(`ignores ${constants.translate(retval)} from outbound after a disconnect`, (tc) => {
                const conn = t.connection
                withTransaction()
                let queued
                tc.mock.method(outbound, 'send_trans_email', (_txn, next) => (queued = next))
                conn.queue_outbound_respond(constants.cont)
                conn.state = constants.connection.state.DISCONNECTED
                conn.transaction = null
                queued(retval, 'late')
                assert.deepEqual(conn.msg_count, { accept: 0, tempfail: 0, reject: 0 })
            })
        }

        it('queue_outbound_respond sends nothing once the client is gone', (tc) => {
            const seen = recordVerdicts(tc)
            withTransaction()
            t.connection.remote.closed = true
            t.connection.queue_outbound_respond(ok)
            assert.deepEqual(seen.codes, [])
            assert.deepEqual(seen.hooks, [])
        })

        describe('queue_outbound_respond without a verdict queues to outbound', () => {
            const send = (tc, ...answer) => {
                const seen = recordVerdicts(tc)
                const txn = withTransaction()
                tc.mock.method(outbound, 'send_trans_email', (_txn, cb) => cb(...answer))
                t.connection.queue_outbound_respond(cont)
                return { seen, txn }
            }

            it('hands an accepted message to the queue_ok hook', (tc) => {
                const { seen } = send(tc, ok, 'queued as abc')
                assert.deepEqual(seen.hooks, ['queue_ok'])
                assert.deepEqual(seen.params, ['queued as abc'])
            })

            it('answers a refusal with 550', (tc) => {
                const { seen, txn } = send(tc, deny, 'relay denied')
                assert.deepEqual(seen.codes, [550])
                assert.deepEqual(seen.replies, ['relay denied'])
                assert.equal(txn.msg_status, 'rejected')
                assert.equal(seen.reset, 1)
            })

            it('answers an unrecognized answer with 550', (tc) => {
                const { seen, txn } = send(tc, cont)
                assert.deepEqual(seen.codes, [550])
                assert.equal(txn.msg_status, 'rejected')
                assert.equal(seen.reset, 1)
            })
        })

        it('queue_msg takes the reply of a DSN', () => {
            assert.equal(t.connection.queue_msg(deny, DSN.create(550, 'no such user')), '5.0.0 no such user')
            assert.equal(t.connection.queue_msg(ok), 'Message Queued')
        })
    })

    describe('commands', () => {
        beforeEach(setUp)

        describe('INTERNALCMD', () => {
            for (const [key, line, code, sent] of [
                ['sekrit', 'key:sekrit flushQueue', 250, [['flushQueue', []]]],
                ['sekrit', 'key:wrong flushQueue', 501, []],
                ['sekrit', 'flushQueue', 501, []],
                ['', 'gracefulRestart now', 250, [['gracefulRestart', ['now']]]],
                ['', '', 501, []],
            ]) {
                it(`answers ${JSON.stringify(line)} with ${code} when the key is ${JSON.stringify(key)}`, (tc) => {
                    const seen = recordVerdicts(tc)
                    const commands = []
                    tc.mock.method(config, 'get', () => key)
                    tc.mock.method(Server, 'sendToMaster', (cmd, params) => commands.push([cmd, params]))
                    t.connection.set('remote.ip', '127.0.0.1')
                    t.connection.cmd_internalcmd(line)
                    assert.deepEqual(seen.codes, [code])
                    assert.deepEqual(commands, sent)
                })
            }
        })

        for (const [label, prepare, run, code] of [
            ['HELO without a domain', () => {}, (c) => c.cmd_helo(''), 501],
            ['QUIT with an argument', () => {}, (c) => c.cmd_quit('now'), 501],
            ['RSET with an argument', () => {}, (c) => c.cmd_rset('all'), 501],
            ['MAIL before HELO', () => {}, (c) => c.cmd_mail('FROM:<a@example.com>'), 503],
            [
                'MAIL without FROM:',
                (c) => (c.hello.host = 'client.example'),
                (c) => c.cmd_mail('TO:<a@example.com>'),
                501,
            ],
            [
                'MAIL parameters after HELO',
                (c) => (c.hello.host = 'client.example'),
                (c) => c.cmd_mail('FROM:<a@example.com> SIZE=10'),
                555,
            ],
            ['RCPT before MAIL', () => {}, (c) => c.cmd_rcpt('TO:<b@example.com>'), 503],
            ['RCPT without TO:', withTransaction, (c) => c.cmd_rcpt('FROM:<b@example.com>'), 501],
            ['RCPT parameters after HELO', withTransaction, (c) => c.cmd_rcpt('TO:<b@example.com> NOTIFY=NEVER'), 555],
        ]) {
            it(`answers ${label} with ${code}`, (tc) => {
                const seen = recordVerdicts(tc)
                prepare(t.connection)
                run(t.connection)
                assert.deepEqual(seen.codes, [code])
                assert.deepEqual(seen.hooks, [])
            })
        }

        it('answers a pipelined DATA with no accepted recipients with 554 (RFC 2920 §3.1)', (tc) => {
            const seen = recordVerdicts(tc)
            withTransaction().rcpt_to = []
            t.connection.pipelining = true
            t.connection.cmd_data()
            assert.deepEqual(seen.codes, [554])
        })

        for (const [verb, run] of [
            ['quit', (c) => c.cmd_quit()],
            ['rset', (c) => c.cmd_rset()],
            ['noop', (c) => c.cmd_noop()],
        ]) {
            it(`${verb.toUpperCase()} runs the ${verb} hook`, (tc) => {
                const seen = recordVerdicts(tc)
                run(t.connection)
                assert.deepEqual(seen.hooks, [verb])
            })
        }

        it('MAIL after HELO reads the session as binary', async (tc) => {
            const seen = recordVerdicts(tc)
            const conn = t.connection
            conn.hello = { host: 'client.example', verb: 'HELO' }
            conn.cmd_mail('FROM:<a@example.com>')
            await new Promise(setImmediate)
            assert.deepEqual(seen.hooks, ['mail'])
            assert.equal(conn.encoding, 'binary')
            assert.equal(conn.transaction.encoding, 'binary')
        })
    })

    describe('message headers', () => {
        beforeEach(setUp)

        it('received_line declares ESMTPSA and the TLS cipher (RFC 3848)', () => {
            const conn = t.connection
            conn.hello = { host: 'client.example', verb: 'EHLO' }
            conn.tls.enabled = true
            conn.tls.cipher = { version: 'TLSv1.3', standardName: 'TLS_AES_256_GCM_SHA384' }
            conn.authheader = '(authenticated bits=0)\n'
            withTransaction()
            const header = conn.received_line()
            assert.match(header, / with ESMTPSA id txn-1\r\n/)
            assert.match(header, /\r\n\ttls TLS_AES_256_GCM_SHA384 \(authenticated bits=0\);\r\n\t/)
        })

        it('auth_results joins the connection and transaction results', () => {
            const conn = t.connection
            assert.equal(conn.auth_results(), '')
            conn.auth_results('iprev=pass')
            withTransaction()
            assert.equal(conn.auth_results('spf=pass'), `${conn.local.host};\r\n\tiprev=pass;\r\n\tspf=pass`)
            assert.deepEqual(conn.transaction.notes.authentication_results, ['spf=pass'])
        })

        it('auth_results_clean renames inbound Authentication-Results headers', () => {
            const txn = withTransaction()
            txn.add_header('Authentication-Results', 'forged.example; spf=pass')
            t.connection.auth_results_clean()
            assert.deepEqual(txn.header.get_all('Authentication-Results'), [])
            assert.deepEqual(txn.header.get_all('Original-Authentication-Results'), ['forged.example; spf=pass'])
        })
    })

    describe('DATA', () => {
        const { DATA } = constants.connection.state
        beforeEach(setUp)

        const inData = (tc) => {
            const seen = recordVerdicts(tc)
            const txn = withTransaction()
            const stored = []
            txn.add_data = (line) => stored.push(String(line))
            txn.end_data = async () => {}
            t.connection.state = DATA
            t.connection.transaction.data_bytes = 0
            return { seen, txn, stored }
        }

        it('answers <CRLF>.<LF> with 451 and disconnects', (tc) => {
            const { seen } = inData(tc)
            t.connection.accumulate_data(Buffer.from('.\n'))
            assert.deepEqual(seen.codes, [451])
            assert.equal(seen.disconnect, 1)
        })

        it('stops storing a message once it exceeds max.bytes, then runs max_data_exceeded', (tc) => {
            const { seen, txn, stored } = inData(tc)
            const saved = connection.cfg.max.bytes
            connection.cfg.max.bytes = 10
            try {
                t.connection.accumulate_data(Buffer.from('0123456789abc\r\n'))
                t.connection.accumulate_data(Buffer.from('.\r\n'))
            } finally {
                connection.cfg.max.bytes = saved
            }
            assert.deepEqual(stored, [])
            assert.equal(txn.data_bytes, 18)
            assert.deepEqual(seen.hooks, ['max_data_exceeded'])
        })

        it('answers 554 and disconnects at max.mime_parts', (tc) => {
            const { seen, txn, stored } = inData(tc)
            txn.mime_part_count = connection.cfg.max.mime_parts
            t.connection.accumulate_data(Buffer.from('--boundary\r\n'))
            assert.deepEqual(seen.codes, [554])
            assert.equal(seen.disconnect, 1)
            assert.deepEqual(stored, [])
        })

        it('answers 550 to a message with too many Received headers (RFC 5321 §6.3)', (tc) => {
            const { seen, txn } = inData(tc)
            txn.header.get_all = () => Array(connection.cfg.headers.max_received + 1).fill('x')
            t.connection.data_done()
            assert.deepEqual(seen.codes, [550])
            assert.equal(seen.reset, 1)
            assert.deepEqual(seen.hooks, [])
        })

        it('adds Authentication-Results, then runs data_post', async (tc) => {
            const { seen, txn } = inData(tc)
            t.connection.notes.authentication_results = ['iprev=pass']
            t.connection.data_done()
            await new Promise(setImmediate)
            assert.match(txn.header.get('Authentication-Results'), /iprev=pass/)
            assert.deepEqual(seen.hooks, ['data_post'])
            assert.equal(typeof txn.data_post_start, 'number')
        })

        it('skips data_post when the transaction ended before end_data finished', async (tc) => {
            const { seen, txn } = inData(tc)
            txn.end_data = async () => {
                t.connection.transaction = null
            }
            t.connection.data_done()
            await new Promise(setImmediate)
            assert.deepEqual(seen.hooks, [])
        })
    })

    describe('is_hostname_or_ip', () => {
        const { is_hostname_or_ip } = connection

        for (const host of [
            'mail.example.com',
            'mail.example.com.',
            'localhost',
            'DESKTOP-AB12',
            'my_pc.lan',
            'xn--bcher-kva.example',
            '192.0.2.5',
            '2001:db8::1',
            '[192.0.2.5]',
            '[IPv6:2001:db8::1]',
            '[ipv6:2001:db8::1]',
            '[2001:db8::1]',
            '123.example',
            `${'a'.repeat(63)}.example`,
            `${Array(3).fill('a'.repeat(63)).join('.')}.${'a'.repeat(61)}`,
            `${Array(3).fill('a'.repeat(63)).join('.')}.${'a'.repeat(61)}.`,
        ]) {
            it(`accepts ${host}`, () => assert.equal(is_hostname_or_ip(host), true))
        }

        for (const host of [
            '',
            'evil)NOTE-INJECTED(x',
            'mail.example.com([192.0.2.1])(',
            'a\\b',
            'foo@bar',
            '"x"',
            '<x>',
            'a..b',
            '.example.com',
            'bücher.example',
            '[192.0.2.5',
            '[IPv6:192.0.2.5]',
            '[tag:content]',
            '[]',
            `${'a'.repeat(64)}.example`,
            `${Array(3).fill('a'.repeat(63)).join('.')}.${'a'.repeat(62)}`,
            '1.2.3',
            '999.999.999.999',
            '123',
            'host.123',
            undefined,
        ]) {
            it(`rejects ${JSON.stringify(host)}`, () => assert.equal(is_hostname_or_ip(host), false))
        }
    })
})
