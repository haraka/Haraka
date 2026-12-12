import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'

import * as fixtures from '@haraka/test-fixtures'
const { makeConnection, makePlugin } = fixtures
import outbound from '../../outbound/index.js'
import { TimerQueue } from '@haraka/utils'

const t = {}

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

        it('loads the status plugin', () => {
            assert.equal('status', t.plugin.name)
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

        it('does not advertise STATUS to a relayed local client', (tc, done) => {
            t.connection.remote.every_hop_local = false
            t.connection.capabilities = []
            t.plugin.hook_capabilities(() => {
                assert.deepEqual(t.connection.capabilities, [])
                done()
            }, t.connection)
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
            Object.assign(saved, { cluster: server.cluster, send: process.send })
            server.cluster = new EventEmitter()
            sent = []
            process.send = (msg) => sent.push(ipc(msg))
        })

        afterEach(() => {
            server.cluster = saved.cluster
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
                server.cluster.emit('message', worker, { ...msg, event: 'status.response', result: msg.params })
            }
            assert.deepEqual(await Promise.all(replies), ['POOL LIST', 'QUEUE STATS'])
        })
    })
})
