// Testing bounce email contents related to errors occurring during SMTP dialog.
// Strategy: create an HMailItem via fixtures, invoke an outbound method, then
// verify that the correct bounce/temp_fail handler is called.

import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert'
import dns from 'node:dns'

import * as constants from '@haraka/constants'

import { HMailItem, cleanQueueDir, intercept, mockHMailItem } from '../fixtures/outbound.js'

// ── Tests ─────────────────────────────────────────────────────────────────────

// [method, dsn_status, optional setup fn, trigger fn, test name]
const testCases = [
    {
        name: 'get_mx=DENY triggers bounce with dsn_status 5.1.2',
        method: 'bounce',
        status: '5.1.2',
        setup: (h) => {
            h.domain = h.todo.domain
        },
        trigger: (h) => HMailItem.prototype.get_mx_respond.apply(h, [constants.deny, {}]),
    },
    {
        name: 'get_mx=DENYSOFT triggers temp_fail with dsn_status 4.1.2',
        method: 'temp_fail',
        status: '4.1.2',
        setup: (h) => {
            h.domain = h.todo.domain
        },
        trigger: (h) => HMailItem.prototype.get_mx_respond.apply(h, [constants.denysoft, {}]),
    },
    {
        name: 'get_mx_error({code:NXDOMAIN}) triggers bounce with dsn_status 5.1.2',
        method: 'bounce',
        status: '5.1.2',
        trigger: (h) => HMailItem.prototype.get_mx_error.apply(h, [{ code: dns.NXDOMAIN }]),
    },
    {
        name: "get_mx_error({code:'SOME-OTHER-ERR'}) triggers temp_fail with dsn_status 4.1.0",
        method: 'temp_fail',
        status: '4.1.0',
        trigger: (h) => HMailItem.prototype.get_mx_error.apply(h, [{ code: 'SOME-OTHER-ERR' }, {}]),
    },
    {
        // RFC 7505 NULL MX → DSN.addr_null_mx → 5.1.10 (per haraka-dsn).
        name: 'found_mx with NULL MX (RFC 7505) triggers bounce with dsn_status 5.1.10',
        method: 'bounce',
        status: '5.1.10',
        trigger: (h) => HMailItem.prototype.found_mx.apply(h, [[{ priority: 0, exchange: '' }]]),
    },
    {
        name: 'try_deliver with empty mxlist triggers temp_fail with dsn_status 5.1.2',
        method: 'temp_fail',
        status: '5.1.2',
        setup: (h) => {
            h.mxlist = []
        },
        trigger: (h) => HMailItem.prototype.try_deliver.apply(h, []),
    },
]

describe('outbound_bounce_net_errors', () => {
    afterEach(cleanQueueDir)

    for (const { name, method, status, setup, trigger } of testCases) {
        it(name, async () => {
            const hmail = await mockHMailItem()
            if (setup) setup(hmail)
            await intercept(
                HMailItem.prototype,
                method,
                (h) => assert.equal(h.todo.rcpt_to[0].dsn_status, status, 'dsn_status'),
                () => trigger(hmail),
            )
        })
    }
})
