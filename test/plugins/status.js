import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'

import { Address } from '@haraka/email-address'
import { assertCont, assertDeny, assertOk, callHook, makeConnection, makePlugin } from '@haraka/test-fixtures'
import queuelib from '../../outbound/queue.js'
import { outbound } from '../fixtures/outbound.js'
import { TimerQueue } from '@haraka/utils'

const t = {}

const fakeOutbound = (overrides = {}) => ({
    list_queue: async () => [],
    get_stats: () => '1/2/3',
    delivery_queue: { active: new Set(), tasks: [] },
    temp_fail_queue: { queue: [], discard() {} },
    ...overrides,
})

const sendStatus = async (plugin, connection, cmd) => {
    let reply
    connection.respond = (code, msg, cb) => {
        reply = { code, body: JSON.parse(msg) }
        cb()
    }
    const result = await callHook(plugin, 'hook_unrecognized_command', connection, ['STATUS', cmd])
    return { ...result, reply }
}

const _set_up = () => {
    t.plugin = makePlugin('status', { register: false })
    t.plugin.outbound = outbound

    t.connection = makeConnection()
    t.connection.remote.is_local = true
    t.connection.remote.every_hop_local = true
}

describe('status', () => {
    describe('register', () => {
        beforeEach(_set_up)

        it('binds the outbound queue', () => {
            const plugin = makePlugin('status')
            assert.equal(plugin.outbound, outbound)
            assert.equal(plugin.queue_dir, queuelib.queue_dir)
        })
    })

    describe('access', () => {
        beforeEach(_set_up)

        it('remote', (tc, done) => {
            t.connection.remote.is_local = false
            t.connection.remote.every_hop_local = false
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(DENY, code)
                    done()
                },
                t.connection,
                ['STATUS', 'POOL LIST'],
            )
        })

        it('local client relayed by a remote XCLIENT/PROXY peer', (tc, done) => {
            t.connection.remote.every_hop_local = false
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(DENY, code)
                    done()
                },
                t.connection,
                ['STATUS', 'POOL LIST'],
            )
        })

        for (const [every_hop_local, expected] of [
            [true, ['STATUS']],
            [false, []],
        ]) {
            it(`advertises ${JSON.stringify(expected)} when every_hop_local=${every_hop_local}`, async () => {
                t.connection.remote.every_hop_local = every_hop_local
                t.connection.capabilities = []
                await callHook(t.plugin, 'hook_capabilities', t.connection)
                assert.deepEqual(t.connection.capabilities, expected)
            })
        }

        it('ignores other unrecognized commands', async () => {
            assertCont(await callHook(t.plugin, 'hook_unrecognized_command', t.connection, ['XYZZY']))
        })
    })

    describe('commands', () => {
        const qfile = '1507509981169_1507509981169_0_61403_e0Y0Ym_1_qfile'
        const active_qfile = '1507509981169_1507509981169_0_61403_e0Y0Ym_2_qfile'
        const hmail = (name) => new outbound.HMailItem(name, path.resolve('test/fixtures/todo_qfile.txt'))

        beforeEach(() => {
            _set_up()
            t.plugin.outbound = fakeOutbound({
                list_queue: async () => [
                    {
                        file: 'f1',
                        uuid: 'u1',
                        queue_time: 1,
                        domain: 'example.com',
                        mail_from: new Address('<a@example.net>'),
                        rcpt_to: [new Address('<b@example.com>'), new Address('<c@example.com>')],
                    },
                ],
                delivery_queue: { active: new Set([hmail(active_qfile)]), tasks: [hmail(qfile)] },
                temp_fail_queue: { queue: [{ id: 'f2', fire_time: 5, cb() {} }] },
            })
            globalThis.server.notes.pool = {
                'mx.example.com:25': { inUseObjectsCount: () => 1, getPoolSize: () => 3 },
            }
        })

        afterEach(() => {
            delete globalThis.server.notes.pool
        })

        for (const { cmd, body } of [
            { cmd: 'POOL LIST', body: { 'mx.example.com:25': { inUse: 1, size: 3 } } },
            { cmd: 'QUEUE STATS', body: '1/2/3' },
            {
                cmd: 'QUEUE LIST',
                body: [
                    {
                        file: 'f1',
                        uuid: 'u1',
                        queue_time: 1,
                        domain: 'example.com',
                        from: '<a@example.net>',
                        to: ['<b@example.com>', '<c@example.com>'],
                    },
                ],
            },
            {
                cmd: 'QUEUE INSPECT',
                body: {
                    delivery_queue: [{ id: active_qfile }, { id: qfile }],
                    temp_fail_queue: [{ id: 'f2', fire_time: 5 }],
                },
            },
            { cmd: 'QUEUE PUSH absent', body: 'OK' },
        ]) {
            it(`${cmd} replies 211 with the result`, async () => {
                const { rc, reply } = await sendStatus(t.plugin, t.connection, cmd)
                assertOk(rc)
                assert.deepEqual(reply, { code: 211, body })
            })
        }

        it('replies null to an empty result', async () => {
            t.plugin.outbound.get_stats = () => undefined
            const { reply } = await sendStatus(t.plugin, t.connection, 'QUEUE STATS')
            assert.deepEqual(reply, { code: 211, body: null })
        })

        for (const [cmd, msg] of [
            ['FOO', 'unknown STATUS command'],
            ['POOL FOO', 'unknown POOL command'],
            ['QUEUE FOO', 'unknown QUEUE command'],
        ]) {
            it(`denies ${cmd} with "${msg}"`, async () => {
                const result = await sendStatus(t.plugin, t.connection, cmd)
                assertDeny(result, msg, DENY)
                assert.equal(result.reply, undefined)
            })
        }

        it('denies when the queue cannot be listed', async () => {
            t.plugin.outbound.list_queue = async () => {
                throw new Error('EACCES')
            }
            assertDeny(await sendStatus(t.plugin, t.connection, 'QUEUE LIST'), 'EACCES', DENY)
        })

        it('QUEUE PUSH delivers the matching deferred message now', async () => {
            let delivered = false
            t.plugin.outbound.temp_fail_queue.queue.push({ id: 'f3', fire_time: 9, cb: () => (delivered = true) })

            assertOk(await sendStatus(t.plugin, t.connection, 'QUEUE PUSH f3'))

            assert.ok(delivered)
            assert.deepEqual(
                t.plugin.outbound.temp_fail_queue.queue.map((item) => item.id),
                ['f2'],
            )
        })
    })

    describe('cluster', () => {
        const originalSend = process.send
        let cluster

        const makeWorker = (id, result) => ({
            id,
            send(msg) {
                setImmediate(() => {
                    cluster.emit('message', { id: 99 }, { ...msg, event: 'status.response', result: '9/9/9' })
                    cluster.emit('message', this, { ...msg, event: 'status.request' })
                    if (result !== undefined)
                        cluster.emit('message', this, { ...msg, event: 'status.response', result })
                })
            },
        })

        beforeEach(() => {
            _set_up()
            t.plugin.outbound = fakeOutbound()
            cluster = new EventEmitter()
            globalThis.server.cluster = cluster
        })

        afterEach(() => {
            delete globalThis.server.cluster
            if (originalSend) process.send = originalSend
            else delete process.send
        })

        it('a worker relays STATUS through the master', async () => {
            const listeners = process.listenerCount('message')
            process.send = (msg) => {
                setImmediate(() => {
                    process.emit('message', { ...msg })
                    process.emit('message', { ...msg, event: 'status.result', result: '3/3/4' })
                })
            }

            const { reply } = await sendStatus(t.plugin, t.connection, 'QUEUE STATS')

            assert.deepEqual(reply, { code: 211, body: '3/3/4' })
            assert.equal(process.listenerCount('message'), listeners)
        })

        it('a worker answers QUEUE LIST from its own queue', async () => {
            process.send = () => assert.fail('forwarded to master')
            const { reply } = await sendStatus(t.plugin, t.connection, 'QUEUE LIST')
            assert.deepEqual(reply, { code: 211, body: [] })
        })

        it('a worker answers status requests from the master', async () => {
            await callHook(t.plugin, 'hook_init_child')
            const handler = process.listeners('message').at(-1)
            try {
                const sent = new Promise((resolve) => (process.send = resolve))
                process.emit('message', { event: 'status.result' })
                process.emit('message', { event: 'status.request', params: 'QUEUE STATS' })
                assert.deepEqual(await sent, { event: 'status.response', params: 'QUEUE STATS', result: '1/2/3' })
            } finally {
                process.removeListener('message', handler)
            }
        })

        it('the master merges worker replies and skips silent workers', async (tc) => {
            tc.mock.timers.enable({ apis: ['setTimeout'] })
            cluster.workers = { 1: makeWorker(1, '1/2/3'), 2: makeWorker(2, '0/1/0'), 3: makeWorker(3) }
            assertCont(await callHook(t.plugin, 'hook_init_master'))

            const replied = new Promise((resolve) => {
                const sender = { send: resolve }
                cluster.emit('message', sender, { event: 'status.response' })
                cluster.emit('message', sender, { event: 'status.request', params: 'QUEUE STATS' })
            })
            await new Promise(setImmediate)
            tc.mock.timers.tick(1000)

            assert.deepEqual(await replied, { event: 'status.result', params: 'QUEUE STATS', result: '1/3/3' })
            assert.equal(cluster.listenerCount('message'), 1)
        })

        it('the master listens only in cluster mode', async () => {
            delete globalThis.server.cluster
            assertCont(await callHook(t.plugin, 'hook_init_master'))
            assert.equal(cluster.listenerCount('message'), 0)
        })
    })

    describe('pools', () => {
        beforeEach(_set_up)

        it('list_pools', (tc, done) => {
            t.connection.respond = (code, message) => {
                const data = JSON.parse(message)
                assert.equal('object', typeof data) // there should be one pools array for noncluster and more for cluster
                done()
            }
            t.plugin.hook_unrecognized_command(() => {}, t.connection, ['STATUS', 'POOL LIST'])
        })
    })

    describe('queues', () => {
        beforeEach(_set_up)

        it('inspect_queue', (tc, done) => {
            // should list delivery_queue and temp_fail_queue per cluster children
            outbound.temp_fail_queue = new TimerQueue(10)
            outbound.temp_fail_queue.add('file1', 100, () => {})
            outbound.temp_fail_queue.add('file2', 100, () => {})

            t.connection.respond = (code, message) => {
                const data = JSON.parse(message)
                assert.equal(0, data.delivery_queue.length)
                assert.equal(2, data.temp_fail_queue.length)
                done()
            }
            t.plugin.hook_unrecognized_command(() => {}, t.connection, ['STATUS', 'QUEUE INSPECT'])
        })

        it('stat_queue', (tc, done) => {
            // should list files only
            t.connection.respond = (code, message) => {
                const data = JSON.parse(message)
                assert.ok(/^\d+\/\d+\/\d+$/.test(data))
                done()
            }
            t.plugin.hook_unrecognized_command(() => {}, t.connection, ['STATUS', 'QUEUE STATS'])
        })

        it('list_queue', (tc, done) => {
            // should list files only
            t.connection.respond = (code, message) => {
                const data = JSON.parse(message)
                assert.equal(0, data.length)
                done()
            }
            t.plugin.hook_unrecognized_command(() => {}, t.connection, ['STATUS', 'QUEUE LIST'])
        })

        it('discard_from_queue', (tc, done) => {
            const self = t
            t.plugin.queue_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-status-'))
            tc.after(() => fs.rmSync(t.plugin.queue_dir, { recursive: true, force: true }))

            outbound.temp_fail_queue = new TimerQueue(10)
            outbound.temp_fail_queue.add('file1', 10, () => {
                assert.ok(false, 'This callback should not be called')
                done()
            })

            outbound.temp_fail_queue.add('file2', 2000, () => {})

            t.plugin.hook_unrecognized_command(
                () => {
                    self.connection.respond = (code, message) => {
                        const data = JSON.parse(message)
                        assert.equal(1, data.temp_fail_queue.length)
                        done()
                    }
                    self.plugin.hook_unrecognized_command(() => {}, self.connection, ['STATUS', 'QUEUE INSPECT'])
                },
                t.connection,
                ['STATUS', 'QUEUE DISCARD file1'],
            )
        })

        describe('discard containment', () => {
            beforeEach(() => {
                t.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-status-'))
                t.plugin.queue_dir = path.join(t.tmp, 'queue')
                fs.mkdirSync(t.plugin.queue_dir)
                t.canary = path.join(t.tmp, 'canary.txt')
                fs.writeFileSync(t.canary, 'x')
            })

            afterEach(() => {
                fs.rmSync(t.tmp, { recursive: true, force: true })
            })

            for (const file of ['../canary.txt', '..', '.', 'sub/../../canary.txt', '/etc/passwd', undefined]) {
                it(`rejects ${file}`, (tc, done) => {
                    t.plugin.queue_discard(file, (err) => {
                        assert.equal(err?.message, 'invalid queue file')
                        assert.ok(fs.existsSync(t.canary))
                        done()
                    })
                })
            }

            it('denies traversal via STATUS command', (tc, done) => {
                t.plugin.hook_unrecognized_command(
                    (code, msg) => {
                        assert.equal(code, DENY)
                        assert.equal(msg, 'invalid queue file')
                        assert.ok(fs.existsSync(t.canary))
                        done()
                    },
                    t.connection,
                    ['STATUS', 'QUEUE DISCARD ../canary.txt'],
                )
            })

            it('rejects before forwarding to cluster master', (tc, done) => {
                t.plugin.call_master = () => assert.fail('forwarded to master')
                t.plugin.command_action = () => assert.fail('dispatched locally')
                t.plugin.run('QUEUE DISCARD ../canary.txt', (err) => {
                    assert.equal(err?.message, 'invalid queue file')
                    done()
                })
            })

            it('unlinks a file in queue_dir', (tc, done) => {
                const qfile = path.join(t.plugin.queue_dir, '1234_0_1_5678_abcd_1_host')
                fs.writeFileSync(qfile, 'x')
                t.plugin.queue_discard(path.basename(qfile), (err, res) => {
                    assert.ifError(err)
                    assert.equal(res, 'OK')
                    assert.ok(!fs.existsSync(qfile))
                    done()
                })
            })
        })

        it('push_email_at_queue', (tc, done) => {
            const timeout = setTimeout(() => {
                assert.ok(false, 'Timeout')
                done()
            }, 1000)

            outbound.temp_fail_queue.add('file', 1500, () => {
                clearTimeout(timeout)

                assert.ok(true)
                done()
            })

            t.plugin.hook_unrecognized_command(() => {}, t.connection, ['STATUS', 'QUEUE PUSH file'])
        })
    })

    describe('merge_worker_responses', () => {
        beforeEach(_set_up)

        it('POOL LIST merges objects from all workers', () => {
            const result = JSON.parse(
                JSON.stringify(
                    t.plugin.merge_worker_responses('POOL LIST', [
                        { 'host1:25': { inUse: 1, size: 3 } },
                        { 'host2:25': { inUse: 0, size: 2 } },
                        {},
                    ]),
                ),
            )
            assert.deepEqual(result, {
                'host1:25': { inUse: 1, size: 3 },
                'host2:25': { inUse: 0, size: 2 },
            })
        })

        it('POOL LIST with all empty workers returns empty object', () => {
            const result = JSON.parse(JSON.stringify(t.plugin.merge_worker_responses('POOL LIST', [{}, {}, {}])))
            assert.deepEqual(result, {})
        })

        it('QUEUE INSPECT merges queues from all workers', () => {
            const result = JSON.parse(
                JSON.stringify(
                    t.plugin.merge_worker_responses('QUEUE INSPECT', [
                        { delivery_queue: [{ id: 'a' }], temp_fail_queue: [{ id: 'x', fire_time: 1 }] },
                        { delivery_queue: [{ id: 'b' }], temp_fail_queue: [] },
                        { delivery_queue: [], temp_fail_queue: [{ id: 'y', fire_time: 2 }] },
                    ]),
                ),
            )
            assert.deepEqual(result, {
                delivery_queue: [{ id: 'a' }, { id: 'b' }],
                temp_fail_queue: [
                    { id: 'x', fire_time: 1 },
                    { id: 'y', fire_time: 2 },
                ],
            })
        })

        it('QUEUE INSPECT with all empty queues returns empty lists', () => {
            const result = JSON.parse(
                JSON.stringify(
                    t.plugin.merge_worker_responses('QUEUE INSPECT', [
                        { delivery_queue: [], temp_fail_queue: [] },
                        { delivery_queue: [], temp_fail_queue: [] },
                    ]),
                ),
            )
            assert.deepEqual(result, { delivery_queue: [], temp_fail_queue: [] })
        })

        it('QUEUE STATS sums across workers', () => {
            const result = t.plugin.merge_worker_responses('QUEUE STATS', ['1/2/3', '0/1/0', '2/0/1'])
            assert.equal(result, '3/3/4')
        })

        it('QUEUE STATS with all zeros', () => {
            const result = t.plugin.merge_worker_responses('QUEUE STATS', ['0/0/0', '0/0/0', '0/0/0'])
            assert.equal(result, '0/0/0')
        })

        it('unknown command returns results array unchanged', () => {
            const result = t.plugin.merge_worker_responses('POOL UNKNOWN', [{ foo: 1 }, { foo: 2 }])
            assert.equal(result.length, 2)
        })
    })

    describe('concurrent cluster requests', () => {
        const ipc = (msg) => JSON.parse(JSON.stringify(msg))
        const saved = {}
        let sent

        beforeEach(() => {
            _set_up()
            Object.assign(saved, { cluster: globalThis.server.cluster, send: process.send })
            globalThis.server.cluster = new EventEmitter()
            sent = []
            process.send = (msg) => sent.push(ipc(msg))
        })

        afterEach(() => {
            globalThis.server.cluster = saved.cluster
            process.send = saved.send
        })

        it('call_master matches each reply to its request', () => {
            const got = {}
            t.plugin.call_master('POOL LIST', (err, result) => (got.pool = result))
            t.plugin.call_master('QUEUE STATS', (err, result) => (got.stats = result))
            for (const msg of sent.toReversed()) {
                process.emit('message', { ...msg, event: 'status.result', result: msg.params })
            }
            assert.deepEqual(got, { pool: 'POOL LIST', stats: 'QUEUE STATS' })
        })

        it('call_master times out', (tc) => {
            tc.mock.timers.enable({ apis: ['setTimeout'] })
            const listeners = process.listenerCount('message')
            let error
            t.plugin.call_master('POOL LIST', (err) => (error = err))
            tc.mock.timers.tick(2000)
            assert.equal(error?.message, 'STATUS request timed out')
            assert.equal(process.listenerCount('message'), listeners)
        })

        it('call_worker matches each reply to its request', async () => {
            const worker = { id: 1, send: (msg) => sent.push(ipc(msg)) }
            const replies = [
                t.plugin.call_worker(worker, { event: 'status.request', id: 'a', params: 'POOL LIST' }),
                t.plugin.call_worker(worker, { event: 'status.request', id: 'b', params: 'QUEUE STATS' }),
            ]
            for (const msg of sent.toReversed()) {
                globalThis.server.cluster.emit('message', worker, {
                    ...msg,
                    event: 'status.response',
                    result: msg.params,
                })
            }
            assert.deepEqual(await Promise.all(replies), ['POOL LIST', 'QUEUE STATS'])
        })
    })

    describe('cluster IPC', () => {
        const ipc = (msg) => JSON.parse(JSON.stringify(msg))
        const saved = {}

        beforeEach(() => {
            _set_up()
            Object.assign(saved, {
                cluster: globalThis.server.cluster,
                send: process.send,
                listeners: process.listeners('message'),
            })
            const worker = { id: 1, send: (msg) => process.emit('message', ipc(msg)) }
            globalThis.server.cluster = Object.assign(new EventEmitter(), { workers: { 1: worker } })
            process.send = (msg) => globalThis.server.cluster.emit('message', worker, ipc(msg))
            t.plugin.hook_init_master(() => {})
            t.plugin.hook_init_child(() => {})
        })

        afterEach(() => {
            globalThis.server.cluster = saved.cluster
            process.send = saved.send
            for (const l of process.listeners('message')) {
                if (!saved.listeners.includes(l)) process.removeListener('message', l)
            }
        })

        it('returns a worker error to the requester', (tc, done) => {
            t.plugin.call_master('QUEUE DISCARD ../canary.txt', (err, result) => {
                assert.equal(err?.message, 'invalid queue file')
                assert.equal(result, undefined)
                done()
            })
        })

        it('returns a worker error that is not an Error', (tc, done) => {
            t.plugin.command_action = (cmd, cb) => cb('unknown POOL command')
            t.plugin.call_master('POOL FOO', (err) => {
                assert.equal(err?.message, 'unknown POOL command')
                done()
            })
        })

        for (const [desc, outcomes, want] of [
            ['keeps the results of the workers that answer', ['fail', 'r2'], [null, ['r2']]],
            ['fails when every worker fails', ['fail', 'fail'], ['worker 1 failed', undefined]],
        ]) {
            it(desc, (tc, done) => {
                globalThis.server.cluster.workers = Object.fromEntries(outcomes.map((o, i) => [i + 1, { id: i + 1 }]))
                t.plugin.call_worker = (w) =>
                    outcomes[w.id - 1] === 'fail'
                        ? Promise.reject(new Error(`worker ${w.id} failed`))
                        : Promise.resolve(outcomes[w.id - 1])
                t.plugin.call_workers('QUEUE PUSH f1', (err, results) => {
                    assert.deepEqual([err?.message ?? null, results], want)
                    done()
                })
            })
        }
    })
})
