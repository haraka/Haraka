import { createRequire } from 'node:module'
import * as constants from '@haraka/constants'
import { Address } from '@haraka/email-address'
import assert from 'node:assert'
import { describe, it, beforeEach, before } from 'node:test'

import * as fixtures from '@haraka/test-fixtures'
import Notes from '@haraka/notes'
import outbound from '../../../outbound/index.js'

const require = createRequire(import.meta.url)

const { makeConnection } = fixtures

// The fixture's haraka_require resolves inside @haraka/test-fixtures, which has no domains.mjs
const makePlugin = () => {
    const plugin = fixtures.makePlugin('queue/lmtp', { register: false })
    plugin.haraka_require = (name) => require(`../../../${name}`)
    plugin.register()
    return plugin
}

before(() => {
    constants.import(global)
})

describe('queue/lmtp', () => {
    describe('hook_route', () => {
        let plugin

        const route = (domain, notes = {}, users = ['a']) =>
            new Promise((resolve) => {
                const rcpt_to = users.map((user) => new Address(`<${user}@${domain}>`))
                plugin.hook_route(
                    (rc, changes) => resolve({ rc, changes }),
                    { todo: { notes: new Notes(notes), rcpt_to } },
                    Object.freeze({ domain, transport: 'smtp', relay: null }),
                )
            })

        beforeEach(() => {
            plugin = makePlugin()
        })

        it('leaves a remote domain to get_mx and DNS', async () => {
            plugin.cfg = { main: {} }
            assert.deepEqual(await route('example.com'), { rc: undefined, changes: undefined })
        })

        it('relays a local domain to the default host and port', async () => {
            plugin.cfg = { main: {} }
            assert.deepEqual(await route('haraka.local'), {
                rc: OK,
                changes: { relay: { host: '127.0.0.1', port: 24 }, transport: 'lmtp' },
            })
        })

        it('uses the [main] section', async () => {
            plugin.cfg = { main: { host: 'lmtp.default.com', port: 2400 } }
            const { changes } = await route('haraka.local')
            assert.deepEqual(changes.relay, { host: 'lmtp.default.com', port: 2400 })
        })

        it('uses a domain section, even for a remote domain', async () => {
            plugin.cfg = {
                main: { host: '127.0.0.1' },
                'example.com': { host: 'lmtp.example.com', port: 2400 },
            }
            assert.deepEqual(await route('example.com'), {
                rc: OK,
                changes: { relay: { host: 'lmtp.example.com', port: 2400 }, transport: 'lmtp' },
            })
        })

        it('relays mail it queued, whatever the domain', async () => {
            plugin.cfg = { main: {} }
            const { changes } = await route('example.com', { using_lmtp: true })
            assert.deepEqual(changes.relay, { host: '127.0.0.1', port: 24 })
        })

        describe('remote_rcpts', () => {
            const notes = { using_lmtp: true, remote_rcpts: ['a@example.com', 'b@example.com', 'a@haraka.local'] }

            it('leaves mail for only remote recipients to get_mx and DNS', async () => {
                plugin.cfg = { main: {} }
                assert.equal((await route('example.com', notes, ['a', 'b'])).rc, undefined)
            })

            it('relays mail that has another recipient at the domain', async () => {
                plugin.cfg = { main: {} }
                assert.equal((await route('example.com', notes, ['a', 'c'])).changes.transport, 'lmtp')
            })

            it('relays a local domain, or one with a section', async () => {
                plugin.cfg = { main: {}, 'example.com': { host: '10.0.0.9' } }
                assert.equal((await route('haraka.local', notes)).changes.transport, 'lmtp')
                assert.equal((await route('example.com', notes)).changes.relay.host, '10.0.0.9')
            })
        })

        it('leaves mail another queue plugin wants to that plugin', async () => {
            plugin.cfg = { main: {} }
            assert.equal((await route('haraka.local', { queue: { wants: 'smtp_forward' } })).rc, undefined)
        })

        it('leaves mail with a queue.next_hop to get_mx', async () => {
            plugin.cfg = { main: {} }
            const notes = { using_lmtp: true, queue: { wants: 'lmtp', next_hop: 'lmtp://10.0.0.5:24' } }
            assert.equal((await route('haraka.local', notes)).rc, undefined)
        })

        it('relays to a socket path', async () => {
            plugin.cfg = { main: { host: '127.0.0.1', path: '/var/run/lmtp.sock' } }
            const { changes } = await route('haraka.local')
            assert.deepEqual(changes.relay, { path: '/var/run/lmtp.sock' })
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

        it('marks the mail it queues for LMTP', async (t) => {
            t.mock.method(outbound, 'send_trans_email', (txn, next) => next(OK))
            const rc = await new Promise((resolve) => plugin.hook_queue(resolve, conn))
            assert.equal(rc, OK)
            assert.equal(conn.transaction.notes.using_lmtp, true)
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

        const route = (domain) =>
            new Promise((resolve) => {
                plugin.hook_route(
                    (rc, changes) => resolve(changes),
                    { todo: { notes: new Notes() } },
                    Object.freeze({ domain, transport: 'smtp', relay: null }),
                )
            })

        for (const name of ['__proto__', 'constructor', 'valueOf', 'toString', 'hasOwnProperty']) {
            it(`domain '${name}' isn't a section`, async () => {
                assert.equal(await route(name), undefined)
            })
        }

        it('still resolves a configured domain section', async () => {
            plugin.cfg['test.com'] = { host: '1.2.3.4', port: 24 }
            assert.deepEqual((await route('test.com')).relay, { host: '1.2.3.4', port: 24 })
        })
    })
})
