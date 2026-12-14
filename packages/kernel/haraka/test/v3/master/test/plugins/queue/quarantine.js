import assert from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, afterEach } from 'node:test'

import { callHook, getResult, makeConnection, makePlugin } from '@haraka/test-fixtures'

const exists = (p) =>
    fs.access(p).then(
        () => true,
        () => false,
    )

describe('queue/quarantine', () => {
    let plugin

    beforeEach(() => {
        plugin = makePlugin('queue/quarantine', { register: false })
        plugin.load_quarantine_ini()
    })

    describe('zeroPad', () => {
        it('pads a single digit number to 2 digits', () => {
            assert.equal(plugin.zeroPad(5, 2), '05')
        })

        it('pads a single digit to 4 digits', () => {
            assert.equal(plugin.zeroPad(7, 4), '0007')
        })

        it('does not pad when already at target length', () => {
            assert.equal(plugin.zeroPad(12, 2), '12')
        })

        it('does not pad when number exceeds target length', () => {
            assert.equal(plugin.zeroPad(2025, 2), '2025')
        })

        it('handles 0 correctly', () => {
            assert.equal(plugin.zeroPad(0, 2), '00')
        })
    })

    describe('get_base_dir', () => {
        it('returns default quarantine path when not configured', () => {
            plugin.cfg = { main: {} }
            assert.equal(plugin.get_base_dir(), '/var/spool/haraka/quarantine')
        })

        it('returns configured quarantine_path when set', () => {
            plugin.cfg = { main: { quarantine_path: '/tmp/my-quarantine' } }
            assert.equal(plugin.get_base_dir(), '/tmp/my-quarantine')
        })
    })

    describe('quarantine hook', () => {
        let conn

        beforeEach(() => {
            conn = makeConnection({ withTxn: true })
        })

        it('calls next() when no quarantine conditions are met', (t, done) => {
            plugin.quarantine((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('calls next() when connection.notes.quarantine is falsy', (t, done) => {
            conn.notes.quarantine = false
            plugin.quarantine((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('calls next() when queue.wants is set to something other than quarantine', (t, done) => {
            conn.transaction.notes.set('queue.wants', 'smtp_forward')
            plugin.quarantine((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('calls next() when the connection has no transaction', async () => {
            const { rc } = await callHook(plugin, 'quarantine', makeConnection({ notes: { quarantine: true } }))
            assert.equal(rc, undefined)
        })
    })

    describe('on disk', () => {
        let tmp, base

        beforeEach(async () => {
            tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-quarantine-'))
            base = path.join(tmp, 'q')
            await fs.mkdir(path.join(tmp, 'config'))
            await fs.writeFile(path.join(tmp, 'config', 'quarantine.ini'), `quarantine_path=${base}\n`)
            plugin = makePlugin('queue/quarantine', { configDir: tmp })
        })

        afterEach(() => fs.rm(tmp, { recursive: true, force: true }))

        it('registers hooks queue and queue_outbound', () => {
            assert.deepEqual(plugin.hooks, { queue: ['quarantine'], queue_outbound: ['quarantine'] })
            assert.equal(plugin.get_base_dir(), base)
        })

        describe('hook_init_master', () => {
            it('creates the tmp dir', async () => {
                await callHook(plugin, 'hook_init_master')
                assert.deepEqual(await fs.readdir(path.join(base, 'tmp')), [])
            })

            it('empties a leftover tmp dir', async () => {
                await fs.mkdir(path.join(base, 'tmp'), { recursive: true })
                await fs.writeFile(path.join(base, 'tmp', 'stale'), 'partial')
                await callHook(plugin, 'hook_init_master')
                assert.deepEqual(await fs.readdir(path.join(base, 'tmp')), [])
            })

            it('continues when the tmp dir cannot be created', async () => {
                await fs.writeFile(base, 'a file blocks the dir')
                await callHook(plugin, 'hook_init_master')
                assert.equal(await exists(path.join(base, 'tmp')), false)
            })
        })

        describe('quarantine', () => {
            const day = '20260102'

            beforeEach(async (t) => {
                t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12) })
                await callHook(plugin, 'hook_init_master')
            })

            const makeMessage = async (opts) => {
                const c = makeConnection({ withTxn: true, silent: true, ...opts })
                for (const line of ['Subject: quarantined\r\n', '\r\n', 'body\r\n']) {
                    c.transaction.add_data(Buffer.from(line))
                }
                await c.transaction.end_data()
                return c
            }

            const storeCases = [
                { desc: 'connection note true', opts: { notes: { quarantine: true } }, dir: day },
                { desc: 'connection note 1', opts: { notes: { quarantine: 1 } }, dir: day },
                { desc: 'transaction note subdir', opts: { txNotes: { quarantine: 'spam' } }, dir: `spam/${day}` },
                { desc: "queue.wants 'quarantine'", opts: { txNotes: { queue: { wants: 'quarantine' } } }, dir: day },
            ]

            for (const { desc, opts, dir } of storeCases) {
                it(`stores the message for ${desc}`, async () => {
                    const conn = await makeMessage(opts)
                    const { rc } = await callHook(plugin, 'quarantine', conn)

                    const msg_path = path.join(base, dir, conn.transaction.uuid)
                    assert.equal(rc, undefined)
                    assert.equal(await fs.readFile(msg_path, 'utf8'), 'Subject: quarantined\n\nbody\n')
                    assert.equal(conn.transaction.notes.quarantined, msg_path)
                    assert.deepEqual(getResult(conn.transaction, plugin).pass, [msg_path])
                })
            }

            const actionCases = [
                { desc: 'connection action code', notes: { quarantine_action: DENY }, want: { rc: DENY } },
                {
                    desc: 'connection action [code, msg]',
                    notes: { quarantine_action: [DENYSOFT, 'held'] },
                    want: { rc: DENYSOFT, msg: 'held' },
                },
                {
                    desc: 'transaction action [code, msg]',
                    txNotes: { quarantine_action: [OK, 'quarantined'] },
                    want: { rc: OK, msg: 'quarantined' },
                },
            ]

            for (const { desc, notes, txNotes, want } of actionCases) {
                it(`answers with the ${desc}`, async () => {
                    const conn = await makeMessage({
                        notes: { quarantine: true, ...notes },
                        txNotes,
                    })
                    assert.deepEqual(await callHook(plugin, 'quarantine', conn), { msg: undefined, ...want })
                })
            }

            it('records nothing when the message cannot be linked into place', async () => {
                const conn = await makeMessage({ notes: { quarantine: true, quarantine_action: DENY } })
                const msg_path = path.join(base, day, conn.transaction.uuid)
                await fs.mkdir(path.dirname(msg_path))
                await fs.writeFile(msg_path, 'earlier message')

                assert.equal((await callHook(plugin, 'quarantine', conn)).rc, DENY)
                assert.equal(await fs.readFile(msg_path, 'utf8'), 'earlier message')
                assert.equal(conn.transaction.notes.quarantined, undefined)
            })

            const failCases = [
                {
                    desc: 'the message dir cannot be created',
                    notes: { quarantine: 'blocked' },
                    setup: () => fs.writeFile(path.join(base, 'blocked'), ''),
                },
                {
                    desc: 'the tmp file cannot be written',
                    notes: { quarantine: true },
                    setup: () => fs.rm(path.join(base, 'tmp'), { recursive: true }),
                },
            ]

            for (const { desc, notes, setup } of failCases) {
                it(`continues unstored, answering once, when ${desc}`, async () => {
                    await setup()
                    const conn = await makeMessage({ notes: { ...notes, quarantine_action: DENY } })

                    const answers = []
                    await new Promise((resolve) => {
                        plugin.quarantine((...args) => {
                            answers.push(args)
                            resolve()
                        }, conn)
                    })
                    // a second answer would come from a later fs callback
                    await new Promise((resolve) => setTimeout(resolve, 20))
                    assert.deepEqual(answers, [[]])
                    assert.equal(conn.transaction.notes.quarantined, undefined)
                })
            }
        })
    })
})
