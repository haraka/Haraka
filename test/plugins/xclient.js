import assert from 'node:assert/strict'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

const t = {}

const _set_up = () => {
    t.plugin = makePlugin('xclient', { register: false })
    t.connection = makeConnection()
    t.connection.capabilities = []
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
                t.connection.remote.ip = ip
                await new Promise((resolve) => t.plugin.hook_capabilities(resolve, t.connection))
                const hasXclient = t.connection.capabilities.some((c) => c.startsWith('XCLIENT'))
                assert.equal(hasXclient, expected)
            })
        }
    })

    describe('xclient.hosts', () => {
        const offered = async (ip) => {
            t.connection.remote.ip = ip
            await new Promise((resolve) => t.plugin.hook_capabilities(resolve, t.connection))
            return t.connection.capabilities.some((c) => c.startsWith('XCLIENT'))
        }

        const with_hosts = (tc, hosts) => {
            const orig = t.plugin.config.get
            t.plugin.config.get = () => hosts
            tc.after(() => (t.plugin.config.get = orig))
        }

        it('allows listed hosts only', async (tc) => {
            with_hosts(tc, ['192.0.2.7'])
            t.plugin.load_xclient_hosts()
            assert.equal(await offered('192.0.2.7'), true)
            t.connection.capabilities = []
            assert.equal(await offered('192.0.2.8'), false)
        })

        it('does not match inherited object members', async (tc) => {
            with_hosts(tc, [])
            t.plugin.load_xclient_hosts()
            for (const ip of ['constructor', 'toString', '__proto__']) {
                assert.equal(await offered(ip), false, ip)
            }
        })
    })

    describe('hook_unrecognized_command', () => {
        const callHook = (params) =>
            new Promise((resolve) => {
                t.plugin.hook_unrecognized_command((code) => resolve(code), t.connection, params)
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
                    t.connection = makeConnection({ withTxn: true })
                    t.connection.capabilities = []
                },
                params: ['XCLIENT', 'ADDR=127.0.0.1'],
                check: (code) => assert.equal(code, DENY),
            },
            {
                desc: 'denies XCLIENT from disallowed IP',
                setup: () => {
                    t.connection.remote.ip = '10.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=127.0.0.2'],
                check: (code) => assert.equal(code, DENY),
            },
            {
                desc: 'denies XCLIENT with no valid IP address',
                setup: () => {
                    t.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'NAME=example.com'],
                check: (code) => assert.equal(code, DENY),
            },
            {
                desc: 'accepts XCLIENT with valid IPv4 ADDR from allowed host',
                setup: () => {
                    t.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=1.2.3.4'],
                check: (code) => assert.ok(code === NEXT_HOOK || code === undefined),
            },
            {
                desc: 'accepts XCLIENT with valid IPv6 ADDR from allowed host',
                setup: () => {
                    t.connection.remote.ip = '127.0.0.1'
                },
                params: ['XCLIENT', 'ADDR=IPV6:2001:db8::1'],
                check: (code) => assert.ok(code === NEXT_HOOK || code === undefined),
            },
            {
                desc: 'accepts XCLIENT with ADDR and NAME, skipping rdns lookup',
                setup: () => {
                    t.connection.remote.ip = '127.0.0.1'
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
                t.connection.remote.ip = '127.0.0.1'
                t.plugin.hook_unrecognized_command(() => resolve(), t.connection, ['XCLIENT', args])
            })

        it('applies a hostname NAME and HELO', async () => {
            await applyXclient('ADDR=1.2.3.4 NAME=client.example.com HELO=[1.2.3.4]')
            assert.equal(t.connection.remote.host, 'client.example.com')
            assert.equal(t.connection.hello.host, '[1.2.3.4]')
        })

        for (const value of ['evil\rinjected', 'evil)note-injected(x']) {
            it(`drops NAME=${JSON.stringify(value)}`, async () => {
                await applyXclient(`ADDR=1.2.3.4 NAME=${value}`)
                assert.equal(t.connection.remote.host, undefined)
            })

            it(`drops HELO=${JSON.stringify(value)}`, async () => {
                await applyXclient(`ADDR=1.2.3.4 NAME=example.com HELO=${value}`)
                assert.equal(t.connection.hello.host, undefined)
            })
        }

        it('logs an invalid HELO without its control characters', async () => {
            const warnings = []
            t.connection.logwarn = (plugin, msg) => warnings.push(msg)
            await applyXclient('ADDR=1.2.3.4 NAME=example.com HELO=evil\x1b[2j\u009bx')
            assert.deepEqual(warnings, ['ignoring invalid helo: "evil?[2j?x"'])
        })

        it('logs an unknown argument without its control characters', async () => {
            const warnings = []
            t.connection.logwarn = (plugin, msg) => warnings.push(msg)
            await applyXclient('ADDR=1.2.3.4 NAME=example.com FOO=\x1b[2j')
            assert.deepEqual(warnings, ['unknown argument: "FOO=?[2j"'])
        })

        it('ignores a LOGIN that has them', async () => {
            await applyXclient('ADDR=1.2.3.4 NAME=example.com LOGIN=evil\rinjected')
            assert.equal(t.connection.remote.login, undefined)
        })

        it('keeps the case of HELO and LOGIN, but not of NAME', async () => {
            await applyXclient('addr=1.2.3.4 name=Client.Example.com helo=CaSeHost.test login=Admin@Case.Test')
            assert.equal(t.connection.remote.host, 'client.example.com')
            assert.equal(t.connection.hello.host, 'CaSeHost.test')
            assert.equal(t.connection.remote.login, 'Admin@Case.Test')
        })

        it('lowercases IPv6 addresses', async () => {
            await applyXclient('ADDR=IPV6:2001:DB8::1 NAME=example.com DESTADDR=IPV6:2001:DB8::2')
            assert.equal(t.connection.remote.ip, '2001:db8::1')
            assert.equal(t.connection.local.ip, '2001:db8::2')
        })

        for (const [xtext, login] of [
            ['User+40Example.com', 'User@Example.com'],
            ['a+2Bb+3Dc', 'a+b=c'],
            ['caf+C3+A9', 'café'],
            ['user+tag', 'user+tag'],
            ['caf+E9', undefined],
            ['admin+00', undefined],
            ['a+0D+0AQUIT', undefined],
        ]) {
            it(`decodes LOGIN=${xtext}`, async () => {
                await applyXclient(`ADDR=1.2.3.4 NAME=example.com LOGIN=${xtext}`)
                assert.equal(t.connection.remote.login, login)
            })
        }

        for (const [proto, esmtp] of [
            ['PROTO=ESMTP', true],
            ['PROTO=SMTP', false],
            ['PROTO=smtpish', false],
            ['', false],
        ]) {
            it(`${proto || 'no PROTO'} sets esmtp ${esmtp}`, async () => {
                t.connection.esmtp = !esmtp
                t.connection.encoding = 'binary'
                await applyXclient(`ADDR=1.2.3.4 NAME=example.com ${proto}`.trim())
                assert.equal(t.connection.esmtp, esmtp)
                assert.equal(t.connection.encoding, 'utf8')
            })
        }
    })

    it("forgets the relay's AUTH", async () => {
        const conn = t.connection
        conn.remote.ip = '127.0.0.1'
        conn.authheader = '(authenticated bits=0)\n'
        Object.assign(conn.notes, {
            auth_user: 'relay',
            auth_passwd: 'secret',
            authentication_results: ['iprev=pass', 'auth=pass (plain)'],
        })
        conn.results.add({ name: 'auth' }, { pass: 'auth/flat_file', user: 'relay' })

        await new Promise((resolve) => {
            t.plugin.hook_unrecognized_command(() => resolve(), conn, ['XCLIENT', 'ADDR=1.2.3.4 NAME=example.com'])
        })
        assert.equal(conn.authheader, undefined)
        assert.equal(conn.notes.auth_user, undefined)
        assert.equal(conn.notes.auth_passwd, undefined)
        assert.deepEqual(conn.notes.authentication_results, ['iprev=pass'])
        assert.equal(conn.results.get('auth'), undefined)
    })

    describe('DESTPORT type', () => {
        it('stores local.port as an integer (587/465 auth check)', async () => {
            t.connection.remote.ip = '127.0.0.1'
            await new Promise((resolve) => {
                t.plugin.hook_unrecognized_command(() => resolve(), t.connection, [
                    'XCLIENT',
                    'ADDR=1.2.3.4 DESTPORT=587',
                ])
            })
            assert.strictEqual(t.connection.local.port, 587)
            assert.equal(typeof t.connection.local.port, 'number')
        })

        for (const port of ['abc', '587x', '587+FF', '65536', '-1', '0']) {
            it(`DESTPORT=${port} keeps the listener's port`, async () => {
                t.connection.local.port = 587
                t.connection.remote.ip = '127.0.0.1'
                await new Promise((resolve) => {
                    t.plugin.hook_unrecognized_command(() => resolve(), t.connection, [
                        'XCLIENT',
                        `ADDR=1.2.3.4 DESTPORT=${port}`,
                    ])
                })
                assert.equal(t.connection.local.port, 587)
            })
        }
    })
})
