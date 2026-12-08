'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

const constants = require('@haraka/constants')
const { Address } = require('@haraka/email-address')

const connection = require('../connection')
const plugins = require('../plugins')
const Server = require('../server')

const addr = (a) => new Address(`<${a}>`)

describe('rcpt answered OK with targets', () => {
    let conn
    let replies
    let saved_run_hooks
    let routes

    // routes maps an address to [retval, msg] or to an array of targets
    function rcpt(to) {
        conn.cmd_rcpt(`TO:<${to}>`)
        return replies.at(-1)
    }
    const rcpt_to = () => conn.transaction.rcpt_to.map((r) => r.address)

    beforeEach(() => {
        conn = connection.createConnection(
            { destroy() {}, pause() {}, resume() {} },
            { address: () => null },
            Server.cfg,
        )
        conn.init_transaction()
        conn.transaction.mail_from = addr('from@example.org')
        replies = []
        conn.respond = (code, msg, cb) => {
            replies.push({ code, msg })
            if (cb) cb()
        }
        routes = {}
        saved_run_hooks = plugins.run_hooks
        plugins.run_hooks = (hook, object, params) => {
            if (hook === 'rcpt_ok') return object.rcpt_ok_respond(constants.cont)
            if (hook !== 'rcpt') return
            const route = routes[params[0].address] ?? [constants.ok]
            if (typeof route[0] === 'object') return object.rcpt_respond(constants.ok, route)
            object.rcpt_respond(...route)
        }
    })
    afterEach(() => {
        plugins.run_hooks = saved_run_hooks
    })

    it('accepts the recipient as its targets when every target is accepted', () => {
        routes['list@example.com'] = [addr('a@example.com'), addr('b@example.net')]
        assert.equal(rcpt('list@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.net'])
        assert.equal(conn.transaction.rcpt_count.accept, 1)
    })

    it('refuses the recipient and drops every target when one is refused', () => {
        rcpt('first@example.com')
        routes['list@example.com'] = [addr('a@example.com'), addr('gone@example.com'), addr('c@example.com')]
        routes['gone@example.com'] = [constants.deny, 'no such user gone@example.com']
        const reply = rcpt('list@example.com')
        assert.equal(reply.code, 550)
        assert.equal(reply.msg, 'recipient <list@example.com> denied')
        assert.deepEqual(rcpt_to(), ['first@example.com'])
    })

    it('defers the recipient when a target is deferred', () => {
        routes['list@example.com'] = [addr('a@example.com'), addr('full@example.com')]
        routes['full@example.com'] = [constants.denysoft, 'over quota']
        assert.equal(rcpt('list@example.com').code, 450)
        assert.deepEqual(rcpt_to(), [])
    })

    it('refuses a target that no plugin accepts', () => {
        routes['list@example.com'] = [addr('a@example.com'), addr('nobody@example.org')]
        routes['nobody@example.org'] = [constants.cont]
        const reply = rcpt('list@example.com')
        assert.equal(reply.code, 550)
        assert.equal(reply.msg, 'I cannot deliver mail for <list@example.com>')
        assert.deepEqual(rcpt_to(), [])
    })

    it('accepts targets no plugin accepts for a relaying client', () => {
        conn.relaying = true
        routes['list@example.com'] = [addr('a@example.net'), addr('b@example.org')]
        routes['a@example.net'] = [constants.cont]
        routes['b@example.org'] = [constants.cont]
        assert.equal(rcpt('list@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.net', 'b@example.org'])
    })

    it('expands a target that is itself expanded, in place', () => {
        routes['team@example.com'] = [addr('lead@example.com'), addr('dev@example.com')]
        routes['lead@example.com'] = [addr('boss@example.com')]
        assert.equal(rcpt('team@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['boss@example.com', 'dev@example.com'])
    })

    it('skips an address seen before, so a loop ends', () => {
        routes['a@example.com'] = [addr('b@example.com'), addr('c@example.com')]
        routes['b@example.com'] = [addr('a@example.com'), addr('c@example.com')]
        assert.equal(rcpt('a@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['c@example.com'])
    })

    it('skips a target the message already has, and accepts when that leaves nothing new', () => {
        routes['list@example.com'] = [addr('a@example.com'), addr('b@example.com')]
        routes['nest@example.com'] = [addr('list@example.com'), addr('c@example.com')]
        routes['dup@example.com'] = [addr('a@example.com')]
        rcpt('list@example.com')
        assert.equal(rcpt('nest@example.com').code, 250)
        assert.equal(rcpt('dup@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com', 'c@example.com'])
    })

    it('refuses a recipient whose expansion leaves nothing', () => {
        routes['a@example.com'] = [addr('b@example.com')]
        routes['b@example.com'] = [addr('a@example.com')]
        assert.equal(rcpt('a@example.com').code, 550)
        assert.deepEqual(rcpt_to(), [])
    })

    it('runs rcpt_ok for the recipient the client sent, and unwinds the targets if it refuses', () => {
        routes['list@example.com'] = [addr('a@example.com'), addr('b@example.com')]
        plugins.run_hooks = ((inner) => (hook, object, params) => {
            if (hook !== 'rcpt_ok') return inner(hook, object, params)
            assert.equal(params.address, 'list@example.com')
            object.rcpt_ok_respond(constants.deny)
        })(plugins.run_hooks)
        assert.equal(rcpt('list@example.com').code, 550)
        assert.deepEqual(rcpt_to(), [])
    })

    it('takes an Address from another copy of the class', () => {
        class OtherAddress {
            constructor(fields) {
                Object.assign(this, fields)
            }
        }
        routes['list@example.com'] = [new OtherAddress(addr('a@example.com').toJSON())]
        assert.equal(rcpt('list@example.com').code, 250)
        assert.ok(conn.transaction.rcpt_to[0] instanceof Address)
        assert.deepEqual(rcpt_to(), ['a@example.com'])
    })

    it('keeps an array of strings as the reply text', () => {
        plugins.run_hooks = ((inner) => (hook, object, params) => {
            if (hook !== 'rcpt') return inner(hook, object, params)
            object.rcpt_respond(constants.ok, ['first line', 'second line'])
        })(plugins.run_hooks)
        assert.deepEqual(rcpt('a@example.com'), { code: 250, msg: ['first line', 'second line'] })
        assert.deepEqual(rcpt_to(), ['a@example.com'])
    })
})
