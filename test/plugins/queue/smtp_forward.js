import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import path from 'node:path'

import { Address } from '@haraka/email-address'
import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import Notes from '@haraka/notes'

// Haraka result codes (@haraka/constants)
const OK = 906
const DENY = 902
const DENYSOFT = 903

// ─── Helpers ──────────────────────────────────────────────────────────────────

// repo `test/` dir (holds config/), independent of cwd
const TEST_DIR = path.resolve(import.meta.dirname, '../..')

function makeHmail(notes = {}) {
    const n = new Notes()
    for (const [k, v] of Object.entries(notes)) n.set(k, v)
    return { todo: { notes: n } }
}

/** Mock SMTPClient returned by get_client_plugin stubs. */
class MockSMTPClient extends EventEmitter {
    constructor() {
        super()
        this.smtputf8 = false
        this.response = ['250 OK']
        this.next = null
        this.commands = []
    }

    call_next(code, msg) {
        if (this.next) {
            const n = this.next
            delete this.next
            n(code, msg)
        }
    }

    release() {
        this.released = true
    }

    is_destroyed() {
        return this.released === true
    }

    is_dead_sender() {
        return false
    }

    send_command(cmd, data) {
        this.commands.push(data !== undefined ? `${cmd} ${data}` : cmd)
    }

    start_data() {
        this.started = true
    }

    defer(msg) {
        this.deferred = msg
    }
}

// Temporarily replace smtp_client_mod.get_client_plugin for queue_forward tests
import smtp_client_mod from '../../../smtp_client.js'
import tls_socket from '../../../tls_socket.js'
import config from '@haraka/config'
import * as net_utils from '@haraka/net-utils'
import HMailItem from '../../../outbound/hmail.js'

function stubGetClientPlugin(factory) {
    const orig = smtp_client_mod.get_client_plugin
    smtp_client_mod.get_client_plugin = factory
    return () => {
        smtp_client_mod.get_client_plugin = orig
    }
}

// ─── register ────────────────────────────────────────────────────────────────

describe('smtp_forward register', () => {
    it('registers the queue hook', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        assert.ok(plugin.hooks.queue)
    })

    it('registers the route hook', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        assert.ok(plugin.hooks.route)
        assert.equal(plugin.hooks.get_mx, undefined)
    })

    it('registers check_sender hook when check_sender=true', () => {
        const plugin = makePlugin('queue/smtp_forward', { register: false, configDir: TEST_DIR })
        plugin.load_smtp_forward_ini = function () {
            this.cfg = {
                main: { check_sender: true, check_recipient: true, enable_outbound: true, host: 'localhost', port: 25 },
            }
        }
        plugin.register()
        assert.ok(plugin.hooks.mail)
    })

    it('registers check_recipient hook when check_recipient=true', () => {
        const plugin = makePlugin('queue/smtp_forward', { register: false, configDir: TEST_DIR })
        plugin.load_smtp_forward_ini = function () {
            this.cfg = { main: { check_recipient: true, host: 'localhost', port: 25 } }
        }
        plugin.register()
        assert.ok(plugin.hooks.rcpt)
    })

    it('registers queue_outbound hook when enable_outbound=true', () => {
        const plugin = makePlugin('queue/smtp_forward', { register: false, configDir: TEST_DIR })
        plugin.load_smtp_forward_ini = function () {
            this.cfg = { main: { enable_outbound: true, host: 'localhost', port: 25 } }
        }
        plugin.register()
        assert.ok(plugin.hooks.queue_outbound)
    })

    it('aborts registration when load_errs is non-empty', () => {
        const plugin = makePlugin('queue/smtp_forward', { register: false, configDir: TEST_DIR })
        plugin.load_smtp_forward_ini = function () {
            this.cfg = { main: {} }
            this.load_errs.push('simulated error')
        }
        plugin.register()
        assert.equal(plugin.hooks.queue, undefined)
    })

    it('populates tls_options after register (no-op shape)', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        assert.ok(plugin.tls_options, 'tls_options should be populated after register')
        assert.ok(Array.isArray(plugin.tls_options.no_tls_hosts))
        assert.ok(Array.isArray(plugin.tls_options.force_tls_hosts))
    })
})

// ─── tls_options ─────────────────────────────────────────────────────────────

describe('smtp_forward tls_options', () => {
    let origTlsConfig, origTlsCfg

    beforeEach(() => {
        // Redirect tls_socket.config at test/config so tls.ini fixtures load.
        origTlsConfig = tls_socket.config
        origTlsCfg = tls_socket.cfg
        tls_socket.config = config.module_config(TEST_DIR)
        tls_socket.cfg = undefined
    })

    afterEach(() => {
        tls_socket.config = origTlsConfig
        tls_socket.cfg = origTlsCfg
    })

    it('inherits rejectUnauthorized/minVersion/ciphers from tls.ini [main]', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        assert.equal(plugin.tls_options.rejectUnauthorized, false)
        assert.equal(plugin.tls_options.minVersion, 'TLSv1')
        assert.ok(plugin.tls_options.ciphers)
    })

    it('reload re-derives tls_options', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const first = plugin.tls_options
        plugin.load_smtp_forward_ini()
        assert.ok(plugin.tls_options)
        assert.notEqual(plugin.tls_options, first, 'reload returns a fresh object')
        assert.equal(plugin.tls_options.rejectUnauthorized, false)
    })
})

// ─── load_smtp_forward_ini ────────────────────────────────────────────────────

describe('smtp_forward load_smtp_forward_ini', () => {
    it('loads configuration from ini file', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        assert.ok(plugin.cfg.main)
        assert.equal(plugin.cfg.main.host, 'localhost')
    })

    it('sets up a reload callback', () => {
        // Calling load_smtp_forward_ini again should not crash
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        assert.doesNotThrow(() => plugin.load_smtp_forward_ini())
        assert.ok(plugin.cfg.main)
    })
})

// ─── get_config ───────────────────────────────────────────────────────────────

describe('smtp_forward route_for', () => {
    let plugin, connection

    // Every inherited member is truthy, but only these are also valid RFC-5321
    // domain labels. `__proto__` is not: @haraka/email-address rejects
    // `matt@__proto__` outright, so it cannot arrive as an envelope domain.
    const AS_DOMAIN = ['constructor', 'valueOf', 'toString', 'hasOwnProperty', 'isPrototypeOf']
    const INHERITED = ['__proto__', ...AS_DOMAIN]

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        // JSON round-trip restores Object.prototype, so this exercises the
        // plugin guard rather than haraka-config's null-prototype sections.
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        connection = makeConnection({ withTxn: true })
    })

    for (const name of INHERITED) {
        it(`route_for('${name}') is undefined`, () => {
            assert.equal(plugin.route_for(name), undefined)
        })

        it(`set_queue uses main host for domain '${name}'`, () => {
            assert.equal(plugin.set_queue(connection, 'smtp_forward', name), true)
            assert.equal(connection.transaction.notes.get('queue.next_hop'), 'smtp://localhost:2555')
        })
    }

    for (const name of AS_DOMAIN) {
        it(`get_config falls back to main for recipient domain '${name}'`, () => {
            connection.transaction.rcpt_to.push(new Address(`<matt@${name}>`))
            const cfg = plugin.get_config(connection)
            assert.equal(cfg.host, 'localhost')
            assert.equal(cfg.port, 2555)
        })

        it(`check_sender ignores sender domain '${name}'`, (t, done) => {
            connection.relaying = false
            plugin.check_sender(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                connection,
                [new Address(`<matt@${name}>`)],
            )
        })
    }

    it('route_for still resolves a configured domain', () => {
        assert.equal(plugin.route_for('test.com').host, '1.2.3.4')
    })

    it('route_for returns undefined for an unconfigured domain', () => {
        assert.equal(plugin.route_for('nosuch.com'), undefined)
    })

    it('route_for tolerates a missing key', () => {
        assert.equal(plugin.route_for(undefined), undefined)
        assert.equal(plugin.route_for(''), undefined)
    })
})

describe('smtp_forward get_config', () => {
    let plugin, connection

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        connection = makeConnection({ withTxn: true })
    })

    it('returns main cfg when no transaction', () => {
        connection.transaction = null
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'localhost')
    })

    it('returns main cfg when no rcpt_to (no domain_selector set)', () => {
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'localhost')
        assert.equal(cfg.enable_tls, true)
    })

    it('returns main cfg for null recipient', () => {
        connection.transaction.rcpt_to.push(new Address('<>'))
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'localhost')
    })

    it('returns main cfg for unknown recipient domain', () => {
        connection.transaction.rcpt_to.push(new Address('<matt@example.com>'))
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'localhost')
    })

    it('returns domain config for known recipient domain', () => {
        connection.transaction.rcpt_to.push(new Address('<matt@test.com>'))
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, '1.2.3.4')
        assert.equal(cfg.auth_user, 'postmaster@test.com')
    })

    it('returns domain config with different TLS setting', () => {
        connection.transaction.rcpt_to.push(new Address('<matt@test1.com>'))
        const cfg = plugin.get_config(connection)
        assert.deepEqual(cfg, { host: '1.2.3.4', enable_tls: false })
    })

    it('returns main cfg when domain_selector=mail_from but mail_from is null', () => {
        plugin.cfg.main.domain_selector = 'mail_from'
        connection.transaction.mail_from = null
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'localhost')
    })

    it('returns main cfg when domain_selector=mail_from and null sender', () => {
        plugin.cfg.main.domain_selector = 'mail_from'
        connection.transaction.mail_from = new Address('<>')
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'localhost')
    })

    it('returns domain config for mail_from domain_selector', () => {
        plugin.cfg.main.domain_selector = 'mail_from'
        connection.transaction.mail_from = new Address('<matt@test2.com>')
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, '2.3.4.5')
    })

    it('returns config by full email address when present', () => {
        plugin.cfg.main.domain_selector = 'mail_from'
        plugin.cfg['specific@test.com'] = { host: 'specific.example.com' }
        connection.transaction.mail_from = new Address('<specific@test.com>')
        const cfg = plugin.get_config(connection)
        assert.equal(cfg.host, 'specific.example.com')
    })
})

// ─── check_sender ────────────────────────────────────────────────────────────

describe('smtp_forward check_sender', () => {
    let plugin, connection

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        connection = makeConnection({ withTxn: true })
    })

    it('returns without calling next when no transaction', () => {
        connection.transaction = null
        let nextCalled = false
        plugin.check_sender(
            () => {
                nextCalled = true
            },
            connection,
            [new Address('<a@test.com>')],
        )
        assert.equal(nextCalled, false)
    })

    it('skips and calls next() for null/empty sender', () => {
        let code
        plugin.check_sender(
            (c) => {
                code = c
            },
            connection,
            [new Address('<>')],
        )
        assert.equal(code, undefined) // next() with no args
    })

    it('calls next() when sender domain not in config', () => {
        let called = false
        plugin.check_sender(
            () => {
                called = true
            },
            connection,
            [new Address('<user@unknown.com>')],
        )
        assert.ok(called)
    })

    it('denies spoofed MAIL FROM (domain in cfg, not relaying)', () => {
        connection.relaying = false
        let code
        plugin.check_sender(
            (c) => {
                code = c
            },
            connection,
            [new Address('<user@test.com>')],
        )
        assert.equal(code, DENY)
        const r = connection.transaction.results.get(plugin)
        assert.ok(r.fail.includes('mail_from!spoof'))
    })

    it('passes and calls next() when relaying from local domain', () => {
        connection.relaying = true
        let code
        plugin.check_sender(
            (c) => {
                code = c
            },
            connection,
            [new Address('<user@test.com>')],
        )
        assert.equal(code, undefined)
        assert.ok(connection.transaction.notes.local_sender)
        const r = connection.transaction.results.get(plugin)
        assert.ok(r.pass.includes('mail_from'))
    })
})

// ─── set_queue ────────────────────────────────────────────────────────────────

describe('smtp_forward set_queue', () => {
    let plugin, connection

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        connection = makeConnection({ withTxn: true })
    })

    it('returns false when transaction has no notes (no transaction)', () => {
        connection.transaction = null
        assert.equal(plugin.set_queue(connection, 'smtp_forward', 'test.com'), false)
    })

    it('sets queue.wants on first call', () => {
        const result = plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(result, true)
        assert.equal(connection.transaction.notes.get('queue.wants'), 'smtp_forward')
    })

    it('sets queue.next_hop when domain has a host', () => {
        plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(connection.transaction.notes.get('queue.next_hop'), 'smtp://1.2.3.4:2555')
    })

    it('includes the per-domain port in next_hop', () => {
        plugin.cfg['test.com'].port = 2525
        plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(connection.transaction.notes.get('queue.next_hop'), 'smtp://1.2.3.4:2525')
    })

    it('brackets an IPv6 host in next_hop', () => {
        plugin.cfg['test.com'].host = '2001:db8::1'
        assert.equal(plugin.set_queue(connection, 'smtp_forward', 'test.com'), true)
        assert.equal(connection.transaction.notes.get('queue.next_hop'), 'smtp://[2001:db8::1]:2555')
    })

    it('does not parse a port out of a bare IPv6 host', () => {
        plugin.cfg['test.com'].host = '2001:db8::1:25'
        plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(connection.transaction.notes.get('queue.next_hop'), 'smtp://[2001:db8::1:25]:2555')
    })

    it('omits next_hop for an unparseable host', () => {
        plugin.cfg['test.com'].host = 'not a host'
        assert.equal(plugin.set_queue(connection, 'smtp_forward', 'test.com'), true)
        assert.equal(connection.transaction.notes.get('queue.next_hop'), undefined)
    })

    it('does not set next_hop when domain has no host override', () => {
        // test2.com has host=2.3.4.5, so it will set next_hop
        plugin.set_queue(connection, 'smtp_forward', 'test2.com')
        assert.equal(connection.transaction.notes.get('queue.next_hop'), 'smtp://2.3.4.5:2555')
    })

    it('returns true for undefined domain (no dom_cfg)', () => {
        const result = plugin.set_queue(connection, 'smtp_forward', 'unknown.com')
        assert.equal(result, true)
        assert.equal(connection.transaction.notes.get('queue.wants'), 'smtp_forward')
    })

    it('returns true when queue already set to same value (no dst_host)', () => {
        connection.transaction.notes.set('queue.wants', 'smtp_forward')
        // unknown.com has no host, so dst_host is just from main (localhost)
        const result = plugin.set_queue(connection, 'smtp_forward', 'unknown.com')
        assert.equal(result, true)
    })

    it('returns true when next_hop matches existing next_hop', () => {
        connection.transaction.notes.set('queue.wants', 'smtp_forward')
        connection.transaction.notes.set('queue.next_hop', 'smtp://1.2.3.4:2555')
        const result = plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(result, true)
    })

    it('returns true when next_hop already set but no new dst_host', () => {
        connection.transaction.notes.set('queue.wants', 'smtp_forward')
        connection.transaction.notes.set('queue.next_hop', 'smtp://1.2.3.4')
        // unknown.com has no specific host so dst_host comes from main.host='localhost'
        // Actually let's use a domain with no host to test the !dst_host branch
        delete plugin.cfg.main.host
        const result = plugin.set_queue(connection, 'smtp_forward', 'unknown.com')
        assert.equal(result, true)
    })

    it('returns false when different destination (split transaction)', () => {
        connection.transaction.notes.set('queue.wants', 'smtp_forward')
        connection.transaction.notes.set('queue.next_hop', 'smtp://9.9.9.9')
        // test.com has host=1.2.3.4, which differs from 9.9.9.9
        const result = plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(result, false)
    })

    it('returns false when queue_wanted differs from existing', () => {
        connection.transaction.notes.set('queue.wants', 'outbound')
        const result = plugin.set_queue(connection, 'smtp_forward', 'test.com')
        assert.equal(result, false)
    })
})

// ─── check_recipient ─────────────────────────────────────────────────────────

describe('smtp_forward check_recipient', () => {
    let plugin, connection

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        connection = makeConnection({ withTxn: true })
    })

    it('returns without calling next when no transaction', () => {
        connection.transaction = null
        let called = false
        plugin.check_recipient(
            () => {
                called = true
            },
            connection,
            [new Address('<a@test.com>')],
        )
        assert.equal(called, false)
    })

    it('skips and calls next for rcpt with no host', () => {
        let code
        const rcpt = new Address('<>')
        plugin.check_recipient(
            (c) => {
                code = c
            },
            connection,
            [rcpt],
        )
        assert.equal(code, undefined)
    })

    it('uses outbound queue when relaying as local_sender', () => {
        connection.relaying = true
        connection.transaction.notes.local_sender = true
        let code
        plugin.check_recipient(
            (c) => {
                code = c
            },
            connection,
            [new Address('<user@example.com>')],
        )
        assert.equal(code, OK)
        assert.equal(connection.transaction.notes.get('queue.wants'), 'outbound')
    })

    it('accepts rcpt for a configured domain', () => {
        let code
        plugin.check_recipient(
            (c) => {
                code = c
            },
            connection,
            [new Address('<user@test.com>')],
        )
        assert.equal(code, OK)
    })

    it('denies softly when set_queue fails for configured domain (split transaction)', () => {
        // First call sets queue.wants to smtp_forward for test.com
        plugin.set_queue(connection, 'smtp_forward', 'test.com')
        // Now change the next_hop so the second call conflicts
        connection.transaction.notes.set('queue.next_hop', 'smtp://9.9.9.9')
        let code
        plugin.check_recipient(
            (c) => {
                code = c
            },
            connection,
            [new Address('<user@test.com>')],
        )
        assert.equal(code, DENYSOFT)
    })

    it('denies softly without claiming a split when the host is invalid', () => {
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        plugin.cfg['test.com'].host = 'not a host'
        let code, msg
        plugin.check_recipient(
            (c, m) => {
                code = c
                msg = m
            },
            connection,
            [new Address('<user@test.com>')],
        )
        assert.equal(code, DENYSOFT)
        assert.doesNotMatch(msg, /Split/)
        assert.ok(connection.transaction.results.get(plugin).err.includes('rcpt_to.invalid_host'))
    })

    it('passes through for unconfigured domain (no route)', () => {
        let code
        plugin.check_recipient(
            (c) => {
                code = c
            },
            connection,
            [new Address('<user@unknown.com>')],
        )
        assert.equal(code, undefined) // next() with no args
    })
})

// ─── auth ─────────────────────────────────────────────────────────────────────

describe('smtp_forward auth', () => {
    let plugin, connection, smtp_client

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        connection = makeConnection({ withTxn: true })
        smtp_client = new MockSMTPClient()
    })

    it('does nothing when smtp_client.secured is pending (false)', () => {
        smtp_client.secured = false
        const cfg = { auth_type: 'plain', auth_user: 'user', auth_pass: 'pass', host: 'relay', port: 25 }
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        assert.equal(smtp_client.commands.length, 0) // AUTH not sent
    })

    it('sends AUTH PLAIN credentials when auth_type=plain', () => {
        const cfg = { auth_type: 'plain', auth_user: 'testuser', auth_pass: 'testpass', host: 'relay', port: 25 }
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        assert.ok(smtp_client.commands.some((c) => /^AUTH PLAIN/.test(c)))
    })

    it('AUTH PLAIN base64 encodes \\0user\\0pass', () => {
        const cfg = { auth_type: 'plain', auth_user: 'u', auth_pass: 'p', host: 'relay', port: 25 }
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        const authCmd = smtp_client.commands.find((c) => /^AUTH PLAIN/.test(c))
        assert.ok(authCmd)
        const encoded = authCmd.split(' ')[2]
        assert.equal(Buffer.from(encoded, 'base64').toString(), '\0u\0p')
    })

    it('sends AUTH LOGIN and sets authenticating=true when auth_type=login', () => {
        const cfg = { auth_type: 'login', auth_user: 'testuser', auth_pass: 'testpass', host: 'relay', port: 25 }
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        assert.ok(smtp_client.commands.includes('AUTH LOGIN'))
        assert.equal(smtp_client.authenticating, true)
        assert.equal(smtp_client.authenticated, false)
    })

    it('login: responds to auth_username with base64 username', () => {
        const cfg = { auth_type: 'login', auth_user: 'testuser', auth_pass: 'testpass', host: 'relay', port: 25 }
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        smtp_client.emit('auth_username')
        assert.equal(smtp_client.commands.at(-1), Buffer.from('testuser').toString('base64'))
    })

    it('login: responds to auth_password with base64 password', () => {
        const cfg = { auth_type: 'login', auth_user: 'testuser', auth_pass: 'testpass', host: 'relay', port: 25 }
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        smtp_client.emit('auth_password')
        assert.equal(smtp_client.commands.at(-1), Buffer.from('testpass').toString('base64'))
    })

    it('skips AUTH when secured is undefined (not pending)', () => {
        // secured is undefined → no early return, AUTH PLAIN is sent
        const cfg = { auth_type: 'plain', auth_user: 'u', auth_pass: 'p', host: 'relay', port: 25 }
        delete smtp_client.secured
        plugin.auth(cfg, connection, smtp_client)
        smtp_client.emit('capabilities')
        assert.ok(smtp_client.commands.some((c) => /^AUTH PLAIN/.test(c)))
    })
})

describe('smtp_forward auth over TLS', () => {
    let plugin, connection, smtp_client

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        connection = makeConnection({ withTxn: true })
        smtp_client = new MockSMTPClient()
    })

    const cfg = (extra) => ({ auth_type: 'plain', auth_user: 'u', auth_pass: 'p', host: 'relay', port: 25, ...extra })

    for (const mode of [{ tls: 'opportunistic' }, { enable_tls: true }, { tls: 'required' }]) {
        it(`withholds AUTH on an unencrypted session (${JSON.stringify(mode)})`, () => {
            plugin.auth(cfg(mode), connection, smtp_client)
            smtp_client.emit('capabilities')
            assert.equal(smtp_client.commands.length, 0)
            assert.match(smtp_client.deferred, /AUTH requires TLS/)
        })
    }

    it('sends AUTH once STARTTLS has secured the session', () => {
        smtp_client.secured = true
        plugin.auth(cfg({ tls: 'opportunistic' }), connection, smtp_client)
        smtp_client.emit('capabilities')
        assert.ok(smtp_client.commands.some((c) => /^AUTH PLAIN/.test(c)))
    })

    it('stays quiet once an earlier listener released the client', () => {
        plugin.auth(cfg({ tls: 'required' }), connection, smtp_client)
        smtp_client.released = true
        smtp_client.emit('capabilities')
        assert.equal(smtp_client.deferred, undefined)
        assert.equal(smtp_client.commands.length, 0)
    })

    it('waits for the EHLO that follows XCLIENT before deciding on AUTH', () => {
        plugin.auth(cfg({ tls: 'opportunistic' }), connection, smtp_client)
        smtp_client.command = 'xclient'
        smtp_client.emit('capabilities')
        assert.equal(smtp_client.deferred, undefined)
        assert.equal(smtp_client.commands.length, 0)
    })

    it('sends AUTH over plaintext when tls=none', () => {
        plugin.auth(cfg({ tls: 'none' }), connection, smtp_client)
        smtp_client.emit('capabilities')
        assert.ok(smtp_client.commands.some((c) => /^AUTH PLAIN/.test(c)))
    })
})

// ─── forward_enabled ──────────────────────────────────────────────────────────

describe('smtp_forward forward_enabled', () => {
    let plugin, connection

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        connection = makeConnection({ withTxn: true })
    })

    it('returns false when queue.wants is set to a non smtp_forward value', () => {
        connection.transaction.notes.set('queue.wants', 'outbound')
        assert.equal(plugin.forward_enabled(connection, plugin.cfg.main), false)
    })

    it('returns false when relaying and outbound is disabled', () => {
        connection.relaying = true
        // enable_outbound is false by default in test config
        assert.equal(plugin.forward_enabled(connection, plugin.cfg.main), false)
    })

    it('returns true when queue.wants is smtp_forward', () => {
        connection.transaction.notes.set('queue.wants', 'smtp_forward')
        assert.equal(plugin.forward_enabled(connection, plugin.cfg.main), true)
    })

    it('returns true when not relaying (even if outbound disabled)', () => {
        connection.relaying = false
        assert.equal(plugin.forward_enabled(connection, plugin.cfg.main), true)
    })

    it('returns true when relaying and outbound is enabled', () => {
        connection.relaying = true
        plugin.cfg.main.enable_outbound = true
        assert.equal(plugin.forward_enabled(connection, plugin.cfg.main), true)
    })
})

// ─── queue_forward ────────────────────────────────────────────────────────────

describe('smtp_forward split routes', () => {
    let plugin, connection, restore, sessions

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = {
            main: { host: 'main', port: 25 },
            'a.test': { host: 'a', port: 25 },
            'a2.test': { host: 'a', port: 25 },
            'a-auth.test': { host: 'a', port: 25, auth_type: 'plain', auth_user: 'u', auth_pass: 'p' },
            'a-tls.test': { host: 'a', port: 25, tls: 'verified' },
            'b.test': { host: 'b', port: 25 },
            'direct.test': { enable_outbound: false },
        }
        connection = makeConnection({ mailFrom: '<sender@example.com>', rcptTo: [] })
        connection.relaying = false
        sessions = []
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => {
            if (cfg.host === 'throws') throw new Error('no backend')
            const client = new MockSMTPClient()
            sessions.push({ host: cfg.host, client })
            cb(null, client)
        })
    })

    afterEach(() => restore())

    const set_rcpts = (...domains) => {
        connection.transaction.rcpt_to = domains.map((d) => new Address(`<u@${d}>`))
    }
    const defer_result = () => {
        const calls = []
        plugin.defer_split_route((...args) => calls.push(args), connection)
        assert.equal(calls.length, 1)
        return calls[0][0]
    }
    const forward = () => {
        const calls = []
        plugin.queue_forward((...args) => calls.push(args), connection)
        return calls
    }
    const accept = ({ client }) => {
        client.emit('mail')
        while (client.commands.at(-1) !== 'DATA') client.emit('rcpt')
        client.emit('data')
        client.emit('dot')
    }
    const sent = () =>
        sessions.map(({ host, client }) => [
            host,
            client.commands.filter((c) => c.startsWith('RCPT')).map((c) => /<(.*)>/.exec(c)[1]),
        ])

    describe('defer_split_route', () => {
        for (const [domains, expected] of [
            [['a.test'], undefined],
            [['a.test', 'a.test'], undefined],
            [['a.test', 'a2.test'], undefined],
            [['x.test', 'y.test'], undefined],
            [['a.test', 'b.test'], DENYSOFT],
            [['a.test', 'x.test'], DENYSOFT],
            [['x.test', 'a.test'], DENYSOFT],
            [['a.test', 'a-auth.test'], DENYSOFT],
            [['a.test', 'a-tls.test'], DENYSOFT],
        ]) {
            it(`${expected ? 'defers' : 'accepts'} the last of ${domains.join(', ')}`, () => {
                set_rcpts(...domains)
                assert.equal(defer_result(), expected)
            })
        }

        it('is registered, whichever plugin accepts the recipient', () => {
            const hooks = []
            plugin.register_hook = (...args) => hooks.push(args)
            plugin.register()
            assert.ok(hooks.some(([hook, method]) => hook === 'rcpt_ok' && method === 'defer_split_route'))
        })

        it('accepts a first recipient that expands to several routes', () => {
            set_rcpts('a.test', 'b.test')
            connection.rcpt_group = { start: 0 }
            assert.equal(defer_result(), undefined)
        })

        it('defers a later recipient when any of its targets has another route', () => {
            set_rcpts('a.test', 'b.test', 'a.test')
            connection.rcpt_group = { start: 1 }
            assert.equal(defer_result(), DENYSOFT)
        })

        it('accepts mixed routes from a relaying client', () => {
            set_rcpts('a.test', 'b.test')
            connection.relaying = true
            assert.equal(defer_result(), undefined)
        })

        it('accepts mixed routes that another queue plugin will deliver', () => {
            set_rcpts('a.test', 'b.test')
            connection.transaction.notes.set('queue.wants', 'lmtp')
            assert.equal(defer_result(), undefined)
        })

        it('accepts mixed recipients when the sender selects the route', () => {
            set_rcpts('a.test', 'b.test')
            plugin.cfg.main.domain_selector = 'mail_from'
            assert.equal(defer_result(), undefined)
        })
    })

    describe('queue_forward', () => {
        it('sends each recipient only to its own backend', () => {
            set_rcpts('a.test', 'b.test', 'a2.test', 'x.test')
            const calls = forward()
            for (let i = 0; i < 3; i++) {
                assert.deepEqual(calls, [])
                accept(sessions[i])
            }
            assert.deepEqual(sent(), [
                ['a', ['u@a.test', 'u@a2.test']],
                ['b', ['u@b.test']],
                ['main', ['u@x.test']],
            ])
            assert.equal(calls.length, 1)
            assert.equal(calls[0][0], OK)
        })

        it('reports a later refusal', () => {
            set_rcpts('a.test', 'b.test')
            const calls = forward()
            accept(sessions[0])
            sessions[1].client.emit('bad_code', '550', 'no')
            assert.deepEqual(calls, [[DENY, 'no']])
        })

        it('stops at the first backend that refuses', () => {
            set_rcpts('a.test', 'b.test')
            const calls = forward()
            sessions[0].client.emit('bad_code', '450', 'later')
            assert.deepEqual(calls, [[DENYSOFT, 'later']])
            assert.equal(sessions.length, 1)
        })

        it('defers when a later backend is unreachable', () => {
            set_rcpts('a.test', 'b.test')
            const calls = forward()
            accept(sessions[0])
            sessions[1].client.call_next()
            assert.equal(calls.length, 1)
            assert.equal(calls[0][0], DENYSOFT)
        })

        it('defers when a later session cannot start', () => {
            set_rcpts('a.test', 'b.test')
            plugin.cfg['b.test'].host = 'throws'
            const calls = forward()
            assert.doesNotThrow(() => accept(sessions[0]))
            assert.equal(calls.length, 1)
            assert.equal(calls[0][0], DENYSOFT)
        })

        it('stops when the client has begun another message', () => {
            set_rcpts('a.test', 'b.test')
            const calls = forward()
            const { client } = sessions[0]
            client.emit('mail')
            client.emit('rcpt')
            client.emit('data')
            connection.transaction = makeConnection({ rcptTo: ['<other@c.test>'] }).transaction
            client.emit('dot')
            assert.equal(sessions.length, 1)
            assert.deepEqual(calls, [])
            assert.ok(client.released)
        })

        it('sends an empty section to the main destination, in the same session', () => {
            set_rcpts('x.test', 'empty.test')
            plugin.cfg['empty.test'] = {}
            const calls = forward()
            accept(sessions[0])
            assert.deepEqual(sent(), [['main', ['u@x.test', 'u@empty.test']]])
            assert.equal(calls[0][0], OK)
        })

        it('starts no session when a route has no destination', () => {
            set_rcpts('a.test', 'x.test')
            delete plugin.cfg.main.host
            assert.deepEqual(forward(), [[]])
            assert.equal(sessions.length, 0)
        })

        it('leaves enable_outbound=false recipients to outbound, then restores the list', () => {
            set_rcpts('a.test', 'direct.test')
            plugin.cfg.main.enable_outbound = true
            connection.relaying = true
            const { notes } = connection.transaction
            notes.set('queue.wants', 'smtp_forward')
            notes.set('queue.next_hop', 'smtp://a:25')
            const addresses = () => connection.transaction.rcpt_to.map((r) => r.address)

            const calls = forward()
            accept(sessions[0])
            assert.deepEqual(sent(), [['a', ['u@a.test']]])
            assert.deepEqual(calls, [[]])
            assert.deepEqual(addresses(), ['u@direct.test'])
            assert.equal(notes.get('queue.next_hop'), undefined)

            plugin.restore_rcpts(() => {}, connection)
            assert.deepEqual(addresses(), ['u@a.test', 'u@direct.test'])
        })
    })

    describe('get_route', () => {
        const route = (domain) => {
            set_rcpts(domain)
            return plugin.get_route(connection, connection.transaction.rcpt_to[0])
        }

        it('defaults the port to the main port, then 25', () => {
            plugin.cfg['np.test'] = { host: 'np' }
            plugin.cfg.main.port = 2525
            assert.equal(route('np.test').port, 2525)
            delete plugin.cfg.main.port
            assert.equal(route('np.test').port, 25)
        })

        it('keeps the main credentials from a section with its own host', () => {
            Object.assign(plugin.cfg.main, { auth_type: 'plain', auth_user: 'u', auth_pass: 'p' })
            assert.equal(route('b.test').auth_user, undefined)
        })

        it('uses the main AUTH and TLS along with the main host', () => {
            Object.assign(plugin.cfg.main, { auth_user: 'u', tls: 'verified' })
            plugin.cfg['empty.test'] = {}
            const { host, auth_user, tls } = route('empty.test')
            assert.deepEqual({ host, auth_user, tls }, { host: 'main', auth_user: 'u', tls: 'verified' })
        })
    })

    describe('check_recipient', () => {
        const check = (domain) => {
            let code
            plugin.check_recipient((c) => (code = c), connection, [new Address(`<u@${domain}>`)])
            return code
        }

        for (const [name, setup, expected] of [
            ['defers a second route', () => {}, DENYSOFT],
            ['accepts a second route from a relaying client', () => (connection.relaying = true), OK],
            ['accepts an alias that spans routes', () => (connection.rcpt_group = { start: 0 }), OK],
        ]) {
            it(name, () => {
                setup()
                assert.equal(check('a.test'), OK)
                assert.equal(check('b.test'), expected)
                const next_hop = connection.transaction.notes.get('queue.next_hop')
                assert.equal(next_hop, expected === OK ? undefined : 'smtp://a:25')
            })
        }

        it('still defers a relaying client whose message has another queue', () => {
            connection.relaying = true
            connection.transaction.notes.set('queue.wants', 'outbound')
            assert.equal(check('a.test'), DENYSOFT)
        })
    })
})

describe('smtp_forward queue_forward', () => {
    let plugin, connection, restore

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        connection = makeConnection({
            mailFrom: '<sender@example.com>',
            rcptTo: ['<rcpt@example.com>'],
        })
        connection.relaying = false
    })

    afterEach(() => {
        if (restore) {
            restore()
            restore = null
        }
    })

    it('returns without calling next when remote.closed', () => {
        connection.remote.closed = true
        let called = false
        plugin.queue_forward(() => {
            called = true
        }, connection)
        assert.equal(called, false)
    })

    it('calls next() when forward_enabled returns false', (t, done) => {
        connection.relaying = true // outbound disabled → forward_enabled=false
        plugin.queue_forward((code) => {
            assert.equal(code, undefined)
            done()
        }, connection)
    })

    it('forwards mail: mail event triggers first RCPT', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        plugin.queue_forward(() => {}, connection)
        client.emit('mail')

        assert.ok(client.commands.some((c) => /^RCPT TO:/.test(c)))
        done()
    })

    it('sends DATA after last RCPT TO', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        plugin.queue_forward(() => {}, connection)
        client.emit('mail') // sends RCPT TO for index 0
        client.emit('rcpt') // one_message_per_rcpt=true, sends DATA

        // wait for the DATA command
        assert.ok(client.commands.some((c) => c === 'DATA' || c.includes('DATA')))
        done()
    })

    it('data event calls start_data with message_stream', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        plugin.queue_forward(() => {}, connection)
        client.emit('mail')
        client.emit('rcpt') // sends DATA (one_message_per_rcpt)
        client.emit('data')

        assert.ok(client.started)
        done()
    })

    it('dot event calls next(OK) and releases when all rcpts done', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        let gotCode
        plugin.queue_forward((code) => {
            gotCode = code
        }, connection)

        client.emit('mail')
        client.emit('rcpt')
        client.emit('data')
        client.emit('dot')

        // release() is called after call_next() in the dot handler
        assert.equal(gotCode, OK)
        assert.ok(client.released)
        done()
    })

    describe('one_message_per_rcpt', () => {
        let client, verdicts

        const forward = (count) => {
            const users = count ? Array.from({ length: count }, (_, i) => `r${i}`) : ['a', 'b']
            connection.transaction.rcpt_to = users.map((user) => new Address(`<${user}@example.com>`))
            client = new MockSMTPClient()
            restore = stubGetClientPlugin((plug, conn, c, cb) => cb(null, client))
            verdicts = []
            plugin.queue_forward((...args) => verdicts.push(args), connection)
        }
        const check_both = () => {
            for (const event of ['mail', 'rcpt', 'rset', 'mail', 'rcpt', 'rset']) client.emit(event)
        }

        it('checks every recipient before it sends a copy to each', () => {
            forward()
            check_both()
            for (const event of ['mail', 'rcpt', 'data', 'dot', 'rset', 'mail', 'rcpt', 'data', 'dot']) {
                client.emit(event)
            }
            const mail = 'MAIL FROM:<sender@example.com>'
            const [a, b] = ['RCPT TO:<a@example.com>', 'RCPT TO:<b@example.com>']
            assert.deepEqual(client.commands, [
                ...[a, 'RSET', mail, b, 'RSET', mail],
                ...[a, 'DATA', 'RSET', mail, b, 'DATA'],
            ])
            assert.equal(verdicts[0][0], OK)
        })

        for (const [code, verdict] of [
            ['550', DENY],
            ['450', DENYSOFT],
        ]) {
            it(`sends no copy when the backend answers ${code} to a later recipient`, () => {
                forward()
                for (const event of ['mail', 'rcpt', 'rset', 'mail']) client.emit(event)
                client.emit('bad_code', code, 'no')
                assert.ok(!client.commands.includes('DATA'))
                assert.deepEqual(verdicts, [[verdict, 'no']])
            })
        }

        it('sends the copies unchecked to more recipients than a server may allow RSETs for', () => {
            forward(9)
            client.emit('mail')
            client.emit('rcpt')
            assert.deepEqual(client.commands, ['RCPT TO:<r0@example.com>', 'DATA'])
        })

        it('stops checking a slow backend', (tc) => {
            tc.mock.timers.enable({ apis: ['Date'] })
            forward(3)
            client.emit('mail')
            client.emit('rcpt')
            tc.mock.timers.tick(5001)
            for (const event of ['rset', 'mail', 'rcpt']) client.emit(event)
            const mail = 'MAIL FROM:<sender@example.com>'
            const rcpt = 'RCPT TO:<r0@example.com>'
            assert.deepEqual(client.commands, [rcpt, 'RSET', mail, rcpt, 'DATA'])
        })

        it('downgrades the sender in every MAIL to a backend without SMTPUTF8', () => {
            connection.transaction.mail_from = new Address('<a@b\u00fccher.example>')
            forward()
            check_both()
            const mails = client.commands.filter((c) => c.startsWith('MAIL'))
            assert.deepEqual(new Set(mails), new Set(['MAIL FROM:<a@xn--bcher-kva.example>']))
        })
    })

    it('rset event sends MAIL FROM', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        plugin.queue_forward(() => {}, connection)
        client.commands = []
        client.emit('rset')

        assert.ok(client.commands.some((c) => /^MAIL FROM:/.test(c)))
        done()
    })

    it('the MAIL FROM after rset declares SMTPUTF8, like the first', () => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))
        connection.transaction.mail_from = new Address('<user@münchen.example>')

        plugin.queue_forward(() => {}, connection)
        client.commands = []
        client.smtputf8 = true
        client.emit('rset')

        assert.deepEqual(client.commands, ['MAIL FROM:<user@münchen.example> SMTPUTF8'])
    })

    it('bad_code 5xx emits DENY and releases', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        let gotCode
        plugin.queue_forward((code) => {
            gotCode = code
        }, connection)

        client.emit('bad_code', '550', 'User unknown')

        // release() is called after call_next() in the bad_code handler
        assert.equal(gotCode, DENY)
        assert.ok(client.released)
        done()
    })

    it('bad_code 4xx emits DENYSOFT and releases', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        plugin.queue_forward((code) => {
            assert.equal(code, DENYSOFT)
            done()
        }, connection)

        client.emit('bad_code', '421', 'Service unavailable')
    })

    it('dead_sender: adds err result and skips forwarding', (t, done) => {
        const client = new MockSMTPClient()
        client.is_dead_sender = () => true
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        plugin.queue_forward(() => {}, connection)
        client.emit('mail')

        const r = connection.transaction.results.get(plugin)
        assert.ok(r.err.some((e) => /dead sender/.test(e)))
        done()
    })

    it('calls plugin.auth when auth_user is configured in cfg', (t, done) => {
        const client = new MockSMTPClient()
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => cb(null, client))

        // point the connection to test.com domain which has auth_user in the ini
        connection.transaction.rcpt_to = [new Address('<user@test.com>')]

        let authCalled = false
        const origAuth = plugin.auth
        plugin.auth = () => {
            authCalled = true
        }
        plugin.queue_forward(() => {}, connection)
        plugin.auth = origAuth

        assert.ok(authCalled)
        done()
    })

    it('uses forwarding_host_pool when configured', (t, done) => {
        const client = new MockSMTPClient()
        let capturedCfg
        restore = stubGetClientPlugin((plug, conn, cfg, cb) => {
            capturedCfg = cfg
            cb(null, client)
        })

        plugin.cfg.main.forwarding_host_pool = '10.0.0.1:25'
        delete plugin.cfg.main.host
        plugin.queue_forward(() => {}, connection)

        assert.ok(capturedCfg.forwarding_host_pool)
        done()
    })
})

// ─── get_mx_next_hop ─────────────────────────────────────────────────────────

describe('smtp_forward get_mx_next_hop', () => {
    it('parses smtp URL with port', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const mx_val = plugin.get_mx_next_hop('smtp://10.0.0.1:587')
        assert.equal(mx_val.exchange, '10.0.0.1')
        assert.equal(mx_val.port, 587)
        assert.equal(mx_val.priority, 0)
    })

    it('defaults port to 25 for smtp without explicit port', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const mx_val = plugin.get_mx_next_hop('smtp://10.0.0.1')
        assert.equal(mx_val.port, 25)
    })

    it('parses lmtp URL and sets using_lmtp=true with port 24', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const mx_val = plugin.get_mx_next_hop('lmtp://10.0.0.2')
        assert.equal(mx_val.using_lmtp, true)
        assert.equal(mx_val.port, 24)
    })

    it('strips brackets from an IPv6 literal', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const mx_val = plugin.get_mx_next_hop('smtp://[2001:db8::1]:2525')
        assert.equal(mx_val.exchange, '2001:db8::1')
        assert.equal(mx_val.port, 2525)
    })

    it('defaults port for a bracketed IPv6 literal', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const mx_val = plugin.get_mx_next_hop('lmtp://[::1]')
        assert.equal(mx_val.exchange, '::1')
        assert.equal(mx_val.port, 24)
    })

    it('round-trips set_queue next_hop for an IPv6 host', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        plugin.cfg['test.com'].host = '2001:db8::1'
        const connection = makeConnection({ withTxn: true })
        plugin.set_queue(connection, 'smtp_forward', 'test.com')
        const mx_val = plugin.get_mx_next_hop(connection.transaction.notes.get('queue.next_hop'))
        assert.equal(mx_val.exchange, '2001:db8::1')
        assert.equal(mx_val.port, 2555)
    })

    it('extracts auth credentials from URL', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        const mx_val = plugin.get_mx_next_hop('smtp://user:secret@10.0.0.1:25')
        assert.equal(mx_val.auth_type, 'plain')
        assert.equal(mx_val.auth_user, 'user')
        assert.equal(mx_val.auth_pass, 'secret')
    })

    it('decodes the auth credentials, as get_mx does', () => {
        const plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        for (const [userinfo, auth_user, auth_pass] of [
            ['user%40example.com:p%3Ass%2Fw', 'user@example.com', 'p:ss/w'],
            ['user:p{w}', 'user', 'p{w}'],
            ['user:100%', 'user', '100%'],
        ]) {
            const next_hop = `smtp://${userinfo}@10.0.0.1:25`
            const mx = plugin.get_mx_next_hop(next_hop)
            assert.deepEqual([mx.auth_user, mx.auth_pass], [auth_user, auth_pass])
            const { auth_user: user, auth_pass: pass } = new net_utils.HarakaMx(next_hop)
            assert.deepEqual([user, pass], [auth_user, auth_pass])
        }
    })
})

// ─── find_mx ──────────────────────────────────────────────────────────────────

describe('smtp_forward find_mx', () => {
    let plugin, hmail

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        hmail = makeHmail()
    })

    it('returns no route for undefined domains', (t, done) => {
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, undefined)
                assert.equal(mx, undefined)
                done()
            },
            hmail,
            'undefined.com',
        )
    })

    it('returns no route when queue.wants is not smtp_forward or outbound', (t, done) => {
        hmail.todo.notes.set('queue.wants', 'some_other_queue')
        plugin.find_mx(
            (code) => {
                assert.equal(code, undefined)
                done()
            },
            hmail,
            'test.com',
        )
    })

    it('returns route from next_hop URL when queue.wants=smtp_forward', (t, done) => {
        hmail.todo.notes.set('queue.wants', 'smtp_forward')
        hmail.todo.notes.set('queue.next_hop', 'smtp://4.3.2.1:465')
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.exchange, '4.3.2.1')
                assert.equal(mx.port, 465)
                done()
            },
            hmail,
            'anything.com',
        )
    })

    it('returns route for configured domain', (t, done) => {
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.exchange, '1.2.3.4')
                assert.equal(mx.port, 2555)
                assert.equal(mx.auth_user, 'postmaster@test.com')
                assert.equal(mx.auth_pass, 'superDuperSecret')
                done()
            },
            hmail,
            'test.com',
        )
    })

    it('passes the domain tls mode to outbound', (t, done) => {
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.tls, 'none')
                done()
            },
            hmail,
            'test1.com',
        )
    })

    it('the domain tls mode survives HarakaMx and reaches outbound', (t, done) => {
        plugin.cfg['test1.com'].tls = 'required'
        plugin.find_mx(
            (code, mx) => {
                const harakaMx = new net_utils.HarakaMx(mx)
                const tls_mode = HMailItem.prototype.get_tls_mode.call({ todo: { domain: 'test1.com' } }, harakaMx)
                assert.equal(tls_mode, 'required')
                done()
            },
            hmail,
            'test1.com',
        )
    })

    it('applies the domain tls mode to a queue.next_hop route', (t, done) => {
        plugin.cfg['test.com'].tls = 'verified'
        hmail.todo.notes.set('queue.wants', 'smtp_forward')
        hmail.todo.notes.set('queue.next_hop', 'smtp://1.2.3.4:2555')
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.exchange, '1.2.3.4')
                assert.equal(mx.tls, 'verified')
                done()
            },
            hmail,
            'test.com',
        )
    })

    it('omits tls when the domain sets no tls mode', (t, done) => {
        delete plugin.cfg['test.com'].enable_tls
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.tls, undefined)
                done()
            },
            hmail,
            'test.com',
        )
    })

    it('returns no route (DNS MX) for unconfigured domain when queue.wants=outbound', (t, done) => {
        hmail.todo.notes.set('queue.wants', 'outbound')
        plugin.find_mx(
            (code) => {
                assert.equal(code, undefined)
                done()
            },
            hmail,
            'notconfigured.com',
        )
    })

    it('uses lmtp URL and sets using_lmtp when next_hop is lmtp', (t, done) => {
        hmail.todo.notes.set('queue.wants', 'smtp_forward')
        hmail.todo.notes.set('queue.next_hop', 'lmtp://4.3.2.1')
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.using_lmtp, true)
                assert.equal(mx.port, 24)
                done()
            },
            hmail,
            'anywhere.com',
        )
    })

    it('uses mail_from host when domain_selector=mail_from', (t, done) => {
        plugin.cfg.main.domain_selector = 'mail_from'
        hmail.todo.mail_from = new Address('<sender@test.com>')
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.exchange, '1.2.3.4')
                done()
            },
            hmail,
            'anything.com',
        )
    })

    it('applies mx_opts from domain config', (t, done) => {
        plugin.cfg['test.com'].bind = '192.168.1.1'
        plugin.cfg['test.com'].bind_helo = 'relay.example.com'
        plugin.find_mx(
            (code, mx) => {
                assert.equal(code, OK)
                assert.equal(mx.bind, '192.168.1.1')
                assert.equal(mx.bind_helo, 'relay.example.com')
                done()
            },
            hmail,
            'test.com',
        )
    })

    describe('the login and TLS mode of the destination', () => {
        const login = { auth_type: 'plain', auth_user: 'main', auth_pass: 'secret' }
        const on_master = { priority: 0, exchange: 'm', port: 25 }
        let warnings

        beforeEach(() => {
            plugin.tls_options = tls_socket.load_plugin_tls_options()
        })

        const find_mx = (main, section, next_hop) => {
            plugin.cfg = { main: { host: 'm', enable_tls: false, ...main }, 'd.com': section }
            warnings = []
            plugin.logwarn = (msg) => warnings.push(msg)
            hmail.todo.notes = new Notes()
            if (next_hop) {
                hmail.todo.notes.set('queue.wants', 'smtp_forward')
                hmail.todo.notes.set('queue.next_hop', next_hop)
            }
            let route
            plugin.find_mx((rc, mx) => (route = mx), hmail, 'd.com')
            return route
        }

        for (const tls of ['required', 'verified', 'none']) {
            it(`come from [main] with tls=${tls}`, () => {
                assert.deepEqual(find_mx({ ...login, tls }, {}), { ...on_master, ...login, tls })
                assert.deepEqual(warnings, [])
            })
        }

        it('leave the route alone, with a warning, when no TLS mode is chosen', () => {
            for (const main of [{}, { tls: 'opportunistic' }, { enable_tls: true }, { tls: 'typo' }]) {
                assert.deepEqual(find_mx({ ...login, ...main }, {}), on_master)
                assert.equal(warnings.length, 1)
                assert.ok(!warnings[0].includes('secret'))
            }
        })

        it('prefer the TLS mode of the section', () => {
            assert.equal(find_mx({ ...login, tls: 'none' }, { tls: 'verified' }).tls, 'verified')
            assert.deepEqual(find_mx({ ...login, tls: 'none' }, { enable_tls: true }), {
                ...on_master,
                tls: 'opportunistic',
            })
            // no plaintext login where [main] wants TLS
            assert.deepEqual(find_mx({ ...login, tls: 'verified' }, { enable_tls: false }), {
                ...on_master,
                tls: 'none',
            })
        })

        it('prefer the login of the section, or the part it has', () => {
            const own = { auth_user: 'own', auth_pass: 'other' }
            assert.deepEqual(find_mx(login, own), { ...on_master, ...own })
            assert.deepEqual(warnings, [])
            assert.deepEqual(find_mx({ ...login, tls: 'required' }, { auth_user: 'own' }), {
                ...on_master,
                ...login,
                auth_user: 'own',
                tls: 'required',
            })
        })

        it('use the TLS mode of [main] without a login too', () => {
            assert.deepEqual(find_mx({ tls: 'verified' }, {}), { ...on_master, tls: 'verified' })
            assert.deepEqual(find_mx({}, {}), on_master)
            assert.deepEqual(warnings, [])
        })

        it('leave using_lmtp, bind and bind_helo in [main]', () => {
            const main = { using_lmtp: true, bind: '10.0.0.9', bind_helo: 'relay.test', tls: 'required' }
            assert.deepEqual(find_mx({ ...login, ...main }, {}), { ...on_master, ...login, tls: 'required' })
        })

        it('never send the login of [main] to another host', () => {
            const main = { ...login, tls: 'required' }
            assert.deepEqual(find_mx(main, { host: 'other' }), { ...on_master, exchange: 'other' })
            assert.deepEqual(find_mx(main, { forwarding_host_pool: 'a:25,b:25' }), on_master)
            assert.deepEqual(find_mx(main, {}, 'lmtp://10.0.0.2'), {
                priority: 0,
                exchange: '10.0.0.2',
                port: 24,
                using_lmtp: true,
            })
            assert.deepEqual(find_mx({ ...main, host: 'm:x' }, {}, 'smtp://m:25'), on_master)
        })

        describe('with a [tls] section that outbound does not use', () => {
            const verified = { ...on_master, ...login, tls: 'verified' }

            const only_verified = (host = 'm') => {
                const main = { ...login, host }
                const no_login = { ...on_master, exchange: host }
                assert.deepEqual(find_mx({ ...main, tls: 'verified' }, {}), { ...verified, exchange: host })
                assert.deepEqual(warnings, [])
                assert.deepEqual(find_mx({ ...main, tls: 'required' }, {}), { ...no_login, tls: 'required' })
                assert.deepEqual(warnings, [`outbound to ${host} won't use the login, set tls to verified`])
                assert.deepEqual(find_mx({ ...main, tls: 'required' }, {}, `smtp://${host}:25`), {
                    ...no_login,
                    tls: 'required',
                })
                assert.equal(warnings.length, 1)
            }

            it('rejectUnauthorized=true needs tls=verified for the login', () => {
                plugin.tls_options.rejectUnauthorized = true
                only_verified()
                // queue_forward doesn't check a certificate with tls=none either
                assert.deepEqual(find_mx({ ...login, tls: 'none' }, {}), { ...on_master, ...login, tls: 'none' })
            })

            it('force_tls_hosts with the host needs tls=verified for the login', () => {
                plugin.tls_options.force_tls_hosts = ['m', '10.0.0.0/8']
                only_verified()
                only_verified('10.0.0.5')
                for (const main of [{}, { tls: 'none' }, { tls: 'opportunistic' }]) {
                    assert.deepEqual(find_mx({ ...login, ...main }, {}), on_master)
                    assert.deepEqual(warnings, ["outbound to m won't use the login, set tls to verified"])
                }
            })

            it('force_tls_hosts matches the host as configured, though queue.next_hop is in lower case', () => {
                plugin.tls_options.force_tls_hosts = ['Relay.Example']
                const main = { ...login, host: 'Relay.Example', tls: 'required' }
                const next_hop = plugin.get_next_hop.call({ cfg: { main } }, {})
                assert.equal(next_hop, 'smtp://relay.example:25')
                assert.deepEqual(find_mx(main, {}, next_hop), {
                    ...on_master,
                    exchange: 'relay.example',
                    tls: 'required',
                })
                assert.equal(warnings.length, 1)
            })

            it('force_tls_hosts with an address needs it for every host name', () => {
                plugin.tls_options.force_tls_hosts = ['10.0.0.5']
                only_verified()
            })

            it('force_tls_hosts with other hosts does not', () => {
                plugin.tls_options.force_tls_hosts = ['other', '10.0.0.5']
                const main = { ...login, host: '10.0.0.6', tls: 'required' }
                assert.deepEqual(find_mx(main, {}), { ...on_master, ...login, exchange: '10.0.0.6', tls: 'required' })
                plugin.tls_options.force_tls_hosts = ['other']
                assert.deepEqual(find_mx({ ...login, tls: 'required' }, {}), {
                    ...on_master,
                    ...login,
                    tls: 'required',
                })
                assert.deepEqual(warnings, [])
            })

            it('no_tls_hosts with the host leaves the route alone', () => {
                plugin.tls_options.no_tls_hosts = ['m']
                assert.deepEqual(find_mx({ ...login, tls: 'required' }, {}), on_master)
                assert.deepEqual(warnings, ["outbound to m won't use the login, set tls to none"])
                assert.deepEqual(find_mx({ ...login, tls: 'none' }, {}), { ...on_master, ...login, tls: 'none' })
            })

            it('keeps a login that is in the section, as before', () => {
                plugin.tls_options.rejectUnauthorized = true
                const own = { host: 'own', auth_user: 'u', auth_pass: 'p', tls: 'required' }
                const { host, ...rest } = own
                assert.deepEqual(find_mx({}, own), { ...on_master, exchange: host, ...rest })
            })
        })

        it('go with the queue.next_hop that check_recipient sets', () => {
            assert.deepEqual(find_mx({ ...login, tls: 'required' }, {}, 'smtp://m:25'), {
                ...on_master,
                ...login,
                tls: 'required',
            })
            const own = { host: 'own', auth_user: 'u', auth_pass: 'p' }
            assert.deepEqual(find_mx({}, { ...own, tls: 'verified' }, 'smtp://own:25'), {
                ...on_master,
                exchange: 'own',
                auth_user: 'u',
                auth_pass: 'p',
                tls: 'verified',
            })
            assert.deepEqual(find_mx({}, own, 'smtp://own:25'), { ...on_master, exchange: 'own' })
            assert.equal(warnings.length, 1)
        })
    })
})

// ─── route ────────────────────────────────────────────────────────────────────

describe('smtp_forward route', () => {
    let plugin, hmail

    const route = (domain) =>
        new Promise((resolve) => {
            plugin.route((code, changes) => resolve({ code, changes }), hmail, {
                domain,
                transport: 'smtp',
                relay: null,
            })
        })

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        hmail = makeHmail()
    })

    it('leaves an unconfigured domain to get_mx and DNS', async () => {
        assert.deepEqual(await route('undefined.com'), { code: undefined, changes: undefined })
    })

    it('relays a configured domain with its MX options', async () => {
        const { code, changes } = await route('test.com')
        assert.equal(code, OK)
        assert.equal(changes.relay.exchange, '1.2.3.4')
        assert.equal(changes.relay.port, 2555)
        assert.equal(changes.relay.auth_user, 'postmaster@test.com')
        assert.equal(changes.relay.auth_pass, 'superDuperSecret')
    })

    it('relays a queue.next_hop by LMTP', async () => {
        hmail.todo.notes.set('queue.wants', 'smtp_forward')
        hmail.todo.notes.set('queue.next_hop', 'lmtp://10.0.0.2')
        const { changes } = await route('anything.com')
        assert.equal(changes.relay.exchange, '10.0.0.2')
        assert.equal(changes.relay.port, 24)
        assert.equal(changes.relay.using_lmtp, true)
    })
})

// ─── is_outbound_enabled ──────────────────────────────────────────────────────

describe('smtp_forward is_outbound_enabled', () => {
    let plugin, connection

    beforeEach(() => {
        plugin = makePlugin('queue/smtp_forward', { configDir: TEST_DIR })
        plugin.cfg = JSON.parse(JSON.stringify(plugin.cfg))
        connection = makeConnection({ withTxn: true })
    })

    it('enable_outbound is false by default (global)', () => {
        assert.equal(plugin.is_outbound_enabled(plugin.cfg), false)
    })

    it('per-domain enable_outbound is false by default', () => {
        connection.transaction.rcpt_to = [new Address('<postmaster@test.com>')]
        const cfg = plugin.get_config(connection)
        assert.equal(plugin.is_outbound_enabled(cfg), false)
    })

    it('per-domain enable_outbound can be set to true', () => {
        plugin.cfg['test.com'].enable_outbound = true
        connection.transaction.rcpt_to = [new Address('<postmaster@test.com>')]
        const cfg = plugin.get_config(connection)
        assert.equal(plugin.is_outbound_enabled(cfg), true)
    })

    it('per-domain enable_outbound overrides global false', () => {
        plugin.cfg.main.enable_outbound = false
        plugin.cfg['test.com'].enable_outbound = false
        connection.transaction.rcpt_to = [new Address('<postmaster@test.com>')]
        const cfg = plugin.get_config(connection)
        assert.equal(plugin.is_outbound_enabled(cfg), false)
    })

    it('falls back to global enable_outbound when not in domain cfg', () => {
        plugin.cfg.main.enable_outbound = true
        connection.transaction.rcpt_to = [new Address('<user@example.com>')]
        const cfg = plugin.get_config(connection) // returns cfg.main
        assert.equal(plugin.is_outbound_enabled(cfg), true)
    })
})
