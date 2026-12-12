import assert from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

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
    })
})

describe('quarantine to disk', () => {
    let plugin, conn, base_dir

    beforeEach(async (t) => {
        base_dir = await fs.mkdtemp(path.join(os.tmpdir(), 'quarantine-'))
        t.after(() => fs.rm(base_dir, { recursive: true }))
        plugin = makePlugin('queue/quarantine', { register: false })
        plugin.cfg = { main: { quarantine_path: base_dir } }
        conn = makeConnection({ withTxn: true })
        conn.notes.quarantine = true
        conn.transaction.add_data('Subject: test\r\n\r\nbody\r\n')
        conn.transaction.end_data()
    })

    const quarantine_calls = async () => {
        const calls = []
        await new Promise((resolve) => {
            plugin.quarantine((...args) => {
                calls.push(args)
                resolve()
            }, conn)
        })
        await new Promise((resolve) => setTimeout(resolve, 20))
        return calls
    }

    it('declines once when the directory cannot be created', async () => {
        plugin.cfg.main.quarantine_path = path.join(base_dir, 'file')
        await fs.writeFile(plugin.cfg.main.quarantine_path, '')
        assert.deepEqual(await quarantine_calls(), [[]])
    })

    it('declines once when the tmp dir is missing', async () => {
        assert.deepEqual(await quarantine_calls(), [[]])
    })

    it('quarantines the message', async () => {
        await fs.mkdir(path.join(base_dir, 'tmp'))
        assert.deepEqual(await quarantine_calls(), [[]])
        assert.match(await fs.readFile(conn.transaction.notes.quarantined, 'utf8'), /^Subject: test\n/)
    })
})
