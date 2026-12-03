'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { Readable } = require('node:stream')

const { Address } = require('@haraka/email-address')
const config = require('haraka-config')
const { Header } = require('haraka-email-message')
const libqp = require('libqp')

// Load outbound/index FIRST to avoid the circular-dependency boot-order issue.
const outbound = require('../../outbound')
const TODOItem = require('../../outbound/todo')
const obc = require('../../outbound/config')

const util_hmailitem = require('../fixtures/util_hmailitem')

obc.cfg.pool_concurrency_max = 0

const outbound_context = { TODOItem, exports: outbound }

// gitignored, so it does not exist on a clean checkout
const queue_dir = path.resolve(__dirname, '../test-queue')

const ensureQueueDir = () => fs.promises.mkdir(queue_dir, { recursive: true })

const cleanQueueDir = async () => {
    if (!fs.existsSync(queue_dir)) return
    for (const file of fs.readdirSync(queue_dir)) {
        const full = path.resolve(queue_dir, file)
        if (fs.lstatSync(full).isDirectory()) throw new Error(`unexpected subdirectory: ${full}`)
        fs.unlinkSync(full)
    }
}

const mockHMailItem = () =>
    new Promise((resolve, reject) => {
        util_hmailitem.newMockHMailItem(outbound_context, reject, {}, resolve)
    })

const bounceFor = async (header_lines, reason = 'test reason') => {
    const hmail = await mockHMailItem()
    const header = new Header()
    header.parse(header_lines)
    return new Promise((resolve, reject) => {
        hmail.populate_bounce_message_with_headers(
            new Address('<>'),
            new Address('sender@example.com'),
            reason,
            header,
            (err, lines) => (err ? reject(err) : resolve(lines.join(''))),
        )
    })
}

const partHeaders = (bounce, type) => {
    const match = bounce.match(new RegExp(`^Content-Type: ${type};[^]*?\\r\\n\\r\\n`, 'm'))
    assert.ok(match, `${type} part present`)
    return match[0]
}

const partBody = (bounce, type) => {
    const headers = partHeaders(bounce, type)
    const start = bounce.indexOf(headers) + headers.length
    return bounce.slice(start, bounce.indexOf('\r\n--', start))
}

const isSevenBit = (string) => [...string].every((char) => char.charCodeAt(0) < 128)

describe('bounce message charset', () => {
    beforeEach(ensureQueueDir)
    afterEach(cleanQueueDir)

    const encodedSubject = `Subject: =?UTF-8?B?${Buffer.from('Ergänzend').toString('base64')}?=\r\n`

    it('keeps a decoded non-ASCII subject intact', async () => {
        const body = partBody(await bounceFor([encodedSubject]), 'text/plain')
        assert.match(libqp.decode(body).toString(), /"Ergänzend"/)
    })

    it('keeps a non-ASCII bounce 7-bit', async () => {
        const bounce = await bounceFor([encodedSubject], 'Empfänger unbekannt')
        assert.ok(isSevenBit(bounce), 'no 8-bit octets')
    })

    const assertUtf8 = (headers) => {
        assert.match(headers, /charset=UTF-8/)
        assert.match(headers, /^Content-Transfer-Encoding: quoted-printable\r$/m)
    }

    const assertAscii = (headers) => {
        assert.match(headers, /charset=us-ascii/)
        assert.doesNotMatch(headers, /Content-Transfer-Encoding/)
    }

    it('labels an all-ASCII bounce us-ascii', async () => {
        const bounce = await bounceFor(['Subject: hello\r\n'])
        assertAscii(partHeaders(bounce, 'text/plain'))
        assertAscii(partHeaders(bounce, 'text/html'))
    })

    it('encodes only the part carrying non-ASCII text', async () => {
        // the default HTML template has no {subject}
        const bounce = await bounceFor([encodedSubject])
        assertUtf8(partHeaders(bounce, 'text/plain'))
        assertAscii(partHeaders(bounce, 'text/html'))
    })

    it('encodes the HTML part when it carries non-ASCII text', async () => {
        const bounce = await bounceFor(['Subject: hello\r\n'], 'Empfänger unbekannt')
        assertUtf8(partHeaders(bounce, 'text/plain'))
        assertUtf8(partHeaders(bounce, 'text/html'))
    })

    it('declares MIME-Version once in the top-level headers', async () => {
        const bounce = await bounceFor([encodedSubject])
        const topHeaders = bounce.split('\r\n\r\n')[0]
        assert.equal(topHeaders.match(/^MIME-Version: 1\.0\r?$/gim)?.length, 1)
    })

    it('keeps a template-supplied MIME-Version instead of adding another', async (t) => {
        const realGet = config.get.bind(config)
        t.mock.method(config, 'get', (name, ...rest) => {
            const value = realGet(name, ...rest)
            return name === 'outbound.bounce_message' ? ['mime-Version: 1.0', ...value] : value
        })
        const topHeaders = (await bounceFor([encodedSubject])).split('\r\n\r\n')[0]
        assert.deepEqual(topHeaders.match(/^mime-version:.*$/gim), ['mime-Version: 1.0'])
    })

    it('keeps a UTF-8 character split across queue file chunks', async () => {
        const hmail = await mockHMailItem()
        const msg = Buffer.from('Subject: café €5\r\n\r\nbody\r\n')
        const cut = msg.indexOf('€') + 1
        hmail.data_stream = () => Readable.from([msg.subarray(0, cut), msg.subarray(cut)])
        const bounce = await new Promise((resolve, reject) => {
            hmail.populate_bounce_message(new Address('<>'), new Address('sender@example.com'), 'r', (err, lines) =>
                err ? reject(err) : resolve(lines.join('')),
            )
        })
        const original_headers = bounce.split('Content-Type: text/rfc822-headers\r\n\r\n')[1].split('\r\n\r\n')[0]
        assert.equal(original_headers, 'Subject: café €5')
    })
})
