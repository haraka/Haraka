import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import path from 'node:path'

import { Address } from '@haraka/email-address'
import * as constants from '@haraka/constants'
import * as fixtures from '@haraka/test-fixtures'
import * as net_utils from '@haraka/net-utils'
import * as message from '@haraka/email-message'

import smtp_client_module from '../smtp_client.js'
import logger from '../logger.js'
const { smtp_client: SMTPClient } = smtp_client_module
import tls_socket from '../tls_socket.js'
import line_socket from './fixtures/line_socket.js'
import { HostPool } from '@haraka/net-utils'
import { StringDecoder } from 'node:string_decoder'

const t = {}

// a reply takes a turn of the event loop to arrive
const later = () => new Promise(setImmediate)

const { Socket } = line_socket

// State enum values mirror the module-internal STATE object
const STATE = { IDLE: 1, DESTROYED: 4 }

// ─── Socket / client helpers ─────────────────────────────────────────────────

function makeSocket() {
    const s = new Socket(25, 'localhost')
    s.write = () => true
    s.upgrade = (opts, cb) => cb && cb(true, null, {}, { name: 'AES128-GCM-SHA256', version: 'TLSv1.3' })
    s.remoteAddress = '1.2.3.4'
    return s
}

function makeClient(opts = {}) {
    const socket = 'socket' in opts ? opts.socket : makeSocket()
    return new SMTPClient({
        host: 'mx.example.com',
        port: 25,
        connect_timeout: 10,
        idle_timeout: 30,
        socket,
        ...opts,
    })
}

// Stub tls_socket.connect so get_client / get_client_plugin don't open real sockets
let _origTlsConnect
function mockTlsConnect(socketFactory) {
    _origTlsConnect = tls_socket.connect
    tls_socket.connect =
        socketFactory ||
        (() => {
            const s = makeSocket()
            net_utils.add_line_processor(s)
            return s
        })
}
function restoreTlsConnect() {
    if (_origTlsConnect) tls_socket.connect = _origTlsConnect
}

function makeConnection(overrides = {}) {
    const conn = fixtures.makeConnection({ ip: '1.2.3.4' })
    conn.server = { notes: {} }
    conn.hello = { host: 'client.example.com' }
    conn.local = { host: 'relay.example.com' }
    conn.transaction = null
    return Object.assign(conn, overrides)
}

function makePlugin() {
    const p = fixtures.makePlugin('queue/smtp_forward', {
        configDir: path.resolve('test'),
    })
    p.tls_options = {}
    return p
}

// ─── Constructor ─────────────────────────────────────────────────────────────

describe('SMTPClient constructor', () => {
    it('initialises default properties', () => {
        const client = makeClient()
        assert.equal(client.command, 'greeting')
        assert.deepEqual(client.response, [])
        assert.equal(client.connected, false)
        assert.equal(client.authenticating, false)
        assert.equal(client.authenticated, false)
        assert.deepEqual(client.auth_capabilities, [])
        assert.equal(client.host, 'mx.example.com')
        assert.equal(client.port, 25)
        assert.equal(client.smtputf8, false)
        assert.ok(client.uuid)
        assert.equal(client.state, STATE.IDLE)
    })

    it('parses connect_timeout from opts', () => {
        const client = makeClient({ connect_timeout: '45' })
        assert.equal(client.connect_timeout, 45)
    })

    it('defaults connect_timeout to 30', () => {
        const client = makeClient({ connect_timeout: undefined })
        assert.equal(client.connect_timeout, 30)
    })

    it('calls setTimeout and setKeepAlive on the socket', () => {
        const socket = makeSocket()
        let timeoutSet = false
        socket.setTimeout = () => {
            timeoutSet = true
        }
        socket.setKeepAlive = () => {}
        new SMTPClient({ host: 'mx.example.com', port: 25, socket })
        assert.ok(timeoutSet)
    })
})

// ─── Line handler ────────────────────────────────────────────────────────────

describe('SMTPClient line handler', () => {
    let client

    beforeEach(() => {
        client = makeClient()
    })

    it('emits error and destroys on unrecognised SMTP line', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.socket.emit('line', 'not-smtp\r\n')
        assert.ok(errors.length === 1)
        assert.ok(/Unrecognized response/.test(errors[0]))
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('emits error and destroys on a reply with too many lines', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.command = 'ehlo'
        for (let i = 0; i < 101; i++) client.socket.emit('line', `250-line ${i}\r\n`)
        assert.equal(errors.length, 1)
        assert.match(errors[0], /Oversized reply/)
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('emits error and destroys on a reply with too many bytes', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.command = 'ehlo'
        client.socket.emit('line', `250-${'x'.repeat(64 * 1024 + 1)}\r\n`)
        assert.match(errors[0], /Oversized reply/)
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('accepts a multi-line reply at the cap', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.command = 'ehlo'
        for (let i = 0; i < 99; i++) client.socket.emit('line', `250-line ${i}\r\n`)
        client.socket.emit('line', '250 last\r\n')
        assert.deepEqual(errors, [])
        assert.equal(client.response.length, 100)
    })

    it('keeps the AUTH LOGIN password out of the oversized reply error', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.authenticating = true
        const password = Buffer.from('s3cret-pass').toString('base64')
        client.send_command(password)
        for (let i = 0; i < 101; i++) client.socket.emit('line', `334-x\r\n`)
        assert.match(errors[0], /Oversized reply from upstream server to AUTH/)
        assert.ok(!errors[0].toLowerCase().includes(password.toLowerCase()), errors[0])
    })

    it('caps each reply, not all of them together', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.command = 'mail'
        for (let i = 0; i < 3; i++) client.socket.emit('line', `250 ${'x'.repeat(30000)}\r\n`)
        assert.deepEqual(errors, [])
    })

    it('measures the reply cap in UTF-8 bytes, not characters', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.socket.emit('line', `220-${'x'.repeat(30000)}\r\n`)
        assert.deepEqual(errors, [])
        client.socket.emit('line', `220-${'€'.repeat(30000)}\r\n`)
        assert.match(errors[0], /Oversized reply/)
    })

    for (const [command, code] of [
        ['greeting', '354'],
        ['ehlo', '350'],
        ['helo', '350'],
        ['starttls', '354'],
        ['starttls', '250'],
        ['xclient', '350'],
        ['auth', '150'],
        ['mail', '354'],
        ['rcpt', '354'],
        ['data', '250'],
        ['dot', '351'],
        ['dot', '150'],
        ['rset', '354'],
    ]) {
        it(`defers when ${command} gets a ${code}`, () => {
            const events = []
            const { emit } = client
            client.emit = function (name, ...args) {
                if (name !== 'server_protocol') events.push([name, ...args])
                return emit.call(this, name, ...args)
            }
            client.upgrade = () => events.push(['upgrade'])
            client.command = command
            client.socket.emit('line', `${code} odd\r\n`)
            const msg = `Unexpected reply to ${command}: ${code} odd`
            assert.deepEqual(events, [['bad_code', '421', msg]])
            assert.deepEqual(client.response, [msg])
        })
    }

    it('accumulates multi-line responses (continuation marker)', () => {
        client.command = 'ehlo'
        let replies = 0
        client.on('helo', () => replies++)
        client.socket.emit('line', '250-mx.example.com Hello\r\n')
        assert.equal(replies, 0)
        client.socket.emit('line', '250 SIZE\r\n')
        assert.equal(replies, 1)
        assert.deepEqual(client.response, ['mx.example.com Hello', 'SIZE'])
    })

    it('accepts a reply line with no text (RFC 5321 §4.2)', () => {
        const errors = []
        let greeting = null
        client.on('error', (e) => errors.push(e))
        client.on('greeting', (cmd) => {
            greeting = cmd
        })
        client.socket.emit('line', '220\r\n')
        assert.deepEqual(errors, [])
        assert.equal(greeting, 'EHLO')
        assert.deepEqual(client.response, [''])
    })

    it('emits greeting EHLO on 220 response', () => {
        let greetingArg = null
        client.on('greeting', (cmd) => {
            greetingArg = cmd
        })
        client.socket.emit('line', '220 hello server\r\n')
        assert.equal(greetingArg, 'EHLO')
        assert.equal(client.connected, true)
    })

    it('emits helo after ehlo 250', () => {
        client.command = 'ehlo'
        let heloFired = false
        client.on('helo', () => {
            heloFired = true
        })
        client.socket.emit('line', '250 OK\r\n')
        assert.ok(heloFired)
    })

    it('falls back to HELO when EHLO is rejected with 5xx', () => {
        client.command = 'ehlo'
        let greetingArg = null
        client.on('greeting', (cmd) => {
            greetingArg = cmd
        })
        client.socket.emit('line', '502 EHLO not supported\r\n')
        assert.equal(greetingArg, 'HELO')
    })

    for (const reply of ['554 TLS not available', '454 4.7.0 TLS not available']) {
        it(`tls=required defers (421) when STARTTLS is refused: ${reply}`, () => {
            client.command = 'starttls'
            client.tls_mode = 'required'
            const bad = []
            client.on('bad_code', (code, msg) => bad.push([code, msg]))
            client.on('helo', () => assert.fail('continued without TLS'))
            client.socket.emit('line', `${reply}\r\n`)
            assert.equal(bad.length, 1)
            assert.equal(bad[0][0], '421')
            assert.match(bad[0][1], new RegExp(`STARTTLS refused: ${reply.slice(0, 3)}`))
        })

        it(`tls=opportunistic continues unencrypted when STARTTLS is refused: ${reply}`, () => {
            client.command = 'starttls'
            client.tls_mode = 'opportunistic'
            let helo = false
            client.on('bad_code', () => assert.fail('deferred'))
            client.on('helo', () => (helo = true))
            client.socket.emit('line', `${reply}\r\n`)
            assert.equal(helo, true)
        })
    }

    it('a 421 STARTTLS reply ends the session even under tls=opportunistic', () => {
        client.command = 'starttls'
        client.tls_mode = 'opportunistic'
        const bad = []
        client.on('bad_code', (code) => bad.push(code))
        client.on('helo', () => assert.fail('continued on a closing session'))
        client.socket.emit('line', '421 4.3.2 shutting down\r\n')
        assert.deepEqual(bad, ['421'])
    })

    it('emits capabilities on EHLO 2xx then returns if command changed', () => {
        client.command = 'ehlo'
        let capsFired = false
        client.on('capabilities', () => {
            capsFired = true
            client.command = 'starttls' // simulate command change inside handler
        })
        client.socket.emit('line', '250 OK\r\n')
        assert.ok(capsFired)
        // helo should NOT have been emitted because command changed in capabilities handler
    })

    it('emits helo/mail/rcpt/data/dot/rset/auth for their commands', () => {
        const commands = ['helo', 'mail', 'rcpt', 'data', 'dot', 'rset', 'auth']
        for (const cmd of commands) {
            const c = makeClient()
            c.command = cmd
            let fired = false
            c.on(cmd, () => {
                fired = true
            })
            c.socket.emit('line', cmd === 'data' ? '354 go\r\n' : '250 OK\r\n')
            assert.ok(fired, `expected '${cmd}' event to fire`)
        }
    })

    it('emits quit and destroys on quit 2xx', () => {
        client.command = 'quit'
        let quitFired = false
        client.on('quit', () => {
            quitFired = true
        })
        client.socket.emit('line', '221 Bye\r\n')
        assert.ok(quitFired)
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('sets xclient flag and emits xclient on XCLIENT success', () => {
        client.command = 'xclient'
        let xclientArg = null
        client.on('xclient', (arg) => {
            xclientArg = arg
        })
        client.socket.emit('line', '220 OK\r\n')
        assert.ok(client.xclient)
        assert.equal(xclientArg, 'EHLO')
    })

    it('sends EHLO again when XCLIENT is rejected with 5xx', () => {
        client.command = 'xclient'
        let greetingArg = null
        client.on('greeting', (cmd) => (greetingArg = cmd))
        client.on('helo', () => assert.fail('skipped EHLO'))
        client.socket.emit('line', '503 XCLIENT not permitted\r\n')
        assert.equal(greetingArg, 'EHLO')
        assert.ok(client.xclient_rejected)
    })

    it('calls upgrade on starttls response', () => {
        client.command = 'starttls'
        client.tls_options = { servername: 'mx.example.com' }
        let upgradeCalled = false
        client.socket.upgrade = () => {
            upgradeCalled = true
        }
        client.socket.emit('line', '220 Go ahead\r\n')
        assert.ok(upgradeCalled)
    })

    for (const line of ['550 Rejected', '441 Connection timed out']) {
        it(`emits only bad_code on ${line}`, () => {
            client.command = 'mail'
            const events = []
            client.on('bad_code', (code, msg) => events.push(['bad_code', code, msg]))
            client.on('mail', () => events.push(['mail']))
            client.socket.emit('line', `${line}\r\n`)
            const [code, ...text] = line.split(' ')
            assert.deepEqual(events, [['bad_code', code, text.join(' ')]])
            assert.equal(client.state, STATE.IDLE)
        })
    }

    it('does not log the AUTH LOGIN password at info', (tc) => {
        const password = Buffer.from('s3cret-pass').toString('base64')
        const logged = []
        tc.mock.method(logger, 'info', (msg) => logged.push(msg))
        client.authenticating = true
        client.send_command(password)
        client.socket.emit('line', '235 2.7.0 Authentication successful\r\n')
        assert.ok(logged.length > 0)
        for (const msg of logged) assert.ok(!msg.toLowerCase().includes(password.toLowerCase()), msg)
    })

    it('emits error and destroys on a reply to an unknown command', () => {
        const errors = []
        client.on('error', (e) => errors.push(e))
        client.command = 'unknown_cmd'
        assert.doesNotThrow(() => client.socket.emit('line', '250 OK\r\n'))
        assert.match(errors[0], /Unexpected reply to unknown_cmd/)
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('does not throw on an unexpected reply when nothing listens for error', () => {
        client.command = 'unknown_cmd'
        assert.doesNotThrow(() => client.socket.emit('line', '250 OK\r\n'))
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('ignores replies that arrive after release', () => {
        client.command = 'unknown_cmd'
        client.release()
        const errors = []
        client.on('error', (e) => errors.push(e))
        assert.doesNotThrow(() => client.socket.emit('line', '250 OK\r\n'))
        assert.deepEqual(errors, [])
    })

    it('survives an unexpected 334 during AUTH LOGIN without logging the password', async () => {
        const errors = []
        client.on('bad_code', (code, msg) => errors.push(`${code} ${msg}`))
        client.authenticating = true
        const password = Buffer.from('s3cret-pass').toString('base64')
        client.send_command(password)
        await later()
        assert.doesNotThrow(() => client.socket.emit('line', '334 VGVsbCBtZSBtb3Jl\r\n'))
        assert.equal(errors.length, 1)
        assert.match(errors[0], /^421 Unexpected reply to AUTH/)
        assert.ok(!errors[0].toLowerCase().includes(password.toLowerCase()), errors[0])
    })

    // ── Auth responses ──────────────────────────────────────────────────────

    // ── Auth challenge responses (334) ─────────────────────────────────────
    // Each case: [event to emit, challenge line]
    for (const [event, challenge] of [
        ['auth_username', '334 VXNlcm5hbWU6\r\n'], // base64('Username:')
        ['auth_username', '334 dXNlcm5hbWU6\r\n'], // base64('username:') — case-insensitive workaround
        ['auth_password', '334 UGFzc3dvcmQ6\r\n'], // base64('Password:')
    ]) {
        it(`emits ${event} on ${challenge.trim()}`, () => {
            client.command = 'auth'
            let fired = false
            client.on(event, () => {
                fired = true
            })
            client.socket.emit('line', challenge)
            assert.ok(fired)
        })
    }

    it('emits auth and sets authenticated on 235 while authenticating', () => {
        client.command = 'auth'
        client.authenticating = true
        let authFired = false
        client.on('auth', () => {
            authFired = true
        })
        client.socket.emit('line', '235 Authentication successful\r\n')
        assert.ok(authFired)
        assert.equal(client.authenticated, true)
        assert.equal(client.authenticating, false)
    })

    it('emits auth event via switch for auth command with 250', () => {
        client.command = 'auth'
        client.authenticating = false
        let authFired = false
        client.on('auth', () => {
            authFired = true
        })
        client.socket.emit('line', '250 OK\r\n')
        assert.ok(authFired)
    })
})

// ─── Socket connect event ─────────────────────────────────────────────────────

describe('SMTPClient socket connect event', () => {
    it('sets remote_ip from remoteAddress', () => {
        const socket = makeSocket()
        socket.remoteAddress = '::ffff:10.0.0.1'
        const client = makeClient({ socket })
        socket.emit('connect')
        assert.equal(client.remote_ip, '10.0.0.1')
    })

    it('handles undefined remoteAddress without crash', () => {
        const socket = makeSocket()
        socket.remoteAddress = undefined
        const client = makeClient({ socket })
        assert.doesNotThrow(() => socket.emit('connect'))
        assert.equal(client.remote_ip, undefined)
    })

    it('replaces timeout with idle_timeout on connect', () => {
        const socket = makeSocket()
        let lastTimeout = null
        socket.setTimeout = (ms) => {
            lastTimeout = ms
        }
        makeClient({ socket, idle_timeout: 120 })
        socket.emit('connect')
        assert.equal(lastTimeout, 120_000)
    })
})

// ─── closed() — socket error / timeout / close / end ─────────────────────────

describe('SMTPClient closed() handler', () => {
    function collectConnErrors(client) {
        const errors = []
        client.on('connection-error', (e) => errors.push(e))
        return errors
    }

    for (const [event, label] of [
        ['error', 'errored'],
        ['timeout', 'timed out'],
        ['close', 'closed'],
        ['end', 'ended'],
    ]) {
        it(`socket ${event} before destroy(): destroys and emits connection-error`, () => {
            const client = makeClient()
            const connErrors = collectConnErrors(client)
            client.socket.emit(event, event === 'error' ? new Error('ECONNREFUSED') : undefined)
            assert.equal(client.state, STATE.DESTROYED)
            assert.equal(connErrors.length, 1)
            assert.ok(connErrors[0].includes(`SMTP connection ${label}`))
        })
    }

    it('socket error then close emits connection-error once', () => {
        const client = makeClient()
        const connErrors = collectConnErrors(client)
        client.socket.emit('error', new Error('ECONNREFUSED'))
        client.socket.emit('close')
        assert.equal(connErrors.length, 1)
    })

    it('DESTROYED state: emits connection-error on socket error', () => {
        const client = makeClient()
        client.destroy()
        const connErrors = collectConnErrors(client)
        client.socket.emit('error', new Error('late error'))
        assert.equal(connErrors.length, 1)
        assert.ok(/SMTP connection errored/.test(connErrors[0]))
    })

    it('DESTROYED state: emits connection-error on socket timeout', () => {
        const client = makeClient()
        client.destroy()
        const connErrors = collectConnErrors(client)
        client.socket.emit('timeout')
        assert.equal(connErrors.length, 1)
        assert.ok(/timed out/.test(connErrors[0]))
    })

    it('DESTROYED state: does NOT emit connection-error on socket close', () => {
        const client = makeClient()
        client.destroy()
        const connErrors = collectConnErrors(client)
        client.socket.emit('close')
        assert.equal(connErrors.length, 0)
    })

    it('does not emit connection-error after QUIT', () => {
        const client = makeClient()
        const connErrors = collectConnErrors(client)
        client.on('quit', () => {})
        client.command = 'quit'
        client.socket.emit('line', '221 Bye\r\n')
        client.socket.emit('end')
        client.socket.emit('close')
        assert.equal(connErrors.length, 0)
    })

    it('coerces null error to empty string', () => {
        const client = makeClient()
        const connErrors = collectConnErrors(client)
        client.socket.emit('error', null)
        assert.equal(connErrors.length, 1)
        assert.ok(connErrors[0].includes('SMTP connection errored'))
    })
})

// ─── load_tls_options ──────────────────────────────────────────────────────────

describe('SMTPClient#load_tls_options', () => {
    it('sets tls_options with servername equal to host', () => {
        const client = makeClient()
        client.load_tls_options()
        assert.equal(client.tls_options.servername, 'mx.example.com')
    })

    for (const host of ['127.0.0.1', '::1']) {
        it(`names no server for ${host}`, () => {
            const client = makeClient({ host })
            client.load_tls_options({})
            assert.deepEqual(client.tls_options, { host })
        })
    }

    it('merges additional opts into tls_options', () => {
        const client = makeClient()
        client.load_tls_options({ key: Buffer.from('secret'), minVersion: 'TLSv1.3' })
        assert.equal(client.tls_options.servername, 'mx.example.com')
        assert.equal(client.tls_options.minVersion, 'TLSv1.3')
        assert.ok(Buffer.isBuffer(client.tls_options.key))
    })
})

// ─── send_command ─────────────────────────────────────────────────────────────

describe('SMTPClient#send_command', () => {
    it('writes command + CRLF to socket', () => {
        const written = []
        const socket = makeSocket()
        socket.write = (data) => written.push(data)
        const client = makeClient({ socket })
        client.send_command('EHLO', 'example.com')
        assert.equal(written[0], 'EHLO example.com\r\n')
        assert.equal(client.command, 'ehlo')
        assert.deepEqual(client.response, [])
    })

    it('writes just "." for dot command', () => {
        const written = []
        const socket = makeSocket()
        socket.write = (data) => written.push(data)
        const client = makeClient({ socket })
        client.send_command('dot')
        assert.equal(written[0], '.\r\n')
        assert.equal(client.command, 'dot')
    })

    it('sends command without data', () => {
        const written = []
        const socket = makeSocket()
        socket.write = (data) => written.push(data)
        const client = makeClient({ socket })
        client.send_command('QUIT')
        assert.equal(written[0], 'QUIT\r\n')
    })

    it('emits client_protocol event', () => {
        const lines = []
        const client = makeClient()
        client.on('client_protocol', (l) => lines.push(l))
        client.send_command('MAIL', 'FROM:<me@example.com>')
        assert.equal(lines[0], 'MAIL FROM:<me@example.com>')
    })
})

// ─── start_data ───────────────────────────────────────────────────────────────

describe('SMTPClient replies that answer no command', () => {
    const start = (command) => {
        const client = makeClient()
        const events = []
        for (const name of ['mail', 'rcpt', 'dot']) client.on(name, () => events.push(name))
        client.on('bad_code', (code) => events.push(code))
        client.command = command
        return { client, events, read: (line) => client.socket.emit('line', `${line}\r\n`) }
    }

    it('ignores one that arrived with the previous reply', async () => {
        const { client, events, read } = start('mail')
        client.on('mail', () => client.send_command('RCPT', 'TO:<a@example.com>'))
        read('250 ok')
        read('250-stray')
        read('250 stray')
        await later()
        assert.deepEqual(events, ['mail'])
        read('550 no such user')
        assert.deepEqual(events, ['mail', '550'])
    })

    for (const sent_at_once of [true, false]) {
        it(`one that never ends doesn't hide the next answer, sent_at_once=${sent_at_once}`, async () => {
            const { client, events, read } = start('mail')
            const send = () => client.send_command('RCPT', 'TO:<a@example.com>')
            if (sent_at_once) client.on('mail', send)
            read('250 ok')
            read('250-stray')
            await later()
            if (!sent_at_once) send()
            await later()
            read('550 no such user')
            assert.deepEqual(events, ['mail', '550'])
            assert.deepEqual(client.response, ['no such user'])
        })
    }

    it('passes on a 421', () => {
        const { client, events, read } = start('mail')
        client.on('mail', () => client.send_command('RCPT', 'TO:<a@example.com>'))
        read('250 ok')
        read('421 shutting down')
        assert.deepEqual(events, ['mail', '421'])
    })

    for (const [reply, outcome] of [
        ['250 ok', '421'],
        ['550 spam', '550'],
    ]) {
        it(`a ${reply} before the end of the message gives ${outcome}`, async () => {
            const { client, events, read } = start('data')
            client.start_data(new PassThrough())
            await later()
            read(reply)
            assert.deepEqual(events, [outcome])
        })
    }

    it('accepts the verdict after a caller ends the message with send_command', async () => {
        const { client, events, read } = start('data')
        client.send_command('dot')
        await later()
        read('250 queued')
        assert.deepEqual(events, ['dot'])
    })
})

describe('SMTPClient#start_data', () => {
    it('sets command to dot and resets response', () => {
        const client = makeClient()
        client.response = ['leftover']
        const pt = new PassThrough()
        pt.pipe = () => {}
        client.start_data(pt)
        assert.equal(client.command, 'dot')
        assert.deepEqual(client.response, [])
    })

    it('pipes the data stream to the socket', () => {
        const client = makeClient()
        let pipeTarget = null
        const mockStream = {
            pipe: (dest) => {
                pipeTarget = dest
            },
        }
        client.start_data(mockStream)
        assert.equal(pipeTarget, client.socket)
    })
})

// ─── release ──────────────────────────────────────────────────────────────────

describe('SMTPClient#release', () => {
    it('is a no-op when already DESTROYED', () => {
        const client = makeClient()
        client.destroy()
        assert.doesNotThrow(() => client.release())
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('sends QUIT and destroys when connected', () => {
        const written = []
        const socket = makeSocket()
        socket.write = (data) => written.push(data)
        const client = makeClient({ socket })
        client.connected = true
        client.release()
        assert.ok(written.some((l) => l === 'QUIT\r\n'))
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('destroys without QUIT when not connected', () => {
        const written = []
        const socket = makeSocket()
        socket.write = (data) => written.push(data)
        const client = makeClient({ socket })
        client.connected = false
        client.release()
        assert.equal(written.length, 0)
        assert.equal(client.state, STATE.DESTROYED)
    })

    it('removes all named event listeners', () => {
        const client = makeClient()
        client.on('greeting', () => {})
        client.on('error', () => {})
        client.on('bad_code', () => {})
        client.release()
        assert.equal(client.listenerCount('greeting'), 0)
        assert.equal(client.listenerCount('error'), 0)
        assert.equal(client.listenerCount('bad_code'), 0)
    })
})

// ─── destroy ──────────────────────────────────────────────────────────────────

describe('SMTPClient#destroy', () => {
    it('sets state to DESTROYED and calls socket.destroy', () => {
        const client = makeClient()
        client.destroy()
        assert.equal(client.state, STATE.DESTROYED)
        assert.ok(client.socket.destroy.called)
    })

    it('is idempotent — second call is a no-op', () => {
        const client = makeClient()
        client.destroy()
        const callCount = client.socket.destroy.callCount
        client.destroy()
        assert.equal(client.socket.destroy.callCount, callCount)
    })
})

// ─── upgrade ──────────────────────────────────────────────────────────────────

describe('SMTPClient#upgrade', () => {
    it('delegates to socket.upgrade with tls_options', () => {
        const socket = makeSocket()
        let upgradeOpts = null
        socket.upgrade = (opts) => {
            upgradeOpts = opts
        }
        const client = makeClient({ socket })
        const opts = { servername: 'secure.example.com', rejectUnauthorized: true }
        client.upgrade(opts)
        assert.deepEqual(upgradeOpts, opts)
    })

    it('logs upgrade details in callback', () => {
        const socket = makeSocket()
        socket.upgrade = (opts, cb) =>
            cb(
                true,
                null,
                {
                    subject: { CN: 'example.com', O: 'Org' },
                    issuer: { O: 'CA' },
                    valid_to: '2030-01-01',
                    fingerprint: 'AA:BB',
                },
                { name: 'AES', version: 'TLSv1.3' },
            )
        const client = makeClient({ socket })
        assert.doesNotThrow(() => client.upgrade({ servername: 'example.com' }))
    })
})

// ─── is_dead_sender ───────────────────────────────────────────────────────────

describe('SMTPClient#is_dead_sender', () => {
    it('returns false when connection has a transaction', () => {
        const client = makeClient()
        const plugin = makePlugin()
        const conn = makeConnection()
        conn.transaction = { mail_from: new Address('<a@b.com>') }
        assert.equal(client.is_dead_sender(plugin, conn), false)
    })

    it('returns true and releases when transaction is null', () => {
        const client = makeClient()
        client.connected = false // ensure release() doesn't try to QUIT
        const plugin = makePlugin()
        const conn = makeConnection()
        conn.transaction = null
        const result = client.is_dead_sender(plugin, conn)
        assert.equal(result, true)
        assert.equal(client.state, STATE.DESTROYED)
    })
})

// ─── get_client export ────────────────────────────────────────────────────────

describe('smtp_client.get_client', () => {
    beforeEach(() => mockTlsConnect())
    afterEach(restoreTlsConnect)

    it('calls callback with a new SMTPClient', (tc, done) => {
        smtp_client_module.get_client(
            { notes: {} },
            (client) => {
                assert.ok(client instanceof SMTPClient)
                assert.ok(client.uuid)
                done()
            },
            { host: 'mx.example.com', port: 25 },
        )
    })
})

describe('smtp_client.get_tls_mode', () => {
    const mode = (config, tls_options = {}) =>
        smtp_client_module.get_tls_mode({ tls_options, host: 'relay', remote_ip: '192.0.2.9' }, config)

    it('defaults to none', () => assert.equal(mode({}), 'none'))

    it('maps the legacy enable_tls boolean', () => {
        assert.equal(mode({ enable_tls: true }), 'opportunistic')
        assert.equal(mode({ enable_tls: false }), 'none')
    })

    it('tls= wins over enable_tls', () => {
        assert.equal(mode({ tls: 'required', enable_tls: false }), 'required')
        assert.equal(mode({ tls: 'Verified' }), 'verified')
    })

    it('falls back on an invalid tls value', () => assert.equal(mode({ tls: 'maybe' }), 'none'))

    it('no_tls_hosts lowers to none, force_tls_hosts raises to verified', () => {
        assert.equal(mode({ tls: 'required' }, { no_tls_hosts: ['192.0.2.9'] }), 'none')
        assert.equal(mode({ tls: 'none' }, { force_tls_hosts: ['relay'] }), 'verified')
        assert.equal(
            mode({ tls: 'opportunistic' }, { no_tls_hosts: ['relay'], force_tls_hosts: ['relay'] }),
            'verified',
        )
    })

    it('matches host lists against the backend picked from forwarding_host_pool', () => {
        const pooled = (tls_options) =>
            smtp_client_module.get_tls_mode(
                { tls_options, host: 'pool-b.example', remote_ip: '192.0.2.9' },
                { tls: 'opportunistic', host: 'default.example' },
            )
        assert.equal(pooled({ force_tls_hosts: ['pool-b.example'] }), 'verified')
        assert.equal(pooled({ no_tls_hosts: ['default.example'] }), 'opportunistic')
    })
})

describe('smtp_client.may_send_auth', () => {
    it('only on a secured session unless tls=none', () => {
        const may = (client, config) => smtp_client_module.may_send_auth({ tls_options: {}, ...client }, config)
        assert.equal(may({ secured: true }, { tls: 'opportunistic' }), true)
        assert.equal(may({}, { tls: 'opportunistic' }), false)
        assert.equal(may({ secured: false }, { tls: 'required' }), false)
        assert.equal(may({}, { tls: 'none' }), true)
        assert.equal(may({}, {}), true)
    })
})

// ─── onCapabilitiesOutbound ───────────────────────────────────────────────────

describe('smtp_client.onCapabilitiesOutbound', () => {
    let client, written

    beforeEach(() => {
        written = []
        const socket = makeSocket()
        socket.write = (data) => written.push(data)
        client = makeClient({ socket })
        client.tls_options = {}
    })

    it('sends XCLIENT when capability advertised and not yet done', () => {
        client.response = ['XCLIENT ADDR']
        client.xclient = false
        const conn = makeConnection()
        smtp_client_module.onCapabilitiesOutbound(client, false, conn, {})
        assert.ok(written.some((l) => /XCLIENT ADDR=/.test(l)))
    })

    for (const [ip, addr] of [
        ['192.0.2.1', '192.0.2.1'],
        ['2001:db8::1', 'IPV6:2001:db8::1'],
    ]) {
        it(`sends ${ip} as ADDR=${addr}`, () => {
            client.response = ['XCLIENT ADDR']
            smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection({ remote: { ip } }), {})
            assert.deepEqual(written, [`XCLIENT ADDR=${addr}\r\n`])
        })
    }

    it('skips XCLIENT when already performed', () => {
        client.response = ['XCLIENT ADDR']
        client.xclient = true
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), {})
        assert.ok(!written.some((l) => l.startsWith('XCLIENT')))
    })

    it('sets smtputf8 flag when SMTPUTF8 advertised', () => {
        client.response = ['SMTPUTF8']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), {})
        assert.ok(client.smtputf8)
    })

    it('sends STARTTLS when advertised, not secured, and enable_tls true', () => {
        client.response = ['STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { enable_tls: true }, () => {})
        assert.ok(written.some((l) => l === 'STARTTLS\r\n'))
    })

    it('skips STARTTLS when already secured', () => {
        client.response = ['STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, true, makeConnection(), { enable_tls: true })
        assert.ok(!written.some((l) => l === 'STARTTLS\r\n'))
    })

    it('skips STARTTLS when enable_tls is false', () => {
        client.response = ['STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { enable_tls: false })
        assert.ok(!written.some((l) => l === 'STARTTLS\r\n'))
    })

    it('parses AUTH capabilities', () => {
        client.response = ['AUTH PLAIN LOGIN CRAM-MD5']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), {})
        assert.deepEqual(client.auth_capabilities, ['plain', 'login', 'cram-md5'])
    })

    it('handles multiple capabilities in one response', () => {
        client.response = ['SMTPUTF8', 'AUTH PLAIN', 'STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), {})
        assert.ok(client.smtputf8)
        assert.deepEqual(client.auth_capabilities, ['plain'])
    })

    it('matches EHLO keywords case-insensitively', () => {
        client.response = ['xclient ADDR']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), {})
        assert.ok(written.some((l) => /^XCLIENT ADDR=/.test(l)))

        written.length = 0
        client.response = ['smtputf8', 'auth plain login', 'starttls']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { enable_tls: true }, () => {})
        assert.ok(client.smtputf8)
        assert.deepEqual(client.auth_capabilities, ['plain', 'login'])
        assert.ok(written.includes('STARTTLS\r\n'))
    })

    it('does not match a longer hyphenated keyword', () => {
        client.response = ['xclient-ext', 'smtputf8-ext', 'starttls-ext']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { enable_tls: true }, () => {})
        assert.deepEqual(written, [])
        assert.ok(!client.smtputf8)
    })

    it('tls=none skips an offered STARTTLS', () => {
        client.response = ['STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { tls: 'none' })
        assert.ok(!written.includes('STARTTLS\r\n'))
    })

    for (const tls of ['required', 'verified']) {
        it(`tls=${tls} defers when STARTTLS is not offered`, () => {
            const bad = []
            client.on('bad_code', (code, msg) => bad.push([code, msg]))
            client.response = ['AUTH PLAIN']
            smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { tls })
            assert.equal(bad.length, 1)
            assert.equal(bad[0][0], '421')
            assert.match(bad[0][1], new RegExp(`required by tls=${tls}`))
        })
    }

    it('tls=required upgrades without demanding a verified certificate', () => {
        client.response = ['STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { tls: 'required' }, () => {})
        assert.ok(written.includes('STARTTLS\r\n'))
        assert.notEqual(client.tls_options.rejectUnauthorized, true)
        assert.equal(client.tls_mode, 'required')
    })

    it('tls=verified upgrades demanding a verified certificate', () => {
        client.response = ['STARTTLS']
        smtp_client_module.onCapabilitiesOutbound(client, false, makeConnection(), { tls: 'verified' }, () => {})
        assert.ok(written.includes('STARTTLS\r\n'))
        assert.equal(client.tls_options.rejectUnauthorized, true)
    })

    it('defer is a no-op on a destroyed client', () => {
        let bad = 0
        client.on('bad_code', () => bad++)
        client.destroy()
        client.defer('too late')
        assert.equal(bad, 0)
    })

    it('skips STARTTLS when host is in no_tls_hosts ban list', () => {
        client.response = ['STARTTLS']
        // no_tls_hosts is read from tls_options consistently
        client.tls_options = { no_tls_hosts: ['10.0.0.0/8'] }
        client.remote_ip = '10.0.0.1'
        const conn = makeConnection()
        smtp_client_module.onCapabilitiesOutbound(client, false, conn, { enable_tls: true, host: '10.0.0.1' }, () => {})
        assert.ok(!written.some((l) => l === 'STARTTLS\r\n'))
    })
})

// ─── get_reverse_path ─────────────────────────────────────────────────────────

describe('smtp_client.get_reverse_path', () => {
    const ascii = '<user@example.com>'
    const utf8 = '<user@münchen.example>'

    for (const [smtputf8, from, to, expected] of [
        [true, ascii, ascii, `FROM:${ascii}`],
        [true, utf8, ascii, `FROM:${utf8} SMTPUTF8`],
        [true, ascii, utf8, `FROM:${ascii} SMTPUTF8`],
        [false, utf8, ascii, 'FROM:<user@xn--mnchen-3ya.example>'],
        [false, ascii, utf8, `FROM:${ascii}`],
    ]) {
        it(`${expected} for a mail to ${to}, smtputf8=${smtputf8}`, () => {
            const txn = { mail_from: new Address(from), rcpt_to: [new Address(to)] }
            assert.equal(smtp_client_module.get_reverse_path({ smtputf8 }, txn), expected)
        })
    }
})

// ─── get_client_plugin ────────────────────────────────────────────────────────

describe('smtp_client.get_client_plugin', () => {
    let plugin, conn

    beforeEach(() => {
        mockTlsConnect()
        plugin = makePlugin()
        conn = makeConnection()
        conn.transaction = { mail_from: new Address('<sender@example.com>') }
    })
    afterEach(restoreTlsConnect)

    // Helper: wrap get_client_plugin callback in a Promise
    const getClientPlugin = (opts = { host: 'relay.example.com', port: 25 }) =>
        new Promise((resolve, reject) => {
            smtp_client_module.get_client_plugin(plugin, conn, opts, (err, client) => {
                if (err) reject(err)
                else resolve(client)
            })
        })

    it('calls callback with null error and a SMTPClient', async () => {
        const client = await getClientPlugin()
        assert.ok(client instanceof SMTPClient)
    })

    it('applies the connect_timeout of the plugin config', async () => {
        const client = await getClientPlugin({ host: 'relay.example.com', port: 25, connect_timeout: '5' })
        assert.equal(client.connect_timeout, 5)
    })

    it('emits error (does not throw) when AUTH type is unsupported', async () => {
        const c = {
            host: 'relay.example.com',
            port: 25,
            auth_type: 'login',
            auth_user: 'a',
            auth_pass: 'b',
        }
        const client = await getClientPlugin(c)
        client.auth_capabilities = [] // server advertised no AUTH
        let errMsg
        client.on('error', (m) => {
            errMsg = m
        })
        // pre-fix this threw out of the event loop and crashed the worker
        assert.doesNotThrow(() => client.emit('helo'))
        assert.match(String(errMsg), /not supported by server/)
    })

    it('merges auth_type / auth_user / auth_pass into c.auth', async () => {
        const c = { host: 'relay.example.com', port: 25, auth_type: 'plain', auth_user: 'alice', auth_pass: 's3cr3t' }
        await getClientPlugin(c)
        assert.deepEqual(c.auth, { type: 'plain', user: 'alice', pass: 's3cr3t' })
    })

    it('does not set c.auth when no auth fields present', async () => {
        const c = { host: 'relay.example.com', port: 25 }
        await getClientPlugin(c)
        assert.equal(c.auth, undefined)
    })

    it('loads tls_config on the returned client', async () => {
        const client = await getClientPlugin()
        assert.ok(client.tls_options)
    })

    it('negotiates STARTTLS after the backend rejects XCLIENT', async () => {
        const client = await getClientPlugin({ host: 'relay.example.com', port: 25, enable_tls: true })
        const written = []
        client.socket.write = (data) => written.push(data.trim())
        const ehlo = ['250-relay', '250-XCLIENT ADDR', '250 STARTTLS']
        for (const line of ['220 hi', ...ehlo, '550 not permitted', ...ehlo]) {
            client.socket.emit('line', `${line}\r\n`)
            await later()
        }
        assert.deepEqual(
            written.map((l) => l.split(' ')[0]),
            ['EHLO', 'XCLIENT', 'EHLO', 'STARTTLS'],
        )
    })

    for (const [tls, outcome] of [
        ['opportunistic', 'MAIL'],
        ['required', '421'],
    ]) {
        it(`tls=${tls}: ${outcome} after the backend refuses STARTTLS`, async () => {
            const client = await getClientPlugin({ host: 'relay.example.com', port: 25, tls })
            const written = []
            const deferred = []
            client.socket.write = (data) => written.push(data.trim().split(' ')[0])
            client.prependListener('bad_code', (code) => deferred.push(code))
            for (const line of ['220 hi', '250-relay', '250 STARTTLS', '454 4.7.0 TLS not available']) {
                client.socket.emit('line', `${line}\r\n`)
                await later()
            }
            assert.deepEqual(written.slice(0, 2), ['EHLO', 'STARTTLS'])
            assert.equal(written[2] ?? deferred[0], outcome)
        })
    }

    for (const [tls, reply] of [
        ['opportunistic', '450 STARTTLS'],
        ['none', '450 XCLIENT'],
        ['required', '450 4.7.0 Please try again later'],
    ]) {
        it(`tls=${tls}: a refused EHLO is only a bad_code: ${reply}`, async () => {
            const client = await getClientPlugin({ host: 'relay.example.com', port: 25, tls })
            const written = []
            const bad = []
            client.socket.write = (data) => written.push(data.trim().split(' ')[0])
            client.on('bad_code', (code, msg) => bad.push(`${code} ${msg}`))
            for (const line of ['220 hi', reply]) {
                client.socket.emit('line', `${line}\r\n`)
                await later()
            }
            assert.deepEqual(bad, [reply])
            assert.deepEqual(written, ['EHLO'])
        })
    }

    it('greeting handler sends EHLO with local.host (no xclient)', async () => {
        const client = await getClientPlugin()
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('greeting', 'EHLO')
        assert.ok(written.some((l) => /EHLO relay\.example\.com/.test(l)))
    })

    it('redacts AUTH credentials from protocol logs (S4)', async () => {
        const client = await getClientPlugin()
        const logged = []
        conn.logprotocol = (p, msg) => logged.push(msg)
        client.emit('client_protocol', 'AUTH PLAIN AGFsaWNlAHMzY3JldA==')
        assert.equal(logged.length, 1)
        assert.equal(logged[0], 'C: AUTH PLAIN [redacted]')
        assert.ok(!logged[0].includes('AGFsaWNlAHMzY3JldA=='))
    })

    it('redacts AUTH LOGIN username and password lines from protocol logs', async () => {
        const client = await getClientPlugin()
        const logged = []
        conn.logprotocol = (p, msg) => logged.push(msg)
        client.authenticating = true
        client.emit('client_protocol', 'AUTH LOGIN')
        client.emit('client_protocol', 'czNjcmV0LXBhc3M=')
        assert.deepEqual(logged, ['C: AUTH LOGIN', 'C: [redacted]'])
    })

    it('greeting handler sends EHLO with hello.host when xclient is set', async () => {
        const client = await getClientPlugin()
        client.xclient = true
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('greeting', 'EHLO')
        assert.ok(written.some((l) => /EHLO client\.example\.com/.test(l)))
    })

    it('xclient handler sends EHLO with hello.host', async () => {
        const client = await getClientPlugin()
        client.xclient = true
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('xclient', 'EHLO')
        assert.ok(written.some((l) => /EHLO client\.example\.com/.test(l)))
    })

    it('helo handler sends MAIL FROM when no auth configured', async () => {
        const client = await getClientPlugin()
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('helo')
        assert.ok(written.some((l) => /MAIL FROM/.test(l)))
    })

    for (const tls of ['required', 'verified']) {
        it(`helo handler defers an unencrypted session under tls=${tls} (EHLO rejected, HELO fallback)`, async () => {
            const client = await getClientPlugin({ host: 'relay.example.com', port: 25, tls })
            const written = []
            const bad = []
            client.socket.write = (data) => written.push(data)
            client.prependListener('bad_code', (code, msg) => bad.push([code, msg]))
            client.emit('helo')
            assert.ok(!written.some((l) => /MAIL FROM/.test(l)))
            assert.equal(bad[0][0], '421')
            assert.match(bad[0][1], new RegExp(`tls=${tls}`))
        })
    }

    it('helo handler sends MAIL FROM on a secured tls=required session', async () => {
        const client = await getClientPlugin({ host: 'relay.example.com', port: 25, tls: 'required' })
        client.secured = true
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('helo')
        assert.ok(written.some((l) => /MAIL FROM/.test(l)))
    })

    it('helo handler withholds AUTH on an unencrypted session when tls is not none', async () => {
        const c = {
            host: 'relay.example.com',
            port: 25,
            tls: 'opportunistic',
            auth: { type: 'plain', user: 'a', pass: 's' },
        }
        const client = await getClientPlugin(c)
        client.authenticated = false
        client.auth_capabilities = ['plain']
        const written = []
        const bad = []
        client.socket.write = (data) => written.push(data)
        client.on('bad_code', (code, msg) => bad.push([code, msg]))
        client.emit('helo')
        assert.ok(!written.some((l) => /AUTH PLAIN/.test(l)))
        assert.match(bad[0][1], /AUTH requires TLS/)
    })

    it('helo handler sends MAIL FROM when already authenticated', async () => {
        const c = { host: 'relay.example.com', port: 25, auth: { type: 'plain', user: 'u', pass: 'p' } }
        const client = await getClientPlugin(c)
        client.authenticated = true
        client.auth_capabilities = ['plain']
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('helo')
        assert.ok(written.some((l) => /MAIL FROM/.test(l)))
    })

    it('helo handler skips when auth.type is null', async () => {
        const c = { host: 'relay.example.com', port: 25, auth: { type: null, user: 'u', pass: 'p' } }
        const client = await getClientPlugin(c)
        client.authenticated = false
        client.auth_capabilities = []
        const written = []
        client.socket.write = (data) => written.push(data)
        assert.doesNotThrow(() => client.emit('helo'))
        assert.equal(written.length, 0)
    })

    it('helo handler sends AUTH PLAIN with base64 credentials', async () => {
        const c = { host: 'relay.example.com', port: 25, auth: { type: 'plain', user: 'alice', pass: 'secret' } }
        const client = await getClientPlugin(c)
        client.authenticated = false
        client.auth_capabilities = ['plain']
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('helo')
        assert.ok(written.some((l) => /AUTH PLAIN/.test(l)))
    })

    // these used to throw out of the event loop (crashing the worker); they must
    // now route through the smtp_client 'error' flow.
    for (const [desc, opts, capabilities, pattern] of [
        ['unsupported auth type', { type: 'plain', user: 'u', pass: 'p' }, ['cram-md5'], /not supported by server/],
        ['plain auth with no user/pass', { type: 'plain', user: '', pass: '' }, ['plain'], /Must include auth\.user/],
        ['login auth with no user/pass', { type: 'login', user: '', pass: '' }, ['login'], /Must include auth\.user/],
        ['cram-md5 (not implemented)', { type: 'cram-md5', user: 'u', pass: 'p' }, ['cram-md5'], /not implemented/i],
        ['unknown auth type', { type: 'gssapi', user: 'u', pass: 'p' }, ['gssapi'], /Unknown AUTH type/],
    ]) {
        it(`helo handler emits error (no throw) for ${desc}`, async () => {
            const c = { host: 'relay.example.com', port: 25, auth: opts }
            const client = await getClientPlugin(c)
            client.authenticated = false
            client.auth_capabilities = capabilities
            let errMsg
            client.on('error', (m) => {
                errMsg = m
            })
            assert.doesNotThrow(() => client.emit('helo'))
            assert.match(String(errMsg), pattern)
        })
    }

    it('auth handler sends MAIL FROM after successful authentication', async () => {
        const client = await getClientPlugin()
        client.authenticating = false
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('auth')
        assert.ok(written.some((l) => /MAIL FROM/.test(l)))
    })

    it('auth handler returns early when still authenticating', async () => {
        const client = await getClientPlugin()
        client.authenticating = true
        const written = []
        client.socket.write = (data) => written.push(data)
        client.emit('auth')
        assert.equal(written.length, 0)
    })

    it('error handler calls call_next', async () => {
        const client = await getClientPlugin()
        let nextCalled = false
        client.next = () => {
            nextCalled = true
        }
        client.emit('error', 'something went wrong')
        assert.ok(nextCalled)
    })

    it('connection-error handler calls call_next', async () => {
        const client = await getClientPlugin()
        let nextCalled = false
        client.next = () => {
            nextCalled = true
        }
        client.emit('connection-error', 'backend unreachable')
        assert.ok(nextCalled)
    })

    for (const [tls, command, verdict] of [
        ['verified', 'starttls', constants.denysoft],
        ['required', 'starttls', constants.denysoft],
        ['opportunistic', 'starttls', undefined],
        ['verified', 'ehlo', constants.denysoft],
        [undefined, 'ehlo', undefined],
        ['required', 'mail', undefined],
    ]) {
        it(`a connection lost after ${command} with tls=${tls} ${verdict ? 'defers' : 'gives no verdict'}`, async () => {
            const client = await getClientPlugin()
            const verdicts = []
            client.next = (retval) => verdicts.push(retval)
            client.tls_mode = tls
            client.command = command
            client.socket.emit('error', new Error('wrong version number'))
            assert.deepEqual(verdicts, [verdict])
        })
    }

    for (const [tls, verdict] of [
        ['verified', constants.denysoft],
        ['required', constants.denysoft],
        ['opportunistic', undefined],
    ]) {
        for (const [name, line] of [
            ['a garbled', 'garbage\r\n'],
            ['an oversized', `220 ${'x'.repeat(65 * 1024)}\r\n`],
        ]) {
            it(`${name} reply to STARTTLS with tls=${tls} ${verdict ? 'defers' : 'gives no verdict'}`, async () => {
                const client = await getClientPlugin()
                const verdicts = []
                client.next = (retval) => verdicts.push(retval)
                client.tls_mode = tls
                client.command = 'starttls'
                client.socket.emit('line', line)
                assert.deepEqual(verdicts, [verdict])
            })
        }
    }

    it('an AUTH misconfiguration gives no verdict once TLS is up', async () => {
        const client = await getClientPlugin()
        const verdicts = []
        client.next = (retval) => verdicts.push(retval)
        client.tls_mode = 'required'
        client.command = 'ehlo'
        client.emit('error', 'Unknown AUTH type: x')
        assert.deepEqual(verdicts, [undefined])
    })

    it('connection-error handler calls host_pool.failed when pool exists', async () => {
        const pool = new HostPool('10.0.0.1:25')
        pool.failed = (host, port) => {
            pool.failure = { host, port }
        }
        conn.server.notes.host_pools = new Map([['10.0.0.1:25', pool]])
        const client = await getClientPlugin({ forwarding_host_pool: '10.0.0.1:25' })
        client.emit('connection-error', 'Error: connect ECONNREFUSED')
        assert.deepEqual(pool.failure, { host: '10.0.0.1', port: 25 })
    })

    it('throws when neither forwarding_host_pool nor host/port specified', () => {
        assert.throws(
            () => smtp_client_module.get_client_plugin(plugin, conn, {}, () => {}),
            /forwarding_host_pool or host and port/,
        )
    })

    it('uses forwarding_host_pool when configured', async () => {
        const c = { forwarding_host_pool: '10.0.0.1:25, 10.0.0.2:25' }
        const client = await getClientPlugin(c)
        assert.ok(client instanceof SMTPClient)
        assert.ok(conn.server.notes.host_pools.has(c.forwarding_host_pool))
    })

    it('reuses existing host_pool from server.notes', async () => {
        const pool = new HostPool('10.0.0.3:25')
        conn.server.notes.host_pools = new Map([['10.0.0.3:25', pool]])
        await getClientPlugin({ forwarding_host_pool: '10.0.0.3:25' })
        assert.equal(conn.server.notes.host_pools.get('10.0.0.3:25'), pool)
    })

    it('gives each forwarding_host_pool its own backends', async () => {
        const a = await getClientPlugin({ forwarding_host_pool: '10.0.0.1:25' })
        const b = await getClientPlugin({ forwarding_host_pool: '10.0.0.2:25' })
        assert.deepEqual([a.host, b.host], ['10.0.0.1', '10.0.0.2'])
    })

    it('server_protocol event logs protocol line', async () => {
        const client = await getClientPlugin()
        assert.doesNotThrow(() => client.emit('server_protocol', '220 server ready'))
    })

    it('capabilities handler calls onCapabilitiesOutbound', async () => {
        const client = await getClientPlugin({ host: 'relay.example.com', port: 25, enable_tls: true })
        client.response = ['SIZE 10240000', 'AUTH PLAIN LOGIN']
        assert.doesNotThrow(() => client.emit('capabilities'))
        assert.deepEqual(client.auth_capabilities, ['plain', 'login'])
    })

    it('on_secured fires greeting and is idempotent', async () => {
        const client = await getClientPlugin({ host: 'relay.example.com', port: 25, enable_tls: true })
        client.response = ['STARTTLS']
        const written = []
        client.socket.write = (d) => written.push(d)
        client.emit('capabilities')

        let greetingCount = 0
        client.on('greeting', () => {
            greetingCount++
        })

        client.socket.emit('secure')
        client.socket.emit('secure') // second call is a no-op
        assert.equal(greetingCount, 1)
    })

    it('discards clear-text capabilities after TLS upgrade', async () => {
        const client = await getClientPlugin({ host: 'relay.example.com', port: 25, enable_tls: true })
        const written = []
        client.socket.write = (d) => written.push(d)
        client.response = ['AUTH PLAIN LOGIN', 'SMTPUTF8', 'STARTTLS']
        client.emit('capabilities')
        assert.deepEqual(client.auth_capabilities, ['plain', 'login'])
        assert.equal(client.smtputf8, true)

        client.socket.emit('secure')
        assert.deepEqual(client.auth_capabilities, [])
        assert.equal(client.smtputf8, false)

        client.response = ['SIZE 10240000']
        client.emit('capabilities')
        assert.deepEqual(client.auth_capabilities, [])
        assert.equal(client.smtputf8, false)
        assert.ok(written.includes('EHLO relay.example.com\r\n'))
    })
})

// ─── Full SMTP session (integration) ─────────────────────────────────────────

describe('smtp_client.get_client_plugin backend failures', () => {
    let plugin, conn, server

    beforeEach(() => {
        plugin = makePlugin()
        conn = makeConnection()
        conn.transaction = { mail_from: new Address('<sender@example.com>') }
    })
    afterEach(() => server?.close())

    const listen = (onConnection) =>
        new Promise((resolve) => {
            server = net.createServer(onConnection).listen(0, '127.0.0.1', () => resolve(server.address().port))
        })

    const awaitNext = (port) =>
        new Promise((resolve) => {
            smtp_client_module.get_client_plugin(plugin, conn, { host: '127.0.0.1', port }, (err, client) => {
                assert.ifError(err)
                client.next = (...args) => resolve(args)
            })
        })

    it('calls next when the backend refuses the connection', { timeout: 5000 }, async () => {
        const port = await listen()
        await new Promise((resolve) => server.close(resolve))
        server = null
        assert.deepEqual(await awaitNext(port), [undefined, undefined])
    })

    it('calls next when the backend drops after the greeting', { timeout: 5000 }, async () => {
        const port = await listen((sock) => {
            sock.write('220 hi\r\n')
            sock.once('data', () => sock.destroy())
        })
        assert.deepEqual(await awaitNext(port), [undefined, undefined])
    })
})

describe('smtp_client full session (basic)', () => {
    beforeEach((tc, done) => {
        smtp_client_module.get_client(
            { notes: {} },
            (client) => {
                t.client = client
                done()
            },
            { socket: line_socket.connect() },
        )
    })

    it('conducts a SMTP session', (tc, done) => {
        const message_stream = new message.stream({ main: { spool_after: 1024 } }, '123456789')

        const data = []
        let reading_body = false
        data.push('220 hi')

        t.client.on('greeting', (command) => {
            assert.equal(t.client.response[0], 'hi')
            assert.equal('EHLO', command)
            t.client.send_command(command, 'example.com')
        })

        data.push('EHLO example.com')
        data.push('250 hello')

        t.client.on('helo', () => {
            assert.equal(t.client.response[0], 'hello')
            t.client.send_command('MAIL', 'FROM: me@example.com')
        })

        data.push('MAIL FROM: me@example.com')
        data.push('250 sender ok')

        t.client.on('mail', () => {
            assert.equal(t.client.response[0], 'sender ok')
            t.client.send_command('RCPT', 'TO: you@example.com')
        })

        data.push('RCPT TO: you@example.com')
        data.push('250 recipient ok')

        t.client.on('rcpt', () => {
            assert.equal(t.client.response[0], 'recipient ok')
            t.client.send_command('DATA')
        })

        data.push('DATA')
        data.push('354 go ahead')

        t.client.on('data', () => {
            assert.equal(t.client.response[0], 'go ahead')
            t.client.start_data(message_stream)
            message_stream.add_line('Header: test\r\n')
            message_stream.add_line('\r\n')
            message_stream.add_line('hi\r\n')
            message_stream.add_line_end()
        })

        data.push('Header: test')
        data.push('')
        data.push('hi')
        data.push('.')
        data.push('250 message queued')

        t.client.on('dot', () => {
            assert.equal(t.client.response[0], 'message queued')
            t.client.send_command('QUIT')
        })

        data.push('QUIT')
        data.push('221 goodbye')

        t.client.on('quit', () => {
            assert.equal(t.client.response[0], 'goodbye')
            done()
        })

        t.client.socket.write = function (line) {
            if (data.length === 0) {
                assert.ok(false)
                return
            }
            const lineStr = Buffer.isBuffer(line) ? line.toString() : line
            assert.equal(`${data.shift()}\r\n`, lineStr)
            if (reading_body && lineStr === '.\r\n') reading_body = false
            if (reading_body) return true
            if (lineStr === 'DATA\r\n') reading_body = true
            setImmediate(() => {
                while (true) {
                    const line2 = data.shift()
                    this.emit('line', `${line2}\r\n`)
                    if (line2[3] === ' ') break
                }
            })
            return true
        }

        t.client.socket.emit('line', data.shift())
    })
})

// ─── Full SMTP session with AUTH (integration) ───────────────────────────────

describe('smtp_client full session (auth)', () => {
    beforeEach((tc, done) => {
        smtp_client_module.get_client(
            { notes: {} },
            (client) => {
                t.client = client
                done()
            },
            { socket: line_socket.connect() },
        )
    })

    it('authenticates during SMTP conversation', (tc, done) => {
        const message_stream = new message.stream({ main: { spool_after: 1024 } }, '123456789')

        const data = []
        let reading_body = false
        data.push('220 hi')

        t.client.on('greeting', (command) => {
            assert.equal(t.client.response[0], 'hi')
            assert.equal('EHLO', command)
            t.client.send_command(command, 'example.com')
        })

        data.push('EHLO example.com')
        data.push('250 hello')

        t.client.on('helo', () => {
            assert.equal(t.client.response[0], 'hello')
            t.client.send_command('AUTH', 'PLAIN AHRlc3QAdGVzdHBhc3M=')
        })

        t.client.on('auth', () => {
            t.client.send_command('MAIL', 'FROM: me@example.com')
        })

        data.push('AUTH PLAIN AHRlc3QAdGVzdHBhc3M=')
        data.push('235 Authentication successful.')

        data.push('MAIL FROM: me@example.com')
        data.push('250 sender ok')

        t.client.on('mail', () => {
            assert.equal(t.client.response[0], 'sender ok')
            t.client.send_command('RCPT', 'TO: you@example.com')
        })

        data.push('RCPT TO: you@example.com')
        data.push('250 recipient ok')

        t.client.on('rcpt', () => {
            assert.equal(t.client.response[0], 'recipient ok')
            t.client.send_command('DATA')
        })

        data.push('DATA')
        data.push('354 go ahead')

        t.client.on('data', () => {
            assert.equal(t.client.response[0], 'go ahead')
            t.client.start_data(message_stream)
            message_stream.add_line('Header: test\r\n')
            message_stream.add_line('\r\n')
            message_stream.add_line('hi\r\n')
            message_stream.add_line_end()
        })

        data.push('Header: test')
        data.push('')
        data.push('hi')
        data.push('.')
        data.push('250 message queued')

        t.client.on('dot', () => {
            assert.equal(t.client.response[0], 'message queued')
            t.client.send_command('QUIT')
        })

        data.push('QUIT')
        data.push('221 goodbye')

        t.client.on('quit', () => {
            assert.equal(t.client.response[0], 'goodbye')
            done()
        })

        t.client.socket.write = function (line) {
            if (data.length === 0) {
                assert.ok(false)
                return
            }
            const lineStr = Buffer.isBuffer(line) ? line.toString() : line
            assert.equal(`${data.shift()}\r\n`, lineStr)
            if (reading_body && lineStr === '.\r\n') reading_body = false
            if (!reading_body) {
                if (lineStr === 'DATA\r\n') reading_body = true
                setImmediate(() => {
                    while (true) {
                        const line2 = data.shift()
                        this.emit('line', `${line2}\r\n`)
                        if (line2[3] === ' ') break
                    }
                })
            }
            return true
        }

        t.client.socket.emit('line', data.shift())
    })
})

// ─── testUpgradeIsCalledOnSTARTTLS ───────────────────────────────────────────

describe('smtp_client', () => {
    it('testUpgradeIsCalledOnSTARTTLS', () => {
        const cmds = {}
        let upgradeArgs = {}

        const socket = {
            setTimeout: () => {},
            setKeepAlive: () => {},
            on: (eventName, callback) => {
                cmds[eventName] = callback
            },
            upgrade: (arg) => {
                upgradeArgs = arg
            },
        }

        const client = new SMTPClient({ host: 'mx.example.com', port: 25, socket })
        client.load_tls_options({ key: Buffer.from('OutboundTlsKeyLoaded') })

        client.command = 'starttls'
        cmds.line('220 go ahead\r\n')

        const decoder = new StringDecoder('utf8')
        const cent = Buffer.from(upgradeArgs.key)
        assert.equal(decoder.write(cent), 'OutboundTlsKeyLoaded')
    })

    it('startTLS', () => {
        let cmd = ''

        const socket = {
            setTimeout: () => {},
            setKeepAlive: () => {},
            on: () => {},
            upgrade: () => {},
            write: (arg) => {
                cmd = arg
            },
        }

        const client = new SMTPClient({ host: 'mx.example.com', port: 25, socket })
        client.tls_options = {}
        client.secured = false
        client.response = ['STARTTLS']

        smtp_client_module.onCapabilitiesOutbound(client, false, undefined, { enable_tls: true })

        assert.equal(cmd, 'STARTTLS\r\n')
    })
})
