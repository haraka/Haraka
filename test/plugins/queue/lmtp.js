'use strict'

const assert = require('node:assert')
const { describe, it, beforeEach, before } = require('node:test')

const fixtures = require('@haraka/test-fixtures')

const { makeConnection } = fixtures

// The fixture's haraka_require resolves inside @haraka/test-fixtures, which has no domains.mjs
const makePlugin = () => {
    const plugin = fixtures.makePlugin('queue/lmtp', { register: false })
    plugin.haraka_require = (name) => require(`../../../${name}`)
    plugin.register()
    return plugin
}

before(() => {
    require('@haraka/constants').import(global)
})

describe('queue/lmtp', () => {
    describe('hook_route', () => {
        let plugin

        const route_for = (domain) => ({ domain, transport: 'smtp', relay: null })
        const run = (route) =>
            new Promise((resolve) => {
                plugin.hook_route((rc) => resolve(rc), {}, route)
            })

        beforeEach(() => {
            plugin = makePlugin()
        })

        it('leaves a remote domain to get_mx and DNS', async () => {
            plugin.cfg = { main: {} }
            const route = route_for('example.com')
            assert.equal(await run(route), undefined)
            assert.equal(route.relay, null)
            assert.equal(route.transport, 'smtp')
        })

        it('relays a local domain to the default host and port', async () => {
            plugin.cfg = { main: {} }
            const route = route_for('haraka.local')
            assert.equal(await run(route), undefined)
            assert.deepEqual(route.relay, { host: '127.0.0.1', port: 24 })
            assert.equal(route.transport, 'lmtp')
        })

        it('uses the [main] section', async () => {
            plugin.cfg = { main: { host: 'lmtp.default.com', port: 2400 } }
            const route = route_for('haraka.local')
            await run(route)
            assert.deepEqual(route.relay, { host: 'lmtp.default.com', port: 2400 })
        })

        it('uses a domain section, even for a remote domain', async () => {
            plugin.cfg = {
                main: { host: '127.0.0.1' },
                'example.com': { host: 'lmtp.example.com', port: 2400 },
            }
            const route = route_for('example.com')
            await run(route)
            assert.deepEqual(route.relay, { host: 'lmtp.example.com', port: 2400 })
            assert.equal(route.transport, 'lmtp')
        })

        it('relays to a socket path', async () => {
            plugin.cfg = { main: { host: '127.0.0.1', path: '/var/run/lmtp.sock' } }
            const route = route_for('haraka.local')
            await run(route)
            assert.deepEqual(route.relay, { path: '/var/run/lmtp.sock' })
        })
    })

    describe('hook_queue', () => {
        let plugin, conn

        beforeEach(() => {
            plugin = makePlugin()
            conn = makeConnection({ withTxn: true })
        })

        it('calls next() when there is no transaction', (t, done) => {
            const connNoTxn = makeConnection()
            plugin.hook_queue((rc) => {
                assert.equal(rc, undefined)
                done()
            }, connNoTxn)
        })

        it('calls next() when queue.wants is set to another plugin', (t, done) => {
            conn.transaction.notes.set('queue.wants', 'smtp_forward')
            plugin.hook_queue((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })
    })

    describe('inherited prototype members are not sections', () => {
        let plugin

        beforeEach(() => {
            plugin = makePlugin()
            plugin.cfg = { main: { host: '10.0.0.1', port: 2400 } }
        })

        const run = (route) =>
            new Promise((resolve) => {
                plugin.hook_route(resolve, {}, route)
            })

        for (const name of ['__proto__', 'constructor', 'valueOf', 'toString', 'hasOwnProperty']) {
            it(`domain '${name}' isn't a section`, async () => {
                const route = { domain: name, transport: 'smtp', relay: null }
                await run(route)
                assert.equal(route.relay, null)
            })
        }

        it('still resolves a configured domain section', async () => {
            plugin.cfg['test.com'] = { host: '1.2.3.4', port: 24 }
            const route = { domain: 'test.com', transport: 'smtp', relay: null }
            await run(route)
            assert.deepEqual(route.relay, { host: '1.2.3.4', port: 24 })
        })
    })
})
