import * as constants from '@haraka/constants'
import assert from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, beforeEach, before } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

before(() => {
    constants.import(global)
})

describe('queue/qmail-queue', () => {
    describe('register', () => {
        it('throws when qmail-queue binary is not found', () => {
            const plugin = makePlugin('queue/qmail-queue', { register: false })
            assert.throws(() => plugin.register(), /Cannot find qmail-queue binary/)
        })
    })

    describe('load_qmail_queue_ini', () => {
        it('loads config with enable_outbound boolean', () => {
            const plugin = makePlugin('queue/qmail-queue', { register: false })
            plugin.load_qmail_queue_ini()
            assert.ok(typeof plugin.cfg.main.enable_outbound === 'boolean')
        })
    })

    describe('hook_queue', () => {
        let plugin, conn

        beforeEach(() => {
            plugin = makePlugin('queue/qmail-queue', { register: false })
            plugin.load_qmail_queue_ini()
            plugin.queue_exec = '/bin/echo' // use a real binary that exists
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

        it('calls next() when queue.wants is set to discard', (t, done) => {
            conn.transaction.notes.set('queue.wants', 'discard')
            plugin.hook_queue((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })
    })

    describe('build_envelope', () => {
        let plugin
        beforeEach(() => {
            plugin = makePlugin('queue/qmail-queue', { register: false })
        })

        it('formats F<sender>\\0(T<rcpt>\\0)*\\0 with no padding', () => {
            const buf = plugin.build_envelope({
                mail_from: { address: 'snd@example.com' },
                rcpt_to: [{ address: 'a@example.com' }, { address: 'b@example.com' }],
            })
            assert.deepEqual(buf, Buffer.from('Fsnd@example.com\x00Ta@example.com\x00Tb@example.com\x00\x00', 'utf8'))
        })

        it('is not truncated for large recipient sets', () => {
            const rcpt_to = []
            for (let i = 0; i < 500; i++) {
                rcpt_to.push({ address: `recipient-with-a-fairly-long-localpart-${i}@example.com` })
            }
            const buf = plugin.build_envelope({ mail_from: { address: 'snd@example.com' }, rcpt_to })
            assert.equal((buf.toString('utf8').match(/T/g) || []).length, 500)
            assert.ok(buf.length > 4096, 'exceeds the old fixed 4096-byte cap')
            assert.ok(buf.toString('utf8').includes('recipient-with-a-fairly-long-localpart-499@example.com'))
            assert.equal(buf[buf.length - 1], 0)
        })

        it('encodes non-ASCII (SMTPUTF8) addresses correctly', () => {
            const buf = plugin.build_envelope({
                mail_from: { address: 'sénder@exämple.com' },
                rcpt_to: [{ address: 'reçìpient@exämple.com' }],
            })
            assert.ok(buf.includes(Buffer.from('sénder@exämple.com', 'utf8')))
            assert.ok(buf.includes(Buffer.from('reçìpient@exämple.com', 'utf8')))
        })
    })
})

describe('qmail-queue binary not executable', () => {
    it('declines once and logs the spawn error', async (t) => {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qmail-queue-'))
        t.after(() => fs.rm(dir, { recursive: true }))
        const plugin = makePlugin('queue/qmail-queue', { register: false })
        plugin.load_qmail_queue_ini()
        plugin.queue_exec = path.join(dir, 'qmail-queue')
        await fs.writeFile(plugin.queue_exec, '#!/bin/sh\n', { mode: 0o644 })
        const conn = makeConnection({ withTxn: true })
        conn.transaction.mail_from = { address: 'snd@example.com' }
        conn.transaction.rcpt_to = [{ address: 'rcpt@example.com' }]
        const errors = []
        conn.logerror = (p, msg) => errors.push(msg)

        const calls = []
        await new Promise((resolve) => {
            plugin.hook_queue((...args) => {
                calls.push(args)
                resolve()
            }, conn)
        })
        await new Promise(setImmediate)

        assert.deepEqual(calls, [[]])
        assert.match(errors.join('\n'), /EACCES/)
    })
})
