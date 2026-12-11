'use strict'

const assert = require('node:assert/strict')
const { describe, it, beforeEach } = require('node:test')

const { makeConnection, makePlugin } = require('@haraka/test-fixtures')

const _set_up = () => {
    this.plugin = makePlugin('xclient', { register: false })
    this.connection = makeConnection()
    this.connection.capabilities = []
}

describe('xclient', () => {
    beforeEach(_set_up)

    describe('hook_capabilities', () => {
        const cases = [
            { desc: 'adds XCLIENT for loopback IPv4 (127.0.0.1)', ip: '127.0.0.1', expected: true },
            { desc: 'adds XCLIENT for loopback IPv6 (::1)', ip: '::1', expected: true },
            { desc: 'does not add XCLIENT for non-loopback IP', ip: '10.0.0.1', expected: false },
        ]

        for (const { desc, ip, expected } of cases) {
            it(desc, async () => {
                this.connection.remote.ip = ip
                await new Promise((resolve) => this.plugin.hook_capabilities(resolve, this.connection))
                const hasXclient = this.connection.capabilities.some((c) => c.startsWith('XCLIENT'))
                assert.equal(hasXclient, expected)
            })
        }
    })

    describe('xclient.hosts', () => {
        const offered = async (ip) => {
            this.connection.remote.ip = ip
            await new Promise((resolve) => this.plugin.hook_capabilities(resolve, this.connection))
            return this.connection.capabilities.some((c) => c.startsWith('XCLIENT'))
        }

        const with_hosts = (t, hosts) => {
            const orig = this.plugin.config.get
            this.plugin.config.get = () => hosts
            t.after(() => (this.plugin.config.get = orig))
        }

        it('allows listed hosts only', async (t) => {
            with_hosts(t, ['192.0.2.7'])
            this.plugin.load_xclient_hosts()
            assert.equal(await offered('192.0.2.7'), true)
            this.connection.capabilities = []
            assert.equal(await offered('192.0.2.8'), false)
        })

        it('does not match inherited object members', async (t) => {
            with_hosts(t, [])
            this.plugin.load_xclient_hosts()
            for (const ip of ['constructor', 'toString', '__proto__']) {
                assert.equal(await offered(ip), false, ip)
            }
        })
    })

    describe('hook_unrecognized_command', () => {
        const callHook = (params) =>
            new Promise((resolve) => {
                this.plugin.hook_unrecognized_command((code) => resolve(code), this.connection, params)
            })

        const cases = [
            {
                desc: 'ignores non-XCLIENT commands',
                params: ['EHLO', 'example.com'],
                check: (code) => assert.equal(code, undefined),
            },
            {
                desc: 'denies XCLIENT when transaction is in progress',
                setup: () => {
                    this.connection = makeConnection({ withTxn: true })
                    this.connection.capabilities = []
                },
                params: ['XCLIENT', 'ADDR=127.0.0.1'],
                check: (code) => assert.equal(code, DENY),
            },
            {
                desc: 'denies XCLIENT from disallowed IP',
                setup: () => {
                    this.connection.remote.ip = '10.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=127.0.0.2'],
                check: (code) => assert.equal(code, DENY),
            },
            {
                desc: 'denies XCLIENT with no valid IP address',
                setup: () => {
                    this.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'NAME=example.com'],
                check: (code) => assert.equal(code, DENY),
            },
            {
                desc: 'accepts XCLIENT with valid IPv4 ADDR from allowed host',
                setup: () => {
                    this.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=1.2.3.4'],
                check: (code) => assert.ok(code === NEXT_HOOK || code === undefined),
            },
            {
                desc: 'accepts XCLIENT with valid IPv6 ADDR from allowed host',
                setup: () => {
                    this.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=IPV6:2001:db8::1'],
                check: (code) => assert.ok(code === NEXT_HOOK || code === undefined),
            },
            {
                desc: 'accepts XCLIENT with ADDR and NAME, skipping rdns lookup',
                setup: () => {
                    this.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=1.2.3.4 NAME=example.com'],
                check: (code) => assert.equal(code, NEXT_HOOK),
            },
        ]

        for (const { desc, setup, params, check } of cases) {
            it(desc, async () => {
                if (setup) setup()
                const code = await callHook(params)
                check(code)
            })
        }
    })

    describe('forwarded client attributes', () => {
        // XCLIENT forwards the *client's* attributes, so these are attacker
        // controlled even though only trusted relays may send the command.
        const applyXclient = (args) =>
            new Promise((resolve) => {
                this.connection.remote.ip = '127.0.0.1'
                this.plugin.hook_unrecognized_command(() => resolve(), this.connection, ['XCLIENT', args])
            })

        it('applies a hostname NAME and HELO', async () => {
            await applyXclient('ADDR=1.2.3.4 NAME=client.example.com HELO=[1.2.3.4]')
            assert.equal(this.connection.remote.host, 'client.example.com')
            assert.equal(this.connection.hello.host, '[1.2.3.4]')
        })

        for (const value of ['evil\rinjected', 'evil)note-injected(x']) {
            it(`drops NAME=${JSON.stringify(value)}`, async () => {
                await applyXclient(`ADDR=1.2.3.4 NAME=${value}`)
                assert.equal(this.connection.remote.host, undefined)
            })

            it(`drops HELO=${JSON.stringify(value)}`, async () => {
                await applyXclient(`ADDR=1.2.3.4 NAME=example.com HELO=${value}`)
                assert.equal(this.connection.hello.host, undefined)
            })
        }

        it('logs an invalid HELO without its control characters', async () => {
            const warnings = []
            this.connection.logwarn = (plugin, msg) => warnings.push(msg)
            await applyXclient('ADDR=1.2.3.4 NAME=example.com HELO=evil\x1b[2j\u009bx')
            assert.deepEqual(warnings, ['ignoring invalid helo: "evil?[2j?x"'])
        })

        it('logs an unknown argument without its control characters', async () => {
            const warnings = []
            this.connection.logwarn = (plugin, msg) => warnings.push(msg)
            await applyXclient('ADDR=1.2.3.4 NAME=example.com FOO=\x1b[2j')
            assert.deepEqual(warnings, ['unknown argument: "foo=?[2j"'])
        })

        it('strips them from LOGIN before it becomes remote.login', async () => {
            await applyXclient('ADDR=1.2.3.4 NAME=example.com LOGIN=evil\rinjected')
            assert.equal(this.connection.remote.login, 'evilinjected')
        })
    })

    describe('DESTPORT type', () => {
        it('stores local.port as an integer (587/465 auth check)', async () => {
            this.connection.remote.ip = '127.0.0.1'
            await new Promise((resolve) => {
                this.plugin.hook_unrecognized_command(() => resolve(), this.connection, [
                    'XCLIENT',
                    'ADDR=1.2.3.4 DESTPORT=587',
                ])
            })
            assert.strictEqual(this.connection.local.port, 587)
            assert.equal(typeof this.connection.local.port, 'number')
        })
    })
})
