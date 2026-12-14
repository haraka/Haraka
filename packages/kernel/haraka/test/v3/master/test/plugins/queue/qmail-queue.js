import assert from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, beforeEach, before, after } from 'node:test'

import { callHook, getResult, makeConnection, makePlugin } from '@haraka/test-fixtures'

const noShebang = process.platform === 'win32' && 'the qmail-queue stub is a shell script'

describe('queue/qmail-queue', () => {
    let tmp

    before(async () => {
        tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-qmail-queue-'))
    })

    after(() => fs.rm(tmp, { recursive: true, force: true }))

    // qmail-queue reads the message on fd 0 and the envelope on fd 1
    const makeQmailQueue = async (name, exitCode) => {
        const bin = path.join(tmp, name)
        await fs.writeFile(bin, `#!/bin/sh\ncat > "$0.msg"\ncat <&1 > "$0.env"\nexit ${exitCode}\n`, { mode: 0o755 })
        return bin
    }

    const makeConfigDir = async (name, files) => {
        const dir = path.join(tmp, name)
        await fs.mkdir(path.join(dir, 'config'), { recursive: true })
        for (const [file, content] of Object.entries(files)) {
            await fs.writeFile(path.join(dir, 'config', file), content)
        }
        return dir
    }

    describe('register', () => {
        it('throws when qmail-queue binary is not found', async () => {
            const configDir = await makeConfigDir('missing', { 'qmail-queue.path': path.join(tmp, 'absent') })
            const plugin = makePlugin('queue/qmail-queue', { register: false, configDir })
            assert.throws(() => plugin.register(), /Cannot find qmail-queue binary/)
        })

        const cases = [
            { enable_outbound: 'true', hooks: { queue_outbound: ['hook_queue'] } },
            { enable_outbound: 'false', hooks: {} },
        ]

        for (const { enable_outbound, hooks } of cases) {
            it(`registers ${JSON.stringify(hooks)} when enable_outbound=${enable_outbound}`, async () => {
                const bin = await makeQmailQueue(`register-${enable_outbound}`, 0)
                const configDir = await makeConfigDir(`outbound-${enable_outbound}`, {
                    'qmail-queue.path': bin,
                    'qmail-queue.ini': `enable_outbound=${enable_outbound}\n`,
                })
                const plugin = makePlugin('queue/qmail-queue', { configDir })
                assert.equal(plugin.queue_exec, bin)
                assert.deepEqual(plugin.hooks, hooks)
            })
        }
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

        beforeEach(async () => {
            plugin = makePlugin('queue/qmail-queue', { register: false })
            plugin.load_qmail_queue_ini()
            conn = makeConnection({
                silent: true,
                mailFrom: 'snd@example.com',
                rcptTo: ['a@example.com', 'b@example.com'],
            })
            for (const line of ['Subject: queued\r\n', '\r\n', 'body\r\n']) {
                conn.transaction.add_data(Buffer.from(line))
            }
            await conn.transaction.end_data()
        })

        it('calls next() when there is no transaction', async () => {
            assert.equal((await callHook(plugin, 'hook_queue', makeConnection())).rc, undefined)
        })

        for (const wants of ['smtp_forward', 'discard']) {
            it(`calls next() when queue.wants is ${wants}`, async () => {
                plugin.queue_exec = path.join(tmp, 'never-run')
                conn.transaction.notes.set('queue.wants', wants)
                assert.equal((await callHook(plugin, 'hook_queue', conn)).rc, undefined)
            })
        }

        const deliveryCases = [
            { desc: 'queues when qmail-queue exits 0', exitCode: 0, want: { rc: OK, msg: 'Queued!' } },
            {
                desc: "queues when queue.wants is 'qmail-queue'",
                exitCode: 0,
                wants: 'qmail-queue',
                want: { rc: OK, msg: 'Queued!' },
            },
            { desc: 'declines when qmail-queue exits non-zero', exitCode: 81, want: { rc: undefined, msg: undefined } },
        ]

        for (const [i, { desc, exitCode, wants, want }] of deliveryCases.entries()) {
            it(desc, { skip: noShebang }, async () => {
                plugin.queue_exec = await makeQmailQueue(`deliver-${i}`, exitCode)
                if (wants) conn.transaction.notes.set('queue.wants', wants)

                assert.deepEqual(await callHook(plugin, 'hook_queue', conn), want)
                assert.equal(await fs.readFile(`${plugin.queue_exec}.msg`, 'utf8'), 'Subject: queued\n\nbody\n')
                assert.deepEqual(
                    await fs.readFile(`${plugin.queue_exec}.env`),
                    Buffer.from('Fsnd@example.com\0Ta@example.com\0Tb@example.com\0\0'),
                )
            })
        }

        it('sends no envelope when the transaction goes away mid-delivery', { skip: noShebang }, async () => {
            plugin.queue_exec = await makeQmailQueue('dead-sender', 0)
            const pending = callHook(plugin, 'hook_queue', conn)
            conn.transaction = null
            await pending

            assert.deepEqual(getResult(conn, plugin).err, ['dead sender'])
            assert.equal((await fs.readFile(`${plugin.queue_exec}.env`)).length, 0)
        })

        it('declines, the message free to pipe again, when qmail-queue cannot be run', async () => {
            plugin.queue_exec = path.join(tmp, 'removed', 'qmail-queue')
            const calls = []
            await new Promise((resolve, reject) => {
                plugin.hook_queue((...args) => {
                    calls.push(args)
                    // as the next queue plugin would
                    try {
                        conn.transaction.message_stream.pipe(new PassThrough())
                        resolve()
                    } catch (err) {
                        reject(err)
                    }
                }, conn)
            })
            await new Promise(setImmediate)

            assert.deepEqual(calls, [[]])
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
