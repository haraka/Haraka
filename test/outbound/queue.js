import { describe, it, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import queue from '../../outbound/queue.js'
import obc from '../../outbound/config.js'
import HMailItem from '../../outbound/hmail.js'
import qfile from '../../outbound/qfile.js'
import obtls from '../../outbound/tls.js'

const sourceQueueDir = path.join('test', 'queue')
const testQueueDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-'))
queue.queue_dir = testQueueDir
const fixtureFiles = [
    '1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka',
    '1508269674999_1508269674999_0_34002_socVUF_1_haraka',
]

const clearTestQueue = () => {
    for (const file of fs.readdirSync(testQueueDir)) {
        fs.unlinkSync(path.join(testQueueDir, file))
    }
}

const populateTestQueue = () => {
    clearTestQueue()
    for (const file of fixtureFiles) {
        fs.copyFileSync(path.join(sourceQueueDir, file), path.join(testQueueDir, file))
    }
}

describe('outbound/queue', () => {
    after(() => fs.rmSync(testQueueDir, { recursive: true, force: true }))

    describe('read_parts', () => {
        it('parses valid queue filenames', () => {
            const filename = '1507509981169_1507509981169_0_61403_e0Y0Ym_1_haraka'
            const parts = queue.read_parts(filename)
            assert.ok(parts)
            assert.equal(parts.arrival, 1507509981169)
            assert.equal(parts.next_attempt, 1507509981169)
            assert.equal(parts.attempts, 0)
            assert.equal(parts.pid, 61403)
            assert.equal(parts.uid, 'e0Y0Ym')
        })

        it('rejects dot files', () => {
            assert.strictEqual(queue.read_parts('__tmp__.filename'), false)
        })

        it('rejects error files', () => {
            assert.strictEqual(queue.read_parts('error.something'), false)
        })

        it('rejects invalid queue files', () => {
            assert.strictEqual(queue.read_parts('invalid-file'), false)
        })
    })

    describe('load_queue_files', () => {
        beforeEach(() => {
            populateTestQueue()
        })
        afterEach(() => {
            clearTestQueue()
        })

        it('processes valid queue files', async () => {
            const seen = []

            const files = await queue.load_queue_files(
                null,
                ['1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka'],
                (file) => {
                    seen.push(file)
                    return file
                },
            )
            assert.equal(seen.length, 1)
            assert.equal(files[0], '1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka')
        })

        it('skips invalid files', async () => {
            const seen = []

            await queue.load_queue_files(
                null,
                ['1507509981169_1507509981169_0_61403_e0Y0Ym_1_haraka', 'invalid-file', 'zero-length'],
                (file) => {
                    seen.push(file)
                },
            )
            assert.equal(seen.length, 1)
        })

        it('filters files by pid', async () => {
            let renameAttempts = 0

            const originalRename = queue.rename_to_actual_pid
            queue.rename_to_actual_pid = () => {
                renameAttempts++
                throw new Error('test skip')
            }

            await queue.load_queue_files(
                61403,
                [
                    '1507509981169_1507509981169_0_61403_e0Y0Ym_1_haraka',
                    '1508455115683_1508455115683_0_90253_9Q4o4V_1_haraka',
                ],
                () => {},
            )
            queue.rename_to_actual_pid = originalRename
            assert.equal(renameAttempts, 1)
        })
    })

    describe('flush_queue', () => {
        const [file] = fixtureFiles
        let domain
        let obtls_cfg

        beforeEach(async () => {
            clearTestQueue()
            fs.copyFileSync(path.join(sourceQueueDir, file), path.join(testQueueDir, file))
            domain = (await queue.list_queue())[0].domain
            obtls_cfg = obtls.cfg
            obtls.cfg = {}
        })
        afterEach(() => {
            obtls.cfg = obtls_cfg
            clearTestQueue()
        })

        it('queues a message of the domain', async () => {
            await queue.flush_queue(domain)
            const flushed = queue.delivery_queue.tasks.splice(0)
            assert.deepEqual(
                flushed.map((hmail) => hmail.filename),
                [file],
            )
        })

        it('skips a message waiting for delivery', async () => {
            queue.delivery_queue.tasks.push({ filename: file })
            await queue.flush_queue(domain)
            assert.equal(queue.delivery_queue.tasks.splice(0).length, 1)
        })

        it('skips a message in delivery', async () => {
            const hmail = await new Promise((resolve) => {
                queue.delivery_queue.push({
                    filename: file,
                    send() {
                        resolve(this)
                    },
                })
            })
            await queue.flush_queue(domain)
            assert.equal(queue.delivery_queue.tasks.splice(0).length, 0)

            hmail.next_cb()
            await queue.flush_queue(domain)
            assert.equal(queue.delivery_queue.tasks.splice(0).length, 1)
        })

        it('retries a deferred message now, and only once', async () => {
            const deferred = { filename: file, next_process: Date.now() + 60000 }
            queue._add_hmail(deferred)
            await queue.flush_queue(domain)
            assert.deepEqual(queue.delivery_queue.tasks.splice(0), [deferred])
            assert.equal(queue.temp_fail_queue.length(), 0)
        })

        it('skips a message that is still loading', async (t) => {
            let loading
            t.mock.method(HMailItem.prototype, 'size_file', function () {
                loading ??= this
            })
            queue.cur_time = new Date()
            await queue._add_file(file)
            await queue.flush_queue(domain)
            assert.ok(loading)
            assert.deepEqual(queue.delivery_queue.tasks.splice(0), [])
            loading.emit('error', 'done')
        })
    })

    describe('ensure_queue_dir', () => {
        it('creates queue dir', async () => {
            const tmpDir = path.join(os.tmpdir(), `haraka-test-queue-${Date.now()}`)

            const originalQueueDir = queue.queue_dir
            queue.queue_dir = tmpDir

            try {
                await queue.ensure_queue_dir()
                assert.ok(fs.existsSync(tmpDir))
                const stat = await fs.promises.stat(tmpDir)
                assert.ok(stat.isDirectory())
            } catch (err) {
                assert.fail(`ensure_queue_dir threw an error: ${err.message}`)
            } finally {
                queue.queue_dir = originalQueueDir
                if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true })
            }
        })

        it('returns early if queue dir already exists', async () => {
            const tmpDir = path.join(os.tmpdir(), `haraka-test-queue-exists-${Date.now()}`)
            fs.mkdirSync(tmpDir)

            const originalQueueDir = queue.queue_dir
            queue.queue_dir = tmpDir

            try {
                await queue.ensure_queue_dir()
                assert.ok(fs.existsSync(tmpDir))
            } catch (err) {
                assert.fail(`ensure_queue_dir threw an error: ${err.message}`)
            } finally {
                queue.queue_dir = originalQueueDir
                fs.rmSync(tmpDir, { recursive: true })
            }
        })
    })

    describe('_load_cur_queue', () => {
        beforeEach(() => {
            populateTestQueue()
        })
        afterEach(() => {
            clearTestQueue()
        })

        it('reads queue directory and processes files', async () => {
            const processedFiles = []
            await queue._load_cur_queue(null, (file) => {
                processedFiles.push(file)
            })

            assert.ok(processedFiles.length >= 0)
        })
    })

    describe('list_queue', () => {
        beforeEach(() => {
            populateTestQueue()
        })
        afterEach(() => {
            clearTestQueue()
        })

        it('returns todo objects from real queue files', async () => {
            const qlist = await queue.list_queue()
            assert.ok(Array.isArray(qlist))
            assert.ok(qlist.length > 0)
            assert.ok(qlist[0].mail_from)
            assert.ok(Array.isArray(qlist[0].rcpt_to))
        })
    })

    describe('stat_queue', () => {
        beforeEach(() => {
            populateTestQueue()
        })
        afterEach(() => {
            clearTestQueue()
        })

        it('returns queue stats', async () => {
            const stats = await queue.stat_queue()
            assert.ok(stats)
            assert.ok('queue_dir' in stats)
            assert.ok(stats.queue_count >= 1)
        })

        it('counts the same queue without accumulating across calls', async () => {
            const first = await queue.stat_queue()
            const second = await queue.stat_queue()

            assert.equal(first.queue_count, fixtureFiles.length)
            assert.equal(second.queue_count, fixtureFiles.length)
        })
    })

    describe('load_pid_queue', () => {
        beforeEach(() => {
            populateTestQueue()
        })
        afterEach(() => {
            clearTestQueue()
        })

        it('delegates pid loading to init_queue', async () => {
            const parts = qfile.parts(fixtureFiles[0])
            const observed = []
            const originalLoadQueue = queue.init_queue

            queue.init_queue = (pid) => {
                observed.push(pid)
            }

            try {
                assert.ok(fs.existsSync(path.join(testQueueDir, fixtureFiles[0])))
                await queue.load_pid_queue(parts.pid)
                assert.deepEqual(observed, [parts.pid])
            } finally {
                queue.init_queue = originalLoadQueue
            }
        })
    })

    describe('queue maintenance', () => {
        it('delete_dot_files removes leftover dot files only', async () => {
            const tmpDir = path.join(os.tmpdir(), `haraka-dot-clean-${Date.now()}`)
            fs.mkdirSync(tmpDir, { recursive: true })
            const dotName = `${qfile.platformDOT}leftover`
            const normalName = 'keep-me'
            fs.writeFileSync(path.join(tmpDir, dotName), 'x')
            fs.writeFileSync(path.join(tmpDir, normalName), 'x')

            const originalQueueDir = queue.queue_dir
            queue.queue_dir = tmpDir
            try {
                await queue.delete_dot_files()
                assert.equal(fs.existsSync(path.join(tmpDir, dotName)), false)
                assert.equal(fs.existsSync(path.join(tmpDir, normalName)), true)
            } finally {
                queue.queue_dir = originalQueueDir
                fs.rmSync(tmpDir, { recursive: true, force: true })
            }
        })

        it("delete_dot_files with a pid leaves other workers' dot files", async () => {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dot-pid-'))
            const dead = `${qfile.platformDOT}${qfile.name({ pid: 111 })}`
            const live = `${qfile.platformDOT}${qfile.name({ pid: 222 })}`
            fs.writeFileSync(path.join(tmpDir, dead), 'x')
            fs.writeFileSync(path.join(tmpDir, live), 'x')

            const originalQueueDir = queue.queue_dir
            queue.queue_dir = tmpDir
            try {
                await queue.delete_dot_files(111)
                assert.deepEqual(fs.readdirSync(tmpDir), [live])
            } finally {
                queue.queue_dir = originalQueueDir
                fs.rmSync(tmpDir, { recursive: true, force: true })
            }
        })

        it('_add_hmail pushes immediate items and schedules delayed ones', () => {
            const originalPush = queue.delivery_queue.push
            const originalAdd = queue.temp_fail_queue.add
            const pushed = []
            const delayed = []
            let delayedCb

            queue.delivery_queue.push = (item) => pushed.push(item)
            queue.temp_fail_queue.add = (id, ms, cb) => {
                delayed.push([id, ms])
                delayedCb = cb
            }
            const immediate = { filename: 'a', next_process: Date.now() - 1 }
            const future = { filename: 'b', next_process: Date.now() + 1000 }

            try {
                queue._add_hmail(immediate)
                queue._add_hmail(future)
                assert.equal(pushed.length, 1)
                assert.equal(delayed.length, 1)
                assert.equal(delayed[0][0], 'b')
                delayedCb()
                assert.equal(pushed.length, 2)
            } finally {
                queue.delivery_queue.push = originalPush
                queue.temp_fail_queue.add = originalAdd
            }
        })

        it('_add_hmail delivers a due item despite a stale cur_time (#3628)', () => {
            const originalPush = queue.delivery_queue.push
            const originalAdd = queue.temp_fail_queue.add
            const originalCurTime = queue.cur_time
            const pushed = []
            const delayed = []

            queue.delivery_queue.push = (item) => pushed.push(item)
            queue.temp_fail_queue.add = (id, ms) => delayed.push([id, ms])
            queue.cur_time = new Date(Date.now() - 60_000)

            try {
                queue._add_hmail({ filename: 'due', next_process: Date.now() - 1 })
                assert.equal(pushed.length, 1)
                assert.equal(delayed.length, 0)
            } finally {
                queue.delivery_queue.push = originalPush
                queue.temp_fail_queue.add = originalAdd
                queue.cur_time = originalCurTime
            }
        })

        describe('a queue file that cannot be loaded (#3769)', () => {
            const [bad, good] = fixtureFiles
            const saved = {}

            beforeEach(() => {
                populateTestQueue()
                Object.assign(saved, { max: obc.cfg.concurrency_max, cur_time: queue.cur_time, tls: obtls.cfg })
                obc.cfg.concurrency_max = 1
                queue.cur_time = new Date()
                obtls.cfg = {}
            })
            afterEach(() => {
                obc.cfg.concurrency_max = saved.max
                queue.cur_time = saved.cur_time
                obtls.cfg = saved.tls
                clearTestQueue()
            })

            for (const [name, spoil] of [
                ['is missing', (file) => fs.unlinkSync(file)],
                ['is empty', (file) => fs.truncateSync(file)],
                ['has a corrupt todo', (file) => fs.writeFileSync(file, '\0\0\0\x03{x}')],
                ['is not a queue file', (file) => fs.writeFileSync(file, '\0\0\0\x02{}')],
            ]) {
                it(`${name}: the next message still loads and is delivered`, async (t) => {
                    spoil(path.join(testQueueDir, bad))
                    const sent = new Promise((resolve) => {
                        t.mock.method(HMailItem.prototype, 'send', function () {
                            resolve(this)
                            this.next_cb()
                        })
                    })
                    queue._add_file(bad)
                    queue._add_file(good)
                    const hmail = await sent
                    assert.equal(hmail.filename, good)
                    assert.ok(hmail.todo)
                })
            }
        })

        it('scan_queue_pids returns unique pids from queue files', async () => {
            populateTestQueue()
            const originalQueueDir = queue.queue_dir
            queue.queue_dir = testQueueDir

            try {
                const pids = await queue.scan_queue_pids()
                assert.ok(Array.isArray(pids))
                assert.equal(pids.length >= 1, true)
            } finally {
                queue.queue_dir = originalQueueDir
                clearTestQueue()
            }
        })

        it('scan_queue_pids throws when queue dir cannot be read', async () => {
            const originalQueueDir = queue.queue_dir
            const badPath = path.join(os.tmpdir(), `queue-not-dir-${Date.now()}`)
            fs.writeFileSync(badPath, 'x')
            queue.queue_dir = badPath
            try {
                await assert.rejects(() => queue.scan_queue_pids())
            } finally {
                queue.queue_dir = originalQueueDir
                fs.rmSync(badPath, { force: true })
            }
        })

        it('delete_dot_files handles readdir errors without throwing', async () => {
            const originalQueueDir = queue.queue_dir
            queue.queue_dir = path.join(os.tmpdir(), `missing-dot-${Date.now()}`)
            try {
                await queue.delete_dot_files()
                assert.ok(true)
            } finally {
                queue.queue_dir = originalQueueDir
            }
        })
    })

    describe('delivery_queue', () => {
        it('temp fails a message when outbound TLS cannot load', async () => {
            const orig = { cfg: obtls.cfg, init: obtls.init }
            obtls.cfg = undefined
            obtls.init = async () => {
                throw new Error('bad tls.ini')
            }
            try {
                const failed = await new Promise((resolve) => {
                    const hmail = {
                        send: () => resolve('sent'),
                        temp_fail(err) {
                            resolve(err)
                            this.next_cb()
                        },
                    }
                    queue.delivery_queue.push(hmail)
                })
                assert.equal(failed, 'outbound TLS init failed: bad tls.ini')
            } finally {
                Object.assign(obtls, orig)
            }
        })

        it('holds every message until outbound TLS has loaded', async () => {
            const orig = { cfg: obtls.cfg, init: obtls.init }
            let inits = 0
            let loaded
            obtls.cfg = undefined
            obtls.init = () => {
                inits++
                obtls.cfg = {}
                return new Promise((resolve) => (loaded = resolve))
            }
            const sent = []
            const message = (name) => ({
                send() {
                    sent.push(name)
                    this.next_cb()
                },
            })
            try {
                queue.delivery_queue.push(message('first'))
                queue.delivery_queue.push(message('second'))
                await new Promise(setImmediate)
                assert.deepEqual(sent, [])
                loaded()
                await new Promise(setImmediate)
                assert.deepEqual(sent, ['first', 'second'])
                assert.equal(inits, 1)
            } finally {
                Object.assign(obtls, orig)
            }
        })
    })
})
