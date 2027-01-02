import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'

import config from '@haraka/config'
import ResultStore from '@haraka/results'
import logger from '../logger.js'
import transaction from '../transaction.js'

const t = {}

// ── Helpers ───────────────────────────────────────────────────────────────────

const endData = (txn) => txn.end_data()
const getData = (stream) => stream.get_data()

// Serialise message_stream to a backend exactly as smtp_client.start_data() does.
const relayBytes = (txn) =>
    new Promise((resolve) => {
        const chunks = []
        const sink = new Writable({
            write(c, e, cb) {
                chunks.push(c)
                cb()
            },
        })
        sink.on('finish', () => resolve(Buffer.concat(chunks).toString('binary')))
        txn.message_stream.pipe(sink, { dot_stuffed: false, ending_dot: true, end: true })
    })

const setUp = () => {
    t.transaction = transaction.createTransaction(undefined, config.get('smtp.ini'))
}

function addLines(txn, lines) {
    for (const line of lines) txn.add_data(line)
}

function write_file_data_to_transaction(test_transaction, filename) {
    const specimen = fs.readFileSync(filename, 'utf8')
    const matcher = /[^\n]*([\n]|$)/g
    let line
    do {
        line = matcher.exec(specimen)
        if (line[0] === '') break
        test_transaction.add_data(line[0])
    } while (line[0] !== '')
    return endData(test_transaction)
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('transaction', () => {
    beforeEach(setUp)

    // GHSA-rp4q-8m6x-c43c: a '.' line dot-stuffed as '..\r\n' inside the header
    // section must not reach the backend as a bare end-of-DATA terminator.
    describe('SMTP transaction-injection (dot-stuffing on relay)', () => {
        // split on bare LF too: a '\n.\n' is the smuggling differential itself
        const countTerminators = (wire) => wire.split(/\r?\n/).filter((l) => l === '.').length

        const feed = async (lines) => {
            for (const l of lines) t.transaction.add_data(Buffer.from(l, 'binary'))
            await endData(t.transaction)
            return relayBytes(t.transaction)
        }

        it('drops a dot-stuffed lone dot in the header section', async () => {
            const wire = await feed([
                'From: a@b.com\r\n',
                'Subject: x\r\n',
                '..\r\n',
                'To: c@d.com\r\n',
                '\r\n',
                'body\r\n',
            ])
            assert.equal(countTerminators(wire), 1, 'only the real end-of-DATA terminator')
            assert.match(wire, /Subject: x\r\nTo: c@d\.com/, 'the smuggled header line is removed entirely')
        })

        it('re-stuffs a dot-stuffed lone dot in the body section', async () => {
            const wire = await feed(['From: a@b.com\r\n', '\r\n', 'body\r\n', '..\r\n', 'more\r\n'])
            assert.equal(countTerminators(wire), 1)
        })

        // no header/body separator: end_data() reclassifies the stored, de-stuffed
        // header line as body, so it must be re-stuffed on the way to the stream
        it('re-stuffs a dot-stuffed lone dot when the header/body separator is missing', async () => {
            const wire = await feed(['From: a@b.com\r\n', '..\r\n', 'more\r\n'])
            assert.equal(countTerminators(wire), 1, 'only the real end-of-DATA terminator')
            assert.match(wire, /\r\n\.\.\r\n/, 'recovered body line keeps its wire-form stuffing')
            assert.ok(!/[^\r]\n/.test(wire), 'recovered body lines are CRLF, never bare LF')
        })

        it('preserves a legitimately dot-stuffed header on relay', async () => {
            const wire = await feed(['From: a@b.com\r\n', '..leading: v\r\n', '\r\n', 'body\r\n'])
            assert.match(wire, /\r\n\.\.leading: v\r\n/)
            assert.equal(countTerminators(wire), 1)
        })
    })

    describe('createTransaction', () => {
        it('generates a UUID when none is provided', () => {
            const txn = transaction.createTransaction()
            assert.ok(txn.uuid, 'uuid is set')
            assert.match(txn.uuid, /^[0-9A-F-]+$/i, 'uuid looks like a UUID')
        })

        it('uses the provided UUID', () => {
            const txn = transaction.createTransaction('TEST-UUID')
            assert.equal(txn.uuid, 'TEST-UUID')
        })

        it('initialises header_pos to 0', () => {
            assert.equal(t.transaction.header_pos, 0)
        })

        it('initialises found_hb_sep to false', () => {
            assert.equal(t.transaction.found_hb_sep, false)
        })
    })

    it("logs the parser's messages with the transaction's uuid", (ctx) => {
        ctx.mock.property(logger, 'loglevel', logger.levels.NOTICE)
        const log = ctx.mock.method(logger, 'log', () => {})
        const txn = transaction.createTransaction('ABC.1', config.get('smtp.ini'))
        txn.parse_body = true
        addLines(txn, ['not a header\n', 'X: y\n', 'Content-Type: multipart/mixed\n', '\n', 'text\n'])
        endData(txn)
        const lines = log.mock.calls.map((call) => call.arguments[1])
        assert.equal(lines.length, 2)
        assert.match(lines[0], /\[ABC\.1\] \[email-message\] Header did not look right/)
        assert.match(lines[1], /\[ABC\.1\] \[email-message\] Multipart message without boundary/)
    })

    describe('add_body_filter', () => {
        it('filter callback receives correct content-type, encoding, and body', async () => {
            let called = false
            t.transaction.add_body_filter('text/plain', (ct, enc, buf) => {
                assert.ok(ct.startsWith('text/plain'), 'correct content-type')
                assert.match(enc, /utf-?8/i, 'correct encoding')
                assert.equal(buf.toString().trim(), 'Text part', 'correct body text')
                called = true
            })
            addLines(t.transaction, [
                'Content-Type: multipart/alternative; boundary=abcd\n',
                '\n',
                '--abcd\n',
                'Content-Type: text/plain\n',
                '\n',
                'Text part\n',
                '--abcd\n',
                'Content-Type: text/html\n',
                '\n',
                '<p>HTML part</p>\n',
                '--abcd--\n',
            ])
            await endData(t.transaction)
            await getData(t.transaction.message_stream)
            assert.ok(called, 'filter was called')
        })

        // Issue #2290: add_body_filter called after ensure_body() has already run must still apply.
        it('filter applied when added after body already initialised', async () => {
            t.transaction.attachment_hooks(() => {})
            t.transaction.add_data('Content-Type: text/plain\n')
            t.transaction.add_data('\n')

            let filter_called = false
            t.transaction.add_body_filter('text/plain', (ct, enc, buf) => {
                filter_called = true
                return buf
            })

            t.transaction.add_data('Hello\n')
            await endData(t.transaction)
            await getData(t.transaction.message_stream)
            assert.ok(filter_called, 'filter called even when added after body init')
        })

        it('filter added after body init can transform content', async () => {
            t.transaction.attachment_hooks(() => {})
            t.transaction.add_data('Content-Type: text/plain\n')
            t.transaction.add_data('\n')

            t.transaction.add_body_filter('text/plain', (ct, enc, buf) => {
                return Buffer.from(buf.toString().replace('Hello', 'World'))
            })

            t.transaction.add_data('Hello\n')
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(body.toString().includes('World'), 'filter transformed content')
            assert.ok(!body.toString().includes('Hello'), 'original content was replaced')
        })

        it('filter with regex ct_match fires on matching part', async () => {
            let matched_ct = null
            t.transaction.add_body_filter(/^text\//, (ct, enc, buf) => {
                matched_ct = ct
                return buf
            })
            addLines(t.transaction, [
                'Content-Type: multipart/alternative; boundary=X\n',
                '\n',
                '--X\n',
                'Content-Type: text/plain\n',
                '\n',
                'Plain\n',
                '--X--\n',
            ])
            await endData(t.transaction)
            await getData(t.transaction.message_stream)
            assert.ok(matched_ct && matched_ct.startsWith('text/'), 'regex matched content-type')
        })
    })

    describe('attachment_hooks', () => {
        it('sets parse_body to true', () => {
            assert.equal(t.transaction.parse_body, false)
            t.transaction.attachment_hooks(() => {})
            assert.equal(t.transaction.parse_body, true)
        })

        it('attachment_hooks before set_banner and add_body_filter all cooperate', async () => {
            t.transaction.attachment_hooks(() => {})
            t.transaction.set_banner('banner')
            let filter_called = false
            t.transaction.add_body_filter('', () => {
                filter_called = true
            })
            addLines(t.transaction, ['Content-Type: text/plain\n', '\n', 'Some text\n'])
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(/banner$/.test(body.toString().trim()), 'banner applied')
            assert.ok(filter_called, 'body filter called')
        })
    })

    describe('set_banner', () => {
        it('appends text banner to plain-text body', async () => {
            t.transaction.set_banner('TEXT_BANNER', 'HTML_BANNER')
            addLines(t.transaction, ['Content-Type: text/plain\n', '\n', 'Hello\n'])
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(body.toString().includes('TEXT_BANNER'), 'text banner present')
        })

        it('appends banners in nested MIME structure', async () => {
            t.transaction.set_banner('TEXT_BANNER', 'HTML_BANNER')
            addLines(t.transaction, [
                'Content-Type: multipart/mixed; boundary="TOP_LEVEL"\r\n',
                '\r\n',
                '--TOP_LEVEL\r\n',
                'Content-Type: multipart/alternative; boundary="INNER_LEVEL"\r\n',
                '\r\n',
                '--INNER_LEVEL\r\n',
                'Content-Type: text/plain; charset=us-ascii\r\n',
                '\r\n',
                'Hello, this is a text part\r\n',
                '--INNER_LEVEL\r\n',
                'Content-Type: text/html; charset=us-ascii\r\n',
                '\r\n',
                '<p>This is an html part</p>\r\n',
                '--INNER_LEVEL--\r\n',
                '--TOP_LEVEL--\r\n',
            ])
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            const str = body.toString()
            assert.ok(/Hello, this is a text part/.test(str), 'text part present')
            assert.ok(/This is an html part/.test(str), 'html part present')
            assert.ok(/TEXT_BANNER/.test(str), 'text banner present')
            assert.ok(/HTML_BANNER/.test(str), 'html banner present')
        })
    })

    describe('encoding', () => {
        // connection.js sets binary after HELO
        for (const encoding of ['utf8', 'binary']) {
            it(`relays a UTF-8 header unchanged when encoding=${encoding}`, async () => {
                t.transaction.encoding = encoding
                const lines = ['Subject: Málaga\r\n', '\r\n', 'Málaga\r\n']
                addLines(
                    t.transaction,
                    lines.map((line) => Buffer.from(line)),
                )
                await endData(t.transaction)
                assert.equal(t.transaction.header.get('Subject'), 'Málaga\n')
                // rewrites the headers
                t.transaction.add_leading_header('Received', 'x')
                const wire = Buffer.from(await relayBytes(t.transaction), 'binary').toString()
                assert.equal(wire, 'Received: x\r\nSubject: Málaga\r\n\r\nMálaga\r\n.\r\n')
            })
        }

        it('reads a header that is not UTF-8 as binary when encoding=binary', async () => {
            t.transaction.encoding = 'binary'
            addLines(t.transaction, [Buffer.from('Subject: Málaga\r\n', 'latin1'), Buffer.from('\r\n')])
            await endData(t.transaction)
            assert.equal(t.transaction.header.get('Subject'), 'Málaga\n')
        })

        it('correct output when content is non-utf8 (#2176)', async () => {
            // Czech panagram in ISO-8859-2
            const message = Buffer.from([
                0x50, 0xf8, 0xed, 0x6c, 0x69, 0xb9, 0x20, 0xbe, 0x6c, 0x75, 0xbb, 0x6f, 0x76, 0xe8, 0x6b, 0xfd, 0x20,
                0x6b, 0xf9, 0xf2, 0xfa, 0xec, 0x6c, 0x20, 0xef, 0xe2, 0x62, 0x65, 0x6c, 0x73, 0x6b, 0xe9, 0x20, 0xf3,
                0x64, 0x79, 0x2e,
            ])
            t.transaction.parse_body = true
            t.transaction.attachment_hooks(() => {})
            addLines(t.transaction, [
                Buffer.from('Content-Type: text/plain; charset=iso-8859-2; format=flowed\n'),
                '\n',
                Buffer.from([...message, 0x0a]),
            ])
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(body.includes(message), 'ISO-8859-2 content not damaged')
        })

        it('no munging of bytes when not parsing body', async () => {
            // Same Czech panagram — verifies raw pass-through
            const message = Buffer.from([
                0x50, 0xf8, 0xed, 0x6c, 0x69, 0xb9, 0x20, 0xbe, 0x6c, 0x75, 0xbb, 0x6f, 0x76, 0xe8, 0x6b, 0xfd, 0x20,
                0x6b, 0xf9, 0xf2, 0xfa, 0xec, 0x6c, 0x20, 0xef, 0xe2, 0x62, 0x65, 0x6c, 0x73, 0x6b, 0xe9, 0x20, 0xf3,
                0x64, 0x79, 0x2e, 0x0a,
            ])
            addLines(t.transaction, ['Content-Type: text/plain; charset=iso-8859-2; format=flowed\n', '\n', message])
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(body.includes(message), 'raw bytes not damaged')
        })

        it('add_data auto-converts string input to Buffer', async () => {
            // The code path for string input (should never happen but is defensive)
            t.transaction.add_data('Subject: string-input\n')
            t.transaction.add_data('\n')
            t.transaction.add_data('body\n')
            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(body.toString().includes('string-input'), 'string input was processed')
        })
    })

    describe('base64 handling', () => {
        it('varied fold-lengths preserve data integrity', async () => {
            const parsed = {}
            const pendingStreams = []
            t.transaction.parse_body = true
            t.transaction.attachment_hooks((ct, filename, body, stream) => {
                pendingStreams.push(
                    new Promise((resolve) => {
                        let buf = Buffer.alloc(0)
                        stream.on('data', (d) => {
                            buf = Buffer.concat([buf, d])
                        })
                        stream.on('end', () => {
                            parsed[filename] = buf
                            resolve()
                        })
                    }),
                )
            })

            const specimen = path.join(import.meta.dirname, 'mail_specimen', 'varied-fold-lengths-preserve-data.txt')
            await write_file_data_to_transaction(t.transaction, specimen)
            await Promise.all(pendingStreams)

            assert.equal(t.transaction.body.children.length, 6)

            let first = null
            for (const name in parsed) {
                first = first || parsed[name]
                assert.ok(first.equals(parsed[name]), `buffer for '${name}' matches the others`)
            }
        })

        it('base64 root HTML decodes correct byte count', async () => {
            t.transaction.parse_body = true
            const specimen = path.join(import.meta.dirname, 'mail_specimen', 'base64-root-part.txt')
            await write_file_data_to_transaction(t.transaction, specimen)
            assert.equal(t.transaction.body.bodytext.length, 425)
        })
    })

    describe('boundary marker corruption (#2244)', () => {
        it('boundary marker is intact after large folded To header', async () => {
            let buf = ''
            t.transaction.add_data('Content-Type: multipart/alternative; boundary=abcd\r\n')
            buf += 'Content-Type: multipart/alternative; boundary=abcd\r\n'
            t.transaction.add_data(
                'To: "User1_firstname_middlename_lastname" <user1_firstname_middlename_lastname@test.com>,\r\n',
            )
            buf += 'To: "User1_firstname_middlename_lastname" <user1_firstname_middlename_lastname@test.com>,\r\n'

            // Add enough continuation lines to exceed 64 KB
            for (let i = 0; i < 725; i++) {
                const line = ` "User${i}_fn_mn_ln" <user${i}_fn_mn_ln@test.com>,\r\n`
                t.transaction.add_data(line)
                buf += line
            }
            const last = ' "Final_User_fn_mn_ln" <final_user_fn_mn_ln@test.com>\r\n'
            t.transaction.add_data(last)
            buf += last
            t.transaction.add_data('Message-ID: <Boundary_Marker_Test>\r\n')
            buf += 'Message-ID: <Boundary_Marker_Test>\r\n'
            t.transaction.add_data('MIME-Version: 1.0\r\n')
            buf += 'MIME-Version: 1.0\r\n'
            t.transaction.add_data('Date: Wed, 1 Jun 2022 16:44:39 +0530\r\n')
            buf += 'Date: Wed, 1 Jun 2022 16:44:39 +0530\r\n'
            t.transaction.add_data('\r\n')
            buf += '\r\n'
            t.transaction.add_data('--abcd\r\n')
            buf += '--abcd\r\n'

            const rest = [
                'Content-Type: text/plain\r\n',
                '\r\n',
                'Text part\r\n',
                '--abcd\r\n',
                'Content-Type: text/html\r\n',
                '\r\n',
                '<p>HTML part</p>\r\n',
                '--abcd--\r\n',
            ]
            for (const line of rest) {
                t.transaction.add_data(line)
                buf += line
            }

            await endData(t.transaction)
            const body = await getData(t.transaction.message_stream)
            assert.ok(body.includes(Buffer.from(buf)), 'message not damaged')
        })
    })

    describe('remove_final_cr', () => {
        const cases = [
            { desc: 'empty buffer', input: '', expected: '' },
            { desc: 'single byte', input: 'a', expected: 'a' },
            { desc: 'CRLF ending stripped to LF', input: 'hello\r\n', expected: 'hello\n' },
            { desc: 'LF-only ending unchanged', input: 'hello\n', expected: 'hello\n' },
            { desc: 'no newline unchanged', input: 'hello', expected: 'hello' },
            { desc: 'string input', input: 'hello\r\n', expected: 'hello\n' },
        ]

        for (const { desc, input, expected } of cases) {
            it(desc, () => {
                const result = t.transaction.remove_final_cr(Buffer.from(input))
                assert.equal(result.toString(), expected)
            })
        }
    })

    describe('add_dot_stuffing_and_ensure_crlf_newlines', () => {
        const cases = [
            { desc: 'empty string', input: '', expected: '' },
            { desc: 'no dots or newlines', input: 'hello world', expected: 'hello world' },
            { desc: 'bare LF becomes CRLF', input: 'hello\n', expected: 'hello\r\n' },
            { desc: 'CRLF preserved', input: 'hello\r\n', expected: 'hello\r\n' },
            { desc: 'leading dot stuffed', input: '.hello\n', expected: '..hello\r\n' },
            { desc: 'mid-line dot not stuffed', input: 'hel.lo\n', expected: 'hel.lo\r\n' },
            { desc: 'multi-line with leading dots', input: 'a\n.b\n', expected: 'a\r\n..b\r\n' },
            { desc: 'dot after CRLF stuffed', input: 'a\r\n.b\n', expected: 'a\r\n..b\r\n' },
        ]

        for (const { desc, input, expected } of cases) {
            it(desc, () => {
                const result = t.transaction.add_dot_stuffing_and_ensure_crlf_newlines(Buffer.from(input))
                assert.equal(result.toString(), expected)
            })
        }
    })

    describe('header manipulation (post-data)', () => {
        it('add_header appends a header', async () => {
            addLines(t.transaction, ['Subject: original\n', '\n', 'body\n'])
            await endData(t.transaction)
            t.transaction.add_header('X-Test', 'added')
            assert.deepEqual(t.transaction.header.get_all('X-Test'), ['added'])
        })

        it('add_leading_header prepends a header', async () => {
            addLines(t.transaction, ['Subject: original\n', '\n', 'body\n'])
            await endData(t.transaction)
            t.transaction.add_leading_header('X-Lead', 'first')
            assert.deepEqual(t.transaction.header.get_all('X-Lead'), ['first'])
        })

        it('remove_header removes a header', async () => {
            addLines(t.transaction, ['X-Remove: gone\n', '\n', 'body\n'])
            await endData(t.transaction)
            t.transaction.remove_header('X-Remove')
            assert.equal(t.transaction.header.get_all('X-Remove').length, 0)
        })

        it('add_header appears in message stream output', async () => {
            addLines(t.transaction, ['Subject: original\n', '\n', 'body\n'])
            await endData(t.transaction)
            t.transaction.add_header('X-Added', 'yes')
            const output = (await getData(t.transaction.message_stream)).toString()
            assert.ok(output.includes('X-Added: yes'), 'added header in output')
        })

        it('remove_header absent from message stream output', async () => {
            // Keep Subject so header_list stays non-empty after removal; the
            // ctor-headers path then replaces raw headers, omitting X-Remove.
            addLines(t.transaction, ['Subject: Keep\n', 'X-Remove: gone\n', '\n', 'body\n'])
            await endData(t.transaction)
            t.transaction.remove_header('X-Remove')
            const output = (await getData(t.transaction.message_stream)).toString()
            assert.ok(output.includes('Subject: Keep'), 'non-removed header present')
            assert.ok(!output.includes('X-Remove'), 'removed header not in output')
        })

        it('folded continuation headers are merged into header_list', async () => {
            addLines(t.transaction, [
                'Subject: This is a very long\n',
                ' subject line\n',
                'From: foo@example.com\n',
                '\n',
                'body\n',
            ])
            await endData(t.transaction)
            assert.ok(t.transaction.header.get('Subject').includes('long'), 'folded subject parsed')
            assert.ok(t.transaction.header.get('From').includes('foo@example.com'), 'From parsed')
        })
    })

    describe('pre-data header modifications (e.g. hook_mail / hook_rcpt)', () => {
        it('add_header before data preserves all email headers', async () => {
            // Simulates record_envelope_addresses which calls add_header in hook_mail/hook_rcpt
            // before DATA is received. Must not corrupt header_pos.
            t.transaction.add_header('X-Envelope-From', 'sender@example.com')
            t.transaction.add_header('X-Envelope-To', 'rcpt@example.com')

            addLines(t.transaction, ['Subject: Test\r\n', 'From: sender@example.com\r\n', '\r\n', 'Body line 1\r\n'])
            await endData(t.transaction)

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('Subject: Test'), 'Subject preserved')
            assert.ok(str.includes('From: sender@example.com'), 'From preserved')
            assert.ok(str.includes('X-Envelope-From: sender@example.com'), 'pre-data header present')
            assert.ok(str.includes('X-Envelope-To: rcpt@example.com'), 'pre-data header present')
            assert.ok(str.includes('Body line 1'), 'body present')
        })

        it('add_leading_header before data does not corrupt header_pos', async () => {
            t.transaction.add_leading_header('X-Early', 'value')

            addLines(t.transaction, ['Subject: Check\r\n', '\r\n', 'body\r\n'])
            await endData(t.transaction)

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('Subject: Check'), 'Subject preserved after add_leading_header')
            assert.ok(str.includes('X-Early: value'), 'pre-data leading header present')
        })

        it('remove_header before data does not corrupt header_pos', async () => {
            // Calling remove_header before data arrives should be a no-op for header_pos
            t.transaction.remove_header('X-Nonexistent')

            addLines(t.transaction, ['Subject: Check\r\n', '\r\n', 'body\r\n'])
            await endData(t.transaction)

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('Subject: Check'), 'Subject preserved after pre-data remove_header')
        })
    })

    describe('late header additions (post end_data)', () => {
        it('late add_header to busted email appears before body', async () => {
            addLines(t.transaction, ['Subject: Test\r\n', 'From: user@example.com\r\n', 'Body line 1\r\n'])
            await endData(t.transaction)
            t.transaction.add_header('X-Late', 'true')

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('X-Late: true'), 'late header present')
            assert.ok(str.indexOf('X-Late: true') < str.indexOf('Body line 1'), 'late header before body')
        })

        it('late add_header to clean email appears before body', async () => {
            addLines(t.transaction, ['Subject: Clean\r\n', '\r\n', 'Body line 1\r\n'])
            await endData(t.transaction)
            t.transaction.add_header('X-Late', 'true')

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('X-Late: true'), 'late header present')
            assert.ok(str.indexOf('X-Late: true') < str.indexOf('Body line 1'), 'late header before body')
        })
    })

    describe('incr_mime_count', () => {
        it('increments mime_part_count', () => {
            assert.equal(t.transaction.mime_part_count, 0)
            t.transaction.incr_mime_count()
            assert.equal(t.transaction.mime_part_count, 1)
            t.transaction.incr_mime_count()
            assert.equal(t.transaction.mime_part_count, 2)
        })
    })

    describe('end_data', () => {
        it('resolves once the message is stored', async () => {
            addLines(t.transaction, ['Subject: test\r\n', '\r\n', 'body\r\n'])
            await endData(t.transaction)
            assert.match((await t.transaction.message_stream.get_data()).toString(), /^Subject: test\r\n\r\nbody\r\n$/)
        })

        it('rejects when the spool write fails', async () => {
            t.transaction.message_stream.add_line_end = () => Promise.reject(new Error('ENOSPC'))
            await assert.rejects(t.transaction.end_data(), /ENOSPC/)
        })

        for (const parse_body of [false, true]) {
            it(`keeps the body of a message that starts with a blank line, parse_body=${parse_body}`, async () => {
                t.transaction.parse_body = parse_body
                addLines(t.transaction, ['\r\n', 'To: you\r\n', '\r\n', 'bye\r\n'])
                await endData(t.transaction)
                t.transaction.add_header('X-Late', 'yes')
                assert.equal(t.transaction.header.get('To'), '')
                assert.equal(
                    (await getData(t.transaction.message_stream)).toString(),
                    'X-Late: yes\r\n\r\nTo: you\r\n\r\nbye\r\n',
                )
                if (parse_body) assert.equal(t.transaction.body.bodytext, 'To: you\n\nbye\n')
            })
        }

        it('refuses a callback', async () => {
            await assert.rejects(
                t.transaction.end_data(() => {}),
                TypeError,
            )
        })
    })

    describe('discard_data', () => {
        it('end_data resolves when discard_data is true', async () => {
            t.transaction.discard_data = true
            addLines(t.transaction, ['Subject: test\n', '\n', 'body\n'])
            await endData(t.transaction)
        })

        it('discard_data with broken email (no separator) resolves', async () => {
            t.transaction.discard_data = true
            addLines(t.transaction, ['Subject: test\n', 'From: a@b.com\n', 'Body\n'])
            await endData(t.transaction)
        })
    })

    describe('mime_defect', () => {
        it('records each defect in txn.results under mime', () => {
            t.transaction.results = new ResultStore({})
            t.transaction.ensure_body()
            t.transaction.body.emit('mime_defect', 'ambiguous_params(content-type)')
            t.transaction.body.emit('mime_defect', 'no_boundary')
            assert.deepEqual(t.transaction.results.get('mime').fail, ['ambiguous_params(content-type)', 'no_boundary'])
        })

        it('records a repeated defect once', () => {
            t.transaction.results = new ResultStore({})
            t.transaction.ensure_body()
            for (let i = 0; i < 1000; i++) t.transaction.body.emit('mime_defect', 'repeated(content-type)')
            assert.deepEqual(t.transaction.results.get('mime').fail, ['repeated(content-type)'])
        })

        it('records defects that @haraka/email-message emits while parsing', async () => {
            t.transaction.results = new ResultStore({})
            t.transaction.parse_body = true
            addLines(t.transaction, [
                'Content-Type: multipart/mixed; boundary=b\r\n',
                '\r\n',
                '--b\r\n',
                'Content-Type: text/plain\r\n',
                'Content-Type: text/html\r\n',
                '\r\n',
                'x\r\n',
                '--b--\r\n',
            ])
            await endData(t.transaction)
            assert.deepEqual(t.transaction.results.get('mime').fail, ['repeated(content-type)'])
        })
    })

    describe('busted email (no header/body separator)', () => {
        it('headers and body are extracted when separator is missing', async () => {
            addLines(t.transaction, ['Subject: test\n', 'From: a@b.com\n', 'Body line 1\n'])
            await endData(t.transaction)

            assert.equal(t.transaction.header.get('Subject').trim(), 'test')
            assert.equal(t.transaction.header.get('From').trim(), 'a@b.com')

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('Subject: test'), 'Subject in output')
            assert.ok(str.includes('Body line 1'), 'Body in output')
        })

        const obsHeaderLines = ['Subject: test\r\n', 'X-Obs : yes\r\n', 'Body line 1\r\n']

        it('without postel, a header with WSP before the colon starts the body', async () => {
            addLines(t.transaction, obsHeaderLines)
            await endData(t.transaction)

            assert.deepEqual(t.transaction.header.header_list, ['Subject: test\n'])
            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.indexOf('\r\n\r\n') < str.indexOf('X-Obs : yes'), JSON.stringify(str))
        })

        it('with postel, a header with WSP before the colon stays in the headers', async () => {
            t.transaction.cfg = { ...t.transaction.cfg, main: { ...t.transaction.cfg.main, postel: true } }
            addLines(t.transaction, obsHeaderLines)
            await endData(t.transaction)

            assert.deepEqual(t.transaction.header.header_list, ['Subject: test\n', 'X-Obs : yes\n'])
            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.indexOf('X-Obs : yes') < str.indexOf('\r\n\r\n'), JSON.stringify(str))
        })

        it('sends the body once, filtered', async () => {
            t.transaction.add_body_filter('text/plain', (ct, enc, buf) => Buffer.from(buf.toString().toUpperCase()))
            addLines(t.transaction, ['Subject: s\r\n', 'body\r\n'])
            await endData(t.transaction)
            assert.equal(await relayBytes(t.transaction), 'Subject: s\r\n\r\nBODY\r\n.\r\n')
        })

        it('sends the body once, with a banner', async () => {
            t.transaction.set_banner('banner')
            addLines(t.transaction, ['Subject: s\r\n', 'body\r\n'])
            await endData(t.transaction)
            const wire = await relayBytes(t.transaction)
            assert.equal(wire.split('body').length - 1, 1, wire)
            assert.match(wire, /banner/)
        })

        it('late add_header to busted email ends up before body in output', async () => {
            addLines(t.transaction, ['Subject: Test\r\n', 'From: user@example.com\r\n', 'Body line 1\r\n'])
            await endData(t.transaction)
            t.transaction.add_header('X-Late', 'true')

            const str = (await getData(t.transaction.message_stream)).toString()
            assert.ok(str.includes('X-Late: true'), 'late header present')
            assert.ok(str.indexOf('X-Late: true') < str.indexOf('Body line 1'), 'late header before body')
        })
    })

    describe('body text before the first blank line', () => {
        const parse = async (lines) => {
            t.transaction.parse_body = true
            addLines(t.transaction, lines)
            await endData(t.transaction)
            return relayBytes(t.transaction)
        }

        it('is body, for plugins and for the recipient', async () => {
            const text = [
                'see http://example.com/\r\n',
                'Note: http://example.net/\r\n',
                '..dot\r\n',
                '\r\n',
                'more\r\n',
            ]
            const wire = await parse(['Subject: s\r\n', 'X-A: b\r\n', ...text])
            assert.equal(
                t.transaction.body.bodytext,
                'see http://example.com/\nNote: http://example.net/\n.dot\n\nmore\n',
            )
            assert.deepEqual(t.transaction.header.header_list, ['Subject: s\n', 'X-A: b\n'])
            assert.equal(wire, `Subject: s\r\nX-A: b\r\n\r\n${text.join('')}.\r\n`)
        })

        for (const encoding of ['utf8', 'binary']) {
            for (const end of ['\r\n', '']) {
                it(`keeps its bytes: ${encoding}, ${end ? 'with' : 'without'} a blank line after it`, async () => {
                    t.transaction.encoding = encoding
                    const text = ['latin1 \xe9\r\n', 'utf-8 \xc3\xa9\r\n']
                    const wire = await parse(
                        ['Subject: s\r\n', ...text.map((l) => Buffer.from(l, 'latin1')), end].filter(Boolean),
                    )
                    assert.equal(wire, `Subject: s\r\n\r\n${text.join('')}${end}.\r\n`)
                })
            }
        }

        for (const end of [['\r\n', 'more\r\n'], []]) {
            it(`can start with a URL, ${end.length ? 'with' : 'without'} a blank line after it`, async () => {
                const wire = await parse(['Subject: s\r\n', 'https://example.com/\r\n', ...end])
                assert.match(t.transaction.body.bodytext, /^https:\/\/example\.com\/\n/)
                assert.equal(wire, `Subject: s\r\n\r\nhttps://example.com/\r\n${end.join('')}.\r\n`)
            })
        }

        for (const end of [['\r\n', 'more\r\n'], []]) {
            it(`is sent once without any headers, ${end.length ? 'with' : 'without'} a blank line after it`, async () => {
                const wire = await parse(['text\r\n', ...end])
                assert.equal(t.transaction.body.bodytext, ['text\n', ...end].join('').replaceAll('\r\n', '\n'))
                assert.equal(wire, `\r\ntext\r\n${end.join('')}.\r\n`)
            })

            it(`is kept past max_lines, ${end.length ? 'with' : 'without'} a blank line after it`, async () => {
                t.transaction.cfg = { ...t.transaction.cfg, headers: { max_lines: 2 } }
                const text = ['one\r\n', 'two\r\n', 'three\r\n', ...end].join('')
                const wire = await parse(['Subject: s\r\n', 'one\r\n', 'two\r\n', 'three\r\n', ...end])
                assert.equal(t.transaction.body.bodytext, text.replaceAll('\r\n', '\n'))
                assert.equal(wire, `Subject: s\r\n\r\n${text}.\r\n`)
            })
        }

        it('stays in the headers if more than max_lines headers precede it', async () => {
            t.transaction.cfg = { ...t.transaction.cfg, headers: { max_lines: 2 } }
            const wire = await parse(['A: 1\r\n', 'B: 2\r\n', 'C: 3\r\n', 'text\r\n', '\r\n', 'more\r\n'])
            assert.equal(wire, 'A: 1\r\nB: 2\r\n\r\nmore\r\n.\r\n')
        })

        it('goes through body filters once', async () => {
            t.transaction.add_body_filter('text/plain', (ct, enc, buf) => Buffer.from(buf.toString().toUpperCase()))
            const wire = await parse(['Subject: s\r\n', 'text\r\n', '\r\n', 'more\r\n'])
            assert.equal(wire, 'Subject: s\r\n\r\nTEXT\r\n\r\nMORE\r\n.\r\n')
        })

        for (const [name, lines] of Object.entries({
            'a stray line between headers': ['Subject: s\r\n', 'stray\r\n', 'Content-Type: text/html\r\n'],
            'a stray line before Authentication-Results': ['stray\r\n', 'Authentication-Results: x; spf=pass\r\n'],
            'a stray line before auto-submitted': ['stray\r\n', 'auto-submitted: auto-replied\r\n'],
            'a stray line before Archived-At': ['stray\r\n', 'Archived-At: <https://example.com/>\r\n'],
            'a stray line before a base64 body, its encoding folded': [
                'Content-Transfer-Encoding:\r\n',
                '\tbase64\r\n',
                'stray\r\n',
            ],
            'a stray line before a base64 body': ['Content-Transfer-Encoding: base64\r\n', 'stray\r\n'],
        })) {
            it(`leaves ${name} in the headers`, async () => {
                const wire = await parse([...lines, '\r\n', 'aGk=\r\n'])
                assert.equal(t.transaction.header.header_list.join(''), lines.join('').replaceAll('\r\n', '\n'))
                assert.equal(wire, [...lines, '\r\n', 'aGk=\r\n', '.\r\n'].join(''))
            })
        }
    })

    describe('header/body separator with doubled CRs', () => {
        const body = ['Para one.\r\r\n', '\r\r\n', 'Para two.\r\r\n', '\r\n', 'Para three.\r\n']

        for (const sep of ['\r\r\n', '\r\r\r\n']) {
            it(`${JSON.stringify(sep)} ends the headers`, async () => {
                addLines(t.transaction, ['Subject: test\r\n', 'To: a@b.com\r\n', sep, ...body])
                assert.equal(t.transaction.found_hb_sep, true)
                await endData(t.transaction)

                assert.equal(t.transaction.header.get('Subject').trim(), 'test')
                assert.equal(t.transaction.header.get_all('Para one.').length, 0)
                assert.equal(t.transaction.header.header_list.length, 2)
            })

            it(`${JSON.stringify(sep)}: late add_header lands before the body, body intact`, async () => {
                addLines(t.transaction, ['Subject: test\r\n', sep, ...body])
                await endData(t.transaction)
                t.transaction.add_header('X-Spam-Tests', 'BAYES_40')

                const str = (await getData(t.transaction.message_stream)).toString()
                assert.ok(
                    str.startsWith('Subject: test\r\nX-Spam-Tests: BAYES_40\r\n\r\nPara one.'),
                    JSON.stringify(str),
                )
                for (const para of ['Para one.', 'Para two.', 'Para three.']) {
                    assert.equal(str.split(para).length - 1, 1, `${para} appears exactly once`)
                }
            })
        }

        it('relays a clean CRLF separator', async () => {
            addLines(t.transaction, ['Subject: test\r\n', '\r\r\n', 'Body\r\n'])
            await endData(t.transaction)
            const wire = await relayBytes(t.transaction)
            assert.equal(wire, 'Subject: test\r\n\r\nBody\r\n.\r\n')
        })

        it('a whitespace-only line is a continuation, not a separator', () => {
            addLines(t.transaction, ['Subject: test\r\n', ' \r\n', 'To: a@b.com\r\n'])
            assert.equal(t.transaction.found_hb_sep, false)
        })

        it('a lone CR without LF is not a separator', () => {
            addLines(t.transaction, ['Subject: test\r\n', '\r'])
            assert.equal(t.transaction.found_hb_sep, false)
        })
    })

    describe('parse_body enabled after separator', () => {
        it('does not throw when parse_body set true after separator seen', async () => {
            t.transaction.add_data('Subject: test\n')
            t.transaction.add_data('\n')
            t.transaction.parse_body = true
            assert.doesNotThrow(() => t.transaction.add_data('body line\n'))
            await endData(t.transaction)
            assert.ok(t.transaction.body, 'body was lazily created')
        })
    })
})
