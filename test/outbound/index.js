import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'

import * as constants from '@haraka/constants'
import outbound from '../../outbound/index.js'
import { cleanQueueDir } from '../fixtures/outbound.js'
import config from '../../outbound/config.js'
import obtls from '../../outbound/tls.js'
import logger from '../../logger.js'
import tls_socket from '../../tls_socket.js'
import Transaction from '../../transaction.js'
import plugins from '../../plugins.js'
import { Address } from '@haraka/email-address'
import stream, { PassThrough, Readable } from 'node:stream'
import { TimerQueue } from '@haraka/utils'

describe('outbound', () => {
    it('log_methods added to HMailItem prototype', () => {
        const levels = ['DATA', 'PROTOCOL', 'DEBUG', 'INFO', 'NOTICE', 'WARN', 'ERROR', 'CRIT', 'ALERT', 'EMERG']
        const HMailItem = outbound.HMailItem
        for (const level of levels) {
            assert.ok(HMailItem.prototype[`log${level.toLowerCase()}`], `log method for ${level}`)
        }
    })

    // 5m, 10m, 20m, 40m, 1h*2, 2h*2, 4h*4, 6h*16
    const default_intervals = [
        300,
        600,
        1200,
        2400,
        ...Array(2).fill(3600),
        ...Array(2).fill(7200),
        ...Array(4).fill(14400),
        ...Array(16).fill(21600),
    ]

    it('retries for about 5 days by default (RFC 5321 §4.5.4.1)', () => {
        assert.deepEqual(config.cfg.temp_fail_intervals, default_intervals)
        const days = config.cfg.temp_fail_intervals.reduce((a, b) => a + b) / 86400
        assert.ok(days >= 4.9 && days <= 5, `${days} days`)
    })

    it('maxTempFailures keeps the legacy doubling schedule', () => {
        const saved = { ...config.cfg }
        try {
            config.cfg.temp_fail_intervals = undefined
            config.cfg.maxTempFailures = 4
            config.set_temp_fail_intervals()
            assert.deepEqual(config.cfg.temp_fail_intervals, [64, 128, 256])
        } finally {
            Object.assign(config.cfg, saved)
        }
    })

    it('set_temp_fail_intervals coverage', () => {
        config.cfg.temp_fail_intervals = '10s, 1m*2'
        config.set_temp_fail_intervals()
        assert.deepEqual(config.cfg.temp_fail_intervals, [10, 60, 60])

        config.cfg.temp_fail_intervals = '30s, 1m, 5m, 9m, 15m*3, 30m*2, 1h*3, 2h*3, 1d'
        config.set_temp_fail_intervals()
        assert.deepEqual(
            config.cfg.temp_fail_intervals,
            [30, 60, 300, 540, 900, 900, 900, 1800, 1800, 3600, 3600, 3600, 7200, 7200, 7200, 86400],
        )

        config.cfg.temp_fail_intervals = 'none'
        config.set_temp_fail_intervals()
        assert.deepEqual(config.cfg.temp_fail_intervals, [])

        config.cfg.temp_fail_intervals = '60 min'
        config.set_temp_fail_intervals()
        assert.deepEqual(config.cfg.temp_fail_intervals, default_intervals)
    })

    describe('get_tls_options', () => {
        beforeEach(async () => {
            process.env.HARAKA_TEST_DIR = path.resolve('test')

            const testDir = path.resolve('test')
            outbound.config = outbound.config.module_config(testDir)
            obtls.test_config(tls_socket.config.module_config(testDir), outbound.config)
            await obtls.init()
        })

        afterEach(() => {
            delete process.env.HARAKA_TEST_DIR
        })

        it('gets TLS properties from tls.ini.outbound', () => {
            const tls_config = obtls.get_tls_options({ exchange: 'mail.example.com' })
            assert.deepEqual(tls_config, {
                servername: 'mail.example.com',
                key: fs.readFileSync(path.resolve('test', 'config', 'outbound_tls_key.pem')),
                cert: fs.readFileSync(path.resolve('test', 'config', 'outbound_tls_cert.pem')),
                dhparam: fs.readFileSync(path.resolve('test', 'config', 'dhparams.pem')),
                ciphers: 'ECDHE-RSA-AES256-GCM-SHA384',
                minVersion: 'TLSv1',
                rejectUnauthorized: false,
                requestCert: false,
                honorCipherOrder: false,
                redis: { disable_for_failed_hosts: false },
                no_tls_hosts: ['127.0.0.2', '192.168.31.1/24'],
                force_tls_hosts: ['first.example.com', 'second.example.net'],
            })
        })
    })

    describe('build_todo', () => {
        beforeEach(() => {
            try {
                fs.unlinkSync('test/queue/multibyte')
                fs.unlinkSync('test/queue/plain')
            } catch (ignore) {}
        })

        it('refuses a callback', () => {
            assert.throws(() => outbound.build_todo({}, {}, () => {}), TypeError)
        })

        it('saves a plain queue file', async () => {
            const todo = JSON.parse(
                '{"queue_time":1507509981169,"domain":"redacteed.com","rcpt_to":[{"original":"<postmaster@redacteed.com>","original_host":"redacteed.com","host":"redacteed.com","user":"postmaster"}],"mail_from":{"original":"<matt@tnpi.net>","original_host":"tnpi.net","host":"tnpi.net","user":"matt"},"notes":{"authentication_results":["spf=pass smtp.mailfrom=tnpi.net"],"spf_mail_result":"Pass","spf_mail_record":"v=spf1 a mx include:mx.theartfarm.com ?include:forwards._spf.tnpi.net include:lists._spf.tnpi.net -all","attachment_count":0,"attachments":[{"ctype":"application/pdf","filename":"FileWithoutAccent Chars.pdf","extension":".pdf","md5":"6c1d5f5c047cff3f6320b1210970bdf6"}],"attachment_ctypes":["application/pdf","multipart/mixed","text/plain","application/pdf"],"attachment_files":["FileWithoutaccent Chars.pdf"],"attachment_archive_files":[]},"uuid":"1D5483B0-3E00-4280-A961-3AFD2017B4FC.1"}',
            )
            const fd = fs.openSync('test/queue/plain', 'w')
            const ws = new fs.createWriteStream('test/queue/plain', { fd, flags: constants.WRITE_EXCL })
            ws.on('error', (e) => console.error(e))
            await outbound.build_todo(todo, ws)
            ws.write(Buffer.from('This is the message body'))
            fs.fsync(fd, () => ws.close())
        })

        it('saves a queue file with multibyte chars', async () => {
            const todo = JSON.parse(
                '{"queue_time":1507509981169,"domain":"redacteed.com","rcpt_to":[{"original":"<postmaster@redacteed.com>","original_host":"redacteed.com","host":"redacteed.com","user":"postmaster"}],"mail_from":{"original":"<matt@tnpi.net>","original_host":"tnpi.net","host":"tnpi.net","user":"matt"},"notes":{"authentication_results":["spf=pass smtp.mailfrom=tnpi.net"],"spf_mail_result":"Pass","spf_mail_record":"v=spf1 a mx include:mx.theartfarm.com ?include:forwards._spf.tnpi.net include:lists._spf.tnpi.net -all","attachment_count":0,"attachments":[{"ctype":"application/pdf","filename":"FileW\\u00eeth\\u00c1ccent Chars.pdf","extension":".pdf","md5":"6c1d5f5c047cff3f6320b1210970bdf6"}],"attachment_ctypes":["application/pdf","multipart/mixed","text/plain","application/pdf"],"attachment_files":["FileW\\u00eeth\\u00c1ccent Chars.pdf"],"attachment_archive_files":[]},"uuid":"1D5483B0-3E00-4280-A961-3AFD2017B4FC.1"}',
            )
            const fd = fs.openSync('test/queue/multibyte', 'w')
            const ws = new fs.WriteStream('test/queue/multibyte', { fd, flags: constants.WRITE_EXCL })
            ws.on('error', (e) => console.error(e))
            await outbound.build_todo(todo, ws)
            ws.write(Buffer.from('This is the message body'))
            fs.fsync(fd, () => ws.close())
        })

        it('waits for drain when stream backpressure is applied', async () => {
            const todo = {
                queue_time: Date.now(),
                domain: 'example.com',
                rcpt_to: [],
                mail_from: {},
                notes: {},
                uuid: 'u1',
            }
            let drained = false

            const ws = {
                write() {
                    return false
                },
                once(event, cb) {
                    assert.equal(event, 'drain')
                    setImmediate(() => {
                        drained = true
                        cb()
                    })
                },
            }
            await outbound.build_todo(todo, ws)

            assert.equal(drained, true)
        })
    })

    describe('send_trans_email', () => {
        beforeEach(() => {
            process.env.HARAKA_TEST_DIR = path.resolve('test')
        })

        afterEach(async () => {
            delete process.env.HARAKA_TEST_DIR
            await cleanQueueDir()
        })

        // Regression test for haraka/Haraka#3551:
        // When dkim_verify (data_post) pipes the message_stream and DKIMVerifyStream
        // fires its callback early via process.nextTick (no DKIM-Signature found),
        // the chain runs synchronously into process_delivery → pipe() while the
        // first pipe is still in flight. pre_send_trans_email_respond must yield
        // (via setImmediate) before opening a new pipe.
        it('yields to setImmediate before opening process_delivery pipes', async () => {
            const txn = Transaction.createTransaction()
            const origRunHooks = plugins.run_hooks
            try {
                txn.mail_from = new Address('<from@example.com>')
                txn.rcpt_to = [new Address('<to@example.com>')]
                txn.message_stream.add_line(Buffer.from('From: from@example.com\r\n'))
                txn.message_stream.add_line(Buffer.from('To: to@example.com\r\n'))
                txn.message_stream.add_line(Buffer.from('\r\n'))
                txn.message_stream.add_line(Buffer.from('body\r\n'))
                await txn.message_stream.add_line_end()

                // Start a pipe on the message_stream and fire a synchronous callback
                // before it drains — this models what dkim_verify does.
                const verifierFiredCb = new Promise((resolve) => {
                    let scheduled = false
                    const verifier = new stream.Writable({
                        write(_chunk, _enc, cb) {
                            if (!scheduled) {
                                scheduled = true
                                process.nextTick(resolve)
                            }
                            cb()
                        },
                    })
                    txn.message_stream.pipe(verifier)
                })
                await verifierFiredCb

                // Now invoke send_trans_email — its pre_send_trans_email_respond
                // should yield (await setImmediate) before calling process_delivery,
                // letting the verifier pipe drain so the new pipe can succeed.
                await new Promise((resolve, reject) => {
                    // Stub the heavy bits: we only care that the chain doesn't throw
                    // "Cannot pipe while currently piping" before queuing happens.
                    plugins.run_hooks = (hook, obj) => {
                        if (hook === 'pre_send_trans_email') {
                            // Mimic empty-hook synchronous callback (no plugins)
                            obj.pre_send_trans_email_respond(constants.cont).catch(reject)
                        } else {
                            origRunHooks.call(plugins, hook, obj)
                        }
                    }

                    outbound.send_trans_email(txn, (retval) => {
                        if (retval === constants.ok) resolve()
                        else reject(new Error(`unexpected retval ${retval}`))
                    })
                })
            } finally {
                plugins.run_hooks = origRunHooks
                txn.message_stream.destroy()
            }
        })

        // GHSA-xf4w-8v5p-24pc class: get_deliveries grouped recipients in a plain
        // object keyed by domain, so a RCPT TO domain named after an inherited
        // Object.prototype member was truthy with no .push and threw. Only
        // 'constructor' is reachable from the wire: Address lowercases hostnames
        // (valueOf -> valueof) and rejects __proto__ as an RFC 5321 sub-domain.
        it("groups a recipient whose domain is the inherited member 'constructor'", async () => {
            const txn = Transaction.createTransaction()
            const origRunHooks = plugins.run_hooks
            const origProcessDelivery = outbound.process_delivery
            const delivered = []
            try {
                txn.mail_from = new Address('<from@example.com>')
                txn.rcpt_to = [new Address('<x@constructor>')]
                txn.message_stream.add_line(Buffer.from('Subject: t\r\n'))
                txn.message_stream.add_line(Buffer.from('\r\n'))
                txn.message_stream.add_line(Buffer.from('body\r\n'))
                await txn.message_stream.add_line_end()

                // capture the grouping instead of writing a queue file, so nothing
                // attempts delivery to 'constructor' after the test ends
                outbound.process_delivery = async (ok_paths, todo) => {
                    delivered.push(todo.domain)
                }

                await new Promise((resolve, reject) => {
                    plugins.run_hooks = (hook, obj) => {
                        if (hook === 'pre_send_trans_email') {
                            obj.pre_send_trans_email_respond(constants.cont).catch(reject)
                        } else {
                            origRunHooks.call(plugins, hook, obj)
                        }
                    }
                    outbound.send_trans_email(txn, (retval) => {
                        if (retval === constants.ok) resolve()
                        else reject(new Error(`unexpected retval ${retval}`))
                    })
                })
                assert.deepEqual(delivered, ['constructor'])
            } finally {
                plugins.run_hooks = origRunHooks
                outbound.process_delivery = origProcessDelivery
                txn.message_stream.destroy()
            }
        })

        it('replaces an empty Message-Id', async (tc) => {
            const sent = new Promise((resolve) => tc.mock.method(plugins, 'run_hooks', (hook, conn) => resolve(conn)))
            outbound.send_email('a@example.com', 'b@example.com', 'Message-Id: <>\r\nSubject: x\r\n\r\nbody\r\n')
            const { transaction } = await sent
            assert.equal(transaction.header.get_all('Message-Id').length, 1)
            assert.match(transaction.header.get('Message-Id'), new RegExp(`^<${transaction.uuid}@.+>`))
        })

        for (const signature of ['DKIM-Signature', 'ARC-Message-Signature']) {
            it(`keeps an empty Message-Id that a ${signature} may cover`, async (tc) => {
                const sent = new Promise((resolve) =>
                    tc.mock.method(plugins, 'run_hooks', (hook, conn) => resolve(conn)),
                )
                const contents = `${signature}: h=message-id\r\nMessage-Id: <>\r\nSubject: x\r\n\r\nbody\r\n`
                outbound.send_email('a@example.com', 'b@example.com', contents)
                const { transaction } = await sent
                assert.deepEqual(transaction.header.get_all('Message-Id'), ['<>\n'])
            })
        }

        it('adds missing Message-Id/Date and prepends Received before queueing', async () => {
            process.env.HARAKA_TEST_DIR = path.resolve('test')

            const added = []
            const leading = []
            const queued = []
            const transaction = {
                uuid: 'txn-add-headers',
                header: {
                    get_all() {
                        return []
                    },
                    get() {
                        return null
                    },
                },
                rcpt_to: [new Address('<user@example.com>')],
                notes: {},
                add_header(name, value) {
                    added.push([name, value])
                },
                remove_header() {},
                add_leading_header(name, value) {
                    leading.push([name, value])
                },
                results: {
                    add() {},
                },
            }

            const originalRunHooks = plugins.run_hooks
            const originalProcessDelivery = outbound.process_delivery
            const originalPush = outbound.delivery_queue.push
            outbound.delivery_queue.push = (hmail) => {
                queued.push(hmail)
            }
            outbound.process_delivery = async (_okPaths, _todo, hmails) => {
                hmails.push({ queued: true })
            }
            plugins.run_hooks = (hook, conn) => {
                if (hook === 'pre_send_trans_email') {
                    conn.pre_send_trans_email_respond(constants.cont)
                }
            }

            try {
                const result = await new Promise((resolve) => {
                    outbound.send_trans_email(transaction, (retval, msg) => resolve({ retval, msg }))
                })

                assert.equal(result.retval, constants.ok)
                assert.match(result.msg, /Message Queued/)
                assert.equal(queued.length, 1)
                assert.equal(
                    added.some(([name]) => name === 'Message-Id'),
                    true,
                )
                assert.equal(
                    added.some(([name]) => name === 'Date'),
                    true,
                )
                assert.equal(leading[0][0], 'Received')
            } finally {
                plugins.run_hooks = originalRunHooks
                outbound.process_delivery = originalProcessDelivery
                outbound.delivery_queue.push = originalPush
                delete process.env.HARAKA_TEST_DIR
            }
        })
    })

    describe('send_email without a callback', () => {
        const sent = 'Subject: x\r\n\r\nbody\r\n'

        for (const [name, from, to, expected] of [
            ['sender', 'not an address', 'b@example.com', /Malformed from/],
            ['recipient', 'a@example.com', 'not an address', /Malformed to address/],
            ['list of recipients', 'a@example.com', [], /No recipients for email/],
        ]) {
            it(`logs a bad ${name}`, (tc) => {
                const error = tc.mock.method(logger, 'error', () => {})
                outbound.send_email(from, to, sent)
                assert.equal(error.mock.callCount(), 1)
                assert.match(error.mock.calls[0].arguments[0], expected)
            })
        }

        it('logs a stream that fails', async (tc) => {
            const logged = new Promise((resolve) => tc.mock.method(logger, 'error', resolve))
            const contents = new Readable({ read: () => contents.destroy(new Error('disk gone')) })
            outbound.send_email('a@example.com', 'b@example.com', contents)
            assert.match(await logged, /Error queueing the message: Error: disk gone/)
        })

        it('queues the message', async (tc) => {
            const queued = new Promise((resolve) => tc.mock.method(outbound, 'send_trans_email', resolve))
            outbound.send_email('a@example.com', 'b@example.com', sent)
            assert.equal((await queued).rcpt_to.toString(), '<b@example.com>')
        })
    })

    // hmail sends the queue file to the MX unchanged, so an unstuffed '.' line would
    // end DATA there and smuggle what follows as commands.
    describe('send_email line framing', () => {
        const body =
            'Subject: x\r\n\r\none\r\n.\r\nMAIL FROM:<forged@example.com>\r\n.\r\r\nlf only\n..two\r\nthree\r\r\n'

        const queued_raw = (contents, options) =>
            new Promise((resolve) => {
                const original = outbound.send_trans_email
                outbound.send_trans_email = (txn) => {
                    outbound.send_trans_email = original
                    const out = new PassThrough()
                    const chunks = []
                    out.on('data', (c) => chunks.push(c))
                    out.on('end', () => resolve(Buffer.concat(chunks)))
                    txn.message_stream.pipe(out, { dot_stuffed: false })
                }
                // detached, as a plugin that destructures it would call it
                const { send_email } = outbound
                send_email('a@example.com', 'b@example.com', contents, () => {}, options)
            })

        const queued_bytes = async (contents, options) => (await queued_raw(contents, options)).toString()

        const stuffed =
            'Subject: x\r\n\r\none\r\n..\r\nMAIL FROM:<forged@example.com>\r\n..\r\nlf only\r\n...two\r\nthree\r\n'

        it('stuffs dots and collapses CRs in string contents', async () => {
            assert.equal(await queued_bytes(body), stuffed)
        })

        it('stuffs dots and collapses CRs in stream contents', async () => {
            assert.equal(await queued_bytes(Readable.from([Buffer.from(body)])), stuffed)
        })

        it('stuffs a dot line split across stream chunks', async () => {
            const chunks = ['Subject: x\r\n\r\none\r', '\n', '.', '\r\r', '\nMAIL FROM:<forged@example.com>\r\n']
            assert.equal(
                await queued_bytes(Readable.from(chunks.map((c) => Buffer.from(c)))),
                'Subject: x\r\n\r\none\r\n..\r\nMAIL FROM:<forged@example.com>\r\n',
            )
        })

        it('keeps an unterminated last line of string contents', async () => {
            assert.equal(
                await queued_bytes('Subject: x\r\n\r\nfirst\r\n.last'),
                'Subject: x\r\n\r\nfirst\r\n..last\r\n',
            )
        })

        for (const [name, contents] of [
            ['string', (text) => text],
            ['stream', (text) => Readable.from([Buffer.from(text)])],
        ]) {
            it(`keeps the headers of ${name} contents without a body`, async () => {
                assert.equal(
                    await queued_bytes(contents('Subject: x\nTo: b@example.com\n')),
                    'Subject: x\r\nTo: b@example.com\r\n\r\n',
                )
            })

            for (const odd of ['>From a@b Mon Jan 1', 'From a@b Mon Jan 1']) {
                it(`keeps the headers of ${name} contents after "${odd}"`, async () => {
                    assert.equal(
                        await queued_bytes(contents(`${odd}\nSubject: x\n\nhi\n`)),
                        `${odd}\r\nSubject: x\r\n\r\nhi\r\n`,
                    )
                })
            }

            for (const [text, queued] of [
                ['From x\rSubject: y\r\rhello\r', 'From x\r\nSubject: y\r\n\r\nhello\r\n'],
                ['hello\r\rNote: bye\r', '\r\nhello\r\n\r\nNote: bye\r\n'],
                ['\rhello\r', '\r\nhello\r\n'],
            ]) {
                it(`finds the headers of ${name} contents with lone CRs: ${JSON.stringify(text)}`, async () => {
                    assert.equal(await queued_bytes(contents(text)), queued)
                })
            }

            it(`queues ${name} contents without headers as the body`, async () => {
                assert.equal(
                    await queued_bytes(contents('hello\n.world\n\nbye\n')),
                    '\r\nhello\r\n..world\r\n\r\nbye\r\n',
                )
            })

            it(`separates headers and body of ${name} contents without a blank line`, async () => {
                assert.equal(
                    await queued_bytes(contents('Subject: x\nhello\n.world\n')),
                    'Subject: x\r\n\r\nhello\r\n..world\r\n',
                )
            })
        }

        it('scans a long CR run in linear time', async () => {
            // the fastest of a few runs, so a contention spike doesn't count
            const scan = async (crs) => {
                const times = []
                for (let i = 0; i < 3; i++) {
                    const start = process.hrtime.bigint()
                    await queued_bytes(`Subject: x\r\n\r\n${'\r'.repeat(crs)}x\r\n`)
                    times.push(Number(process.hrtime.bigint() - start))
                }
                return Math.min(...times)
            }
            // 4x the input takes ~4x as long, or ~16x when quadratic
            const small = await scan(50_000)
            const ratio = (await scan(200_000)) / small
            assert.ok(ratio < 10, `4x the CRs took ${ratio.toFixed(1)}x as long`)
        })

        it('ends an unterminated last stream line with CRLF', async () => {
            assert.equal(
                await queued_bytes(Readable.from([Buffer.from('Subject: x\r\n\r\n.last')])),
                'Subject: x\r\n\r\n..last\r\n',
            )
        })

        it('leaves dot_stuffed: true stream contents unstuffed, CRs still collapsed', async () => {
            assert.equal(
                await queued_bytes(Readable.from([Buffer.from('Subject: x\r\n\r\n..two\r\r\n')]), {
                    dot_stuffed: true,
                }),
                'Subject: x\r\n\r\n..two\r\n',
            )
        })

        for (const kind of ['string', 'stream']) {
            it(`queues a bare CR in ${kind} contents as a line break, stuffing the next line`, async () => {
                const msg = 'Subject: x\r\n\r\nbody\r.\r\nMAIL FROM:<forged@example.com>\rnext\r\n'
                const contents = kind === 'string' ? msg : Readable.from([Buffer.from(msg)])
                assert.equal(
                    await queued_bytes(contents),
                    'Subject: x\r\n\r\nbody\r\n..\r\nMAIL FROM:<forged@example.com>\r\nnext\r\n',
                )
            })

            it(`honours remove_msgid and remove_date for ${kind} contents`, async () => {
                const msg = 'Message-Id: <old@example.com>\r\nDate: old\r\nSubject: x\r\n\r\nbody\r\n'
                const contents = kind === 'string' ? msg : Readable.from([Buffer.from(msg)])
                assert.equal(
                    await queued_bytes(contents, { remove_msgid: true, remove_date: true }),
                    'Subject: x\r\n\r\nbody\r\n',
                )
            })
        }

        it('stuffs the line after a bare CR even when dot_stuffed is set', async () => {
            assert.equal(
                await queued_bytes(Readable.from([Buffer.from('Subject: x\r\n\r\n..one\r.two\r\n')]), {
                    dot_stuffed: true,
                }),
                'Subject: x\r\n\r\n..one\r\n..two\r\n',
            )
        })

        it('keeps a UTF-8 character split across stream chunks', async () => {
            const msg = Buffer.from('Subject: x\r\n\r\nprice €5\r\n')
            const cut = msg.indexOf('€') + 1
            assert.equal(
                await queued_bytes(Readable.from([msg.subarray(0, cut), msg.subarray(cut)])),
                'Subject: x\r\n\r\nprice €5\r\n',
            )
        })

        it('keeps 8-bit bytes that are not UTF-8', async () => {
            const msg = Buffer.from('Subject: x\r\n\r\ncaf\xe9\r\n', 'latin1')
            assert.deepEqual(await queued_raw(Readable.from([msg])), msg)
        })

        it('keeps a surrogate pair split across string chunks', async () => {
            assert.equal(
                await queued_bytes(Readable.from(['Subject: x\r\n\r\n\uD83D', '\uDE00\r\n'])),
                'Subject: x\r\n\r\n\u{1F600}\r\n',
            )
        })

        it('keeps byte order when a Buffer chunk follows a split surrogate', async () => {
            assert.equal(
                await queued_bytes(Readable.from(['Subject: x\r\n\r\nhead\uD83D', Buffer.from('X\r\n')])),
                'Subject: x\r\n\r\nhead\uFFFDX\r\n',
            )
        })

        it('holds a split surrogate across an empty chunk', async () => {
            assert.equal(
                await queued_bytes(Readable.from(['Subject: x\r\n\r\n\uD83D', Buffer.alloc(0), '\uDE00\r\n'])),
                'Subject: x\r\n\r\n\u{1F600}\r\n',
            )
        })

        it('reads a stream of strings', async () => {
            assert.equal(
                await queued_bytes(Readable.from(['Subject: x\r\n\r\n', '.one\r\n'])),
                'Subject: x\r\n\r\n..one\r\n',
            )
        })
    })

    describe('timer_queue', () => {
        let ob_timer_queue

        beforeEach(() => {
            process.env.HARAKA_TEST_DIR = path.resolve('test')
            ob_timer_queue = new TimerQueue(500)
        })

        afterEach(() => {
            delete process.env.HARAKA_TEST_DIR
            ob_timer_queue.shutdown()
        })

        it('has initial length of 0', () => {
            assert.equal(ob_timer_queue.length(), 0)
        })

        it('can add items', () => {
            ob_timer_queue.add('1', 1000)
            ob_timer_queue.add('2', 2000)
            assert.equal(ob_timer_queue.length(), 2)
        })

        it('can drain items', () => {
            ob_timer_queue.add('1', 1000)
            ob_timer_queue.add('2', 2000)
            ob_timer_queue.drain()
            assert.equal(ob_timer_queue.length(), 0)
        })

        it('can discard items by id', () => {
            ob_timer_queue.add('1', 1000)
            ob_timer_queue.add('2', 2000)
            ob_timer_queue.discard('2')
            assert.equal(ob_timer_queue.length(), 1)
            assert.equal(ob_timer_queue.queue[0].id, '1')
        })
    })
})
