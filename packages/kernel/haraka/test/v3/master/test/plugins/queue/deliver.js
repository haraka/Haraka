import * as constants from '@haraka/constants'
import assert from 'node:assert'
import { describe, it, beforeEach, before, mock } from 'node:test'

import { makeConnection, makePlugin } from '@haraka/test-fixtures'

import outbound from '../../../outbound/index.js'

let mockOutbound

before(() => {
    constants.import(global)

    // stand in for the real delivery machinery
    mockOutbound = { send_trans_email: () => {} }
    mock.method(outbound, 'send_trans_email', (...args) => mockOutbound.send_trans_email(...args))
})

function buildConnection(opts = {}) {
    const conn = makeConnection({ withTxn: true })
    if (opts.relaying !== undefined) conn.relaying = opts.relaying
    return conn
}

describe('queue/deliver', () => {
    describe('hook_queue_outbound', () => {
        let plugin, conn

        beforeEach(() => {
            plugin = makePlugin('queue/deliver')
            mockOutbound.send_trans_email = () => {}
        })

        it('calls next() when connection is not relaying', (t, done) => {
            conn = buildConnection({ relaying: false })
            plugin.hook_queue_outbound((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('calls next() when connection is undefined', (t, done) => {
            plugin.hook_queue_outbound((rc) => {
                assert.equal(rc, undefined)
                done()
            }, undefined)
        })

        it('calls outbound.send_trans_email when relaying is true', (t, done) => {
            conn = buildConnection({ relaying: true })
            mockOutbound.send_trans_email = (txn, next) => {
                assert.equal(txn, conn.transaction)
                next(OK)
            }
            plugin.hook_queue_outbound((rc) => {
                assert.equal(rc, OK)
                done()
            }, conn)
        })

        it('passes transaction to outbound.send_trans_email', (t, done) => {
            conn = buildConnection({ relaying: true })
            let capturedTxn
            mockOutbound.send_trans_email = (txn, next) => {
                capturedTxn = txn
                next(OK)
            }
            plugin.hook_queue_outbound(() => {
                assert.equal(capturedTxn, conn.transaction)
                done()
            }, conn)
        })
    })
})
