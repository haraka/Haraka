// Testing bounce email contents related to errors occurring during SMTP dialog.
// These tests simulate a remote SMTP server responding with various error codes
// and verify that Haraka generates correctly formatted RFC 3464 DSN bounce messages.

import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert'

import DSN from '@haraka/dsn'

import obc from '../../outbound/config.js'

import {
    HMailItem,
    cleanQueueDir,
    intercept,
    mockHMailItem,
    outbound,
    playSmtpConversation,
} from '../fixtures/outbound.js'
import mock_sock from '../fixtures/line_socket.js'

obc.cfg.pool_concurrency_max = 0

const playUntil = (obj, method, assertion, conversation) => async () => {
    const hmail = await mockHMailItem()
    const socket = mock_sock.connect('testhost', 'testport')
    socket.writable = true
    await intercept(
        obj,
        method,
        (self, ...args) => assertion(hmail, self, ...args),
        (fail) => playSmtpConversation(hmail, socket, conversation, fail),
    )
}

// ── Shared conversation building blocks ───────────────────────────────────────

const EHLO_PREAMBLE = [
    { from: 'remote', line: '220 testing-smtp' },
    { from: 'haraka', test: (l) => l.match(/^EHLO /), description: 'EHLO' },
    { from: 'remote', line: '220-testing-smtp' },
    { from: 'remote', line: '220 8BITMIME' },
]
const MAIL_OK = [
    { from: 'haraka', test: 'MAIL FROM:<sender@domain>' },
    { from: 'remote', line: '250 2.1.0 Ok' },
]
const RCPT_OK = [
    { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
    { from: 'remote', line: '250 2.1.5 Ok' },
]
const QUIT = { from: 'haraka', test: 'QUIT', end_test: true }

// ── Tests ─────────────────────────────────────────────────────────────────────

// Permanent bounce tests: spy on send_email, check DSN bounce contents
const bounceCases = [
    {
        name: 'MAIL FROM 500 triggers RFC3464 bounce with status 5.0.0',
        statusRe: /^Status: 5\.0\.0/m,
        messageRe: /Absolutely not acceptable\. Basic Test Only\./,
        conversation: [
            ...EHLO_PREAMBLE,
            { from: 'haraka', test: 'MAIL FROM:<sender@domain>' },
            { from: 'remote', line: '500 5.0.0 Absolutely not acceptable. Basic Test Only.' },
            QUIT,
        ],
    },
    {
        name: 'RCPT-TO 5XX triggers RFC3464 bounce with status 5.1.1',
        statusRe: /^Status: 5\.1\.1/m,
        messageRe: /Not available and will not come back/,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
            { from: 'remote', line: '550 5.1.1 Not available and will not come back' },
            QUIT,
        ],
    },
    {
        name: 'RCPT-TO 5XX without an enhanced code bounces with status 5.0.0',
        statusRe: /^Status: 5\.0\.0\r$/m,
        messageRe: /rejected by policy/,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
            { from: 'remote', line: '550 rejected by policy' },
            QUIT,
        ],
    },
    {
        name: 'RCPT-TO 5XX with a 4.X.X enhanced code bounces with status 5.4.4',
        statusRe: /^Status: 5\.4\.4\r$/m,
        messageRe: /550 4\.4\.4 unable to route/,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
            { from: 'remote', line: '550 4.4.4 unable to route' },
            QUIT,
        ],
    },
    {
        name: 'RCPT-TO 5XX with a multi-digit enhanced code bounces with status 5.7.26',
        statusRe: /^Status: 5\.7\.26\r$/m,
        messageRe: /^Diagnostic-Code: smtp;550 5\.7\.26 unauthenticated mail\r$/m,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
            { from: 'remote', line: '550 5.7.26 unauthenticated mail' },
            QUIT,
        ],
    },
    {
        name: 'an enhanced code on only the first line of a reply is kept',
        statusRe: /^Status: 5\.7\.26\r$/m,
        messageRe: /^Diagnostic-Code: smtp;550 5\.7\.26 unauthenticated mail see the help page\r$/m,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
            { from: 'remote', line: '550-5.7.26 unauthenticated mail' },
            { from: 'remote', line: '550 see the help page' },
            QUIT,
        ],
    },
    {
        name: 'DATA 5XX triggers RFC3464 bounce with status 5.6.0',
        statusRe: /^Status: 5\.6\.0/m,
        messageRe: /I never did and will like ascii art cats/,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            ...RCPT_OK,
            { from: 'haraka', test: 'DATA' },
            { from: 'remote', line: '550 5.6.0 I never did and will like ascii art cats.' },
            QUIT,
        ],
    },
]

// Temporary failure tests: spy on temp_fail, check DSN rcpt fields
const tempFailCases = [
    {
        name: 'early 3XX response triggers temp_fail with status 3.0.0',
        dsn_status: '3.0.0',
        dsn_action: 'delayed',
        smtpRe: /No time for you right now/,
        conversation: [
            ...EHLO_PREAMBLE,
            { from: 'haraka', test: 'MAIL FROM:<sender@domain>' },
            { from: 'remote', line: '300 3.0.0 No time for you right now' },
            QUIT,
        ],
    },
    {
        name: 'RCPT-TO 4XX triggers temp_fail with status 4.0.0',
        dsn_status: '4.0.0',
        dsn_action: 'delayed',
        smtpRe: /Currently not available\. Try again later\./,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            { from: 'haraka', test: 'RCPT TO:<recipient@domain>' },
            { from: 'remote', line: '400 4.0.0 Currently not available. Try again later.' },
            QUIT,
        ],
    },
    {
        name: 'DATA 4XX triggers temp_fail with status 4.6.0',
        dsn_status: '4.6.0',
        dsn_action: 'delayed',
        smtpRe: /Currently I do not like ascii art cats\./,
        conversation: [
            ...EHLO_PREAMBLE,
            ...MAIL_OK,
            ...RCPT_OK,
            { from: 'haraka', test: 'DATA' },
            { from: 'remote', line: '450 4.6.0 Currently I do not like ascii art cats.' },
            QUIT,
        ],
    },
]

describe('outbound_bounce_rfc3464', () => {
    afterEach(cleanQueueDir)

    describe('permanent bounce (send_email)', () => {
        for (const { name, statusRe, messageRe, conversation } of bounceCases) {
            it(
                name,
                playUntil(
                    outbound,
                    'send_email',
                    (hmail, self, from, to, contents, next, options) => {
                        assert.equal(options.origin, hmail)
                        assert.match(contents, /^Content-type: message\/delivery-status/m)
                        assert.match(contents, /^Final-Recipient: rfc822;recipient@domain/m)
                        assert.match(contents, /^Action: failed/m)
                        assert.match(contents, statusRe)
                        assert.match(contents, messageRe)
                    },
                    conversation,
                ),
            )
        }
    })

    it('bounces with status 5.0.0 when retries run out without an enhanced code', async () => {
        const hmail = await mockHMailItem()
        Object.assign(hmail.todo.rcpt_to[0], { dsn_action: 'delayed', dsn_smtp_code: '450' })
        await intercept(
            outbound,
            'send_email',
            (self, from, to, contents) => {
                assert.match(contents, /^Action: failed\r$/m)
                assert.match(contents, /^Status: 5\.0\.0\r$/m)
            },
            () => hmail.convert_temp_failed_to_bounce('Too many failures'),
        )
    })

    for (const [stage, preamble, command] of [
        ['MAIL', EHLO_PREAMBLE, 'MAIL FROM:<sender@domain>'],
        ['RCPT', [...EHLO_PREAMBLE, ...MAIL_OK], 'RCPT TO:<recipient@domain>'],
    ]) {
        for (const [reply, status] of [
            ['550 rejected by policy', '5.0.0'],
            ['550 5.7.26 unauthenticated mail', '5.7.26'],
        ]) {
            it(`the Status of "${reply}" to ${stage} omits an earlier DNS failure`, async () => {
                const hmail = await mockHMailItem()
                hmail.extend_rcpt_with_dsn(hmail.todo.rcpt_to[0], DSN.addr_unspecified('DNS lookup failure'))
                const socket = mock_sock.connect('testhost', 'testport')
                socket.writable = true
                let contents
                await intercept(
                    outbound,
                    'send_email',
                    (self, from, to, bounce) => (contents = bounce),
                    (fail) =>
                        playSmtpConversation(
                            hmail,
                            socket,
                            [...preamble, { from: 'haraka', test: command }, { from: 'remote', line: reply }, QUIT],
                            fail,
                        ),
                )
                assert.equal(contents.match(/^Status: .*$/m)[0].trim(), `Status: ${status}`)
            })
        }
    }

    describe('temporary failure (temp_fail)', () => {
        for (const { name, dsn_status, dsn_action, smtpRe, conversation } of tempFailCases) {
            it(
                name,
                playUntil(
                    HMailItem.prototype,
                    'temp_fail',
                    (hmail, h) => {
                        assert.equal(h.todo.rcpt_to[0].dsn_status, dsn_status)
                        assert.equal(h.todo.rcpt_to[0].dsn_action, dsn_action)
                        assert.match(h.todo.rcpt_to[0].dsn_smtp_response, smtpRe)
                    },
                    conversation,
                ),
            )
        }
    })
})
