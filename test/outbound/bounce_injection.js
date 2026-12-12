// A remote sender must not be able to inject headers or body content into the
// bounce message Haraka generates from their message.

import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import { Address } from '@haraka/email-address'
import { Header } from '@haraka/email-message'
import obc from '../../outbound/config.js'
import { bounceFor, cleanQueueDir, mockHMailItem } from '../fixtures/outbound.js'

obc.cfg.pool_concurrency_max = 0

const headerBlockOf = (bounce) => bounce.split('\r\n\r\n')[0]

describe('bounce message injection', () => {
    afterEach(cleanQueueDir)

    it('folds repeated Message-Id fields into one References header', async () => {
        const bounce = await bounceFor([
            'Message-Id: <a@example.com>\r\n',
            'Message-Id: X-Injected: yes\r\n',
            'Subject: hi\r\n',
        ])
        const references = bounce.match(/^References: .*$/m)[0]
        assert.match(references, /<a@example\.com>/)
        assert.ok(!/^X-Injected:/m.test(headerBlockOf(bounce)), 'no injected header')
    })

    it('keeps Original-Envelope-Id on a single line', async () => {
        const bounce = await bounceFor([
            'Message-Id: <a@example.com>\r\n',
            'Message-Id: X-Injected: yes\r\n',
            'Subject: hi\r\n',
        ])
        assert.match(bounce, /^Original-Envelope-Id: .*<a@example\.com>/m)
        assert.ok(!/^X-Injected: yes\r?$/m.test(bounce), 'attacker text never starts a line')
    })

    it('cannot inject via repeated Subject fields', async () => {
        const bounce = await bounceFor(['Subject: one\r\n', 'Subject: X-Injected: yes\r\n'])
        assert.ok(!/^X-Injected:/m.test(bounce), 'no injected header')
    })

    it('cannot inject via an RFC 2047 encoded word that decodes to CRLF', async () => {
        const payload = Buffer.from('evil\r\nX-Injected: yes').toString('base64')
        const bounce = await bounceFor([`Subject: =?utf-8?B?${payload}?=\r\n`])
        assert.ok(!/^X-Injected:/m.test(bounce), 'no injected header')
    })

    // hmail stores an unrecognized upstream reply line, CRLF included, as dsn_msg
    it('keeps upstream reply text out of the delivery-status fields', async () => {
        const hmail = await mockHMailItem()
        const remote = 'x\r.\r\nX-Injected: yes\r\n'
        Object.defineProperty(hmail.todo.rcpt_to[0], 'address', { value: `victim@example.com${remote}` })
        Object.assign(hmail.todo.rcpt_to[0], {
            dsn_action: `failed${remote}`,
            dsn_status: '5.5.0',
            dsn_code: 500,
            dsn_msg: `Unrecognized response from upstream server: ${remote}`,
            dsn_remote_mta: `mx.example.com${remote}`,
            dsn_smtp_code: '550',
            dsn_smtp_response: remote,
        })
        const bounce = await new Promise((resolve, reject) => {
            hmail.populate_bounce_message_with_headers(
                new Address('<>'),
                new Address('victim@example.com'),
                'reason',
                new Header(),
                (err, lines) => (err ? reject(err) : resolve(lines.join(''))),
            )
        })
        const status = bounce.slice(bounce.indexOf('message/delivery-status'))
        assert.ok(!/\r(?!\n)/.test(status), 'no bare CR')
        assert.ok(!/^X-Injected:/m.test(status), 'no injected field')
        assert.match(status, /^Final-Recipient: rfc822;victim@example\.comx \.\s+X-Injected: yes\r$/m)
        assert.match(
            status,
            /^Status: 5\.5\.0 \(500 Unrecognized response from upstream server: x \.\s+X-Injected: yes\s*\)\r$/m,
        )
    })

    it('cannot inject via a multiline failure reason', async () => {
        const bounce = await bounceFor(['Subject: hi\r\n'], 'rejected\r\nX-Injected: yes')
        assert.ok(!/^X-Injected:/m.test(bounce), 'no injected header')
    })
})
