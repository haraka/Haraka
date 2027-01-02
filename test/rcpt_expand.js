import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import * as constants from '@haraka/constants'
import DSN from '@haraka/dsn'
import { Address } from '@haraka/email-address'

import connection from '../connection.js'
import plugins from '../plugins.js'
import Server from '../server.js'

const addr = (a) => new Address(`<${a}>`)

describe('rcpt answered OK with targets', () => {
    let conn
    let replies
    let saved
    let aliases
    let mailboxes

    function register(name, hook_rcpt) {
        const p = new plugins.Plugin(name)
        p.hook_rcpt = hook_rcpt
        plugins.registered_plugins[name] = p
        plugins.registered_hooks.rcpt.push({ plugin: name, method: 'hook_rcpt' })
    }

    function rcpt(to) {
        conn.cmd_rcpt(`TO:<${to}>`)
        return replies.at(-1)
    }
    const rcpt_to = () => conn.transaction.rcpt_to.map((r) => r.address)

    beforeEach(async () => {
        saved = { hooks: plugins.registered_hooks, plugins: plugins.registered_plugins }
        plugins.registered_hooks = { rcpt: [] }
        plugins.registered_plugins = {}

        aliases = {}
        mailboxes = { 'gone@example.com': [constants.deny, 'no such user'], 'full@example.com': [constants.denysoft] }
        register('test_aliases', (next, connection, [r]) => {
            const targets = aliases[r.address]
            if (!targets) return next()
            next(
                constants.ok,
                targets.map((t) => (typeof t === 'string' ? addr(t) : t)),
            )
        })
        register('test_mailbox', (next, connection, [r]) => {
            if (r.host !== 'example.com') return next()
            next(...(mailboxes[r.address] ?? [constants.ok]))
        })

        conn = connection.createConnection(
            { destroy() {}, pause() {}, resume() {} },
            { address: () => null },
            Server.cfg,
        )
        await conn.init_transaction()
        conn.transaction.mail_from = addr('from@example.org')
        replies = []
        conn.respond = (code, msg, cb) => {
            replies.push({ code, msg })
            if (cb) cb()
        }
    })
    afterEach(() => {
        plugins.registered_hooks = saved.hooks
        plugins.registered_plugins = saved.plugins
    })

    it('accepts the recipient as its targets when every target is accepted', () => {
        aliases['list@example.com'] = ['a@example.com', 'b@example.com']
        assert.equal(rcpt('list@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com'])
        assert.equal(conn.transaction.rcpt_count.accept, 1)
    })

    it('451 when a plugin removes a target without replacing it', () => {
        register('test_dropper', (next, connection, [r]) => {
            if (r.user === 'drop') connection.transaction.rcpt_to.pop()
            next()
        })
        rcpt('first@example.com')
        aliases['list@example.com'] = ['a@example.com', 'drop@example.net']
        assert.equal(rcpt('list@example.com').code, 451)
        assert.deepEqual(rcpt_to(), ['first@example.com'])
        assert.equal(conn.transaction.rcpt_count.tempfail, 1)
    })

    it('accepts the targets of <Postmaster> that no plugin vouches for', () => {
        conn.local.host = 'mx.example.net'
        aliases['postmaster@mx.example.net'] = ['ops@corp.example']
        conn.cmd_rcpt('TO:<Postmaster>')
        assert.equal(replies.at(-1).code, 250)
        assert.deepEqual(rcpt_to(), ['ops@corp.example'])
    })

    it('refuses the recipient and drops every target when one is refused', () => {
        rcpt('first@example.com')
        aliases['list@example.com'] = ['a@example.com', 'gone@example.com', 'c@example.com']
        assert.deepEqual(rcpt('list@example.com'), { code: 550, msg: 'recipient <list@example.com> denied' })
        assert.deepEqual(rcpt_to(), ['first@example.com'])
    })

    it("records the refused target's reason, but doesn't reply with it", () => {
        aliases['list@example.com'] = ['a@example.com', 'gone@example.com']
        rcpt('list@example.com')
        const { recipient } = conn.transaction.results.get('rcpt_to')
        assert.deepEqual(recipient.at(-1), {
            address: 'list@example.com',
            action: 'reject',
            target: 'gone@example.com',
            msg: 'no such user',
            code: 'DENY',
        })
        assert.ok(!replies.at(-1).msg.includes('gone@'))
    })

    it("keeps a refused target's DSN code in the results", () => {
        mailboxes['gone@example.com'] = [constants.deny, DSN.no_such_user()]
        aliases['list@example.com'] = ['gone@example.com']
        rcpt('list@example.com')
        const { recipient } = conn.transaction.results.get('rcpt_to')
        assert.equal(recipient.at(-1).code, DSN.no_such_user().code)
        assert.equal(recipient.at(-1).target, 'gone@example.com')
    })

    it('defers the recipient when a target is deferred', () => {
        aliases['list@example.com'] = ['a@example.com', 'full@example.com']
        assert.equal(rcpt('list@example.com').code, 450)
        assert.deepEqual(rcpt_to(), [])
    })

    it('refuses a target that no plugin accepts', () => {
        aliases['list@example.com'] = ['a@example.com', 'nobody@example.org']
        assert.deepEqual(rcpt('list@example.com'), { code: 550, msg: 'I cannot deliver mail for <list@example.com>' })
        assert.deepEqual(rcpt_to(), [])
    })

    it('accepts targets no plugin accepts for a relaying client', () => {
        conn.relaying = true
        aliases['list@example.com'] = ['a@example.net', 'b@example.org']
        assert.equal(rcpt('list@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.net', 'b@example.org'])
    })

    it('expands a target that is itself expanded, in place', () => {
        aliases['team@example.com'] = ['lead@example.com', 'dev@example.com']
        aliases['lead@example.com'] = ['boss@example.com']
        assert.equal(rcpt('team@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['boss@example.com', 'dev@example.com'])
    })

    it('keeps the mailbox of an alias that includes itself, checked by the other plugins', async () => {
        aliases['a@example.com'] = ['a@example.com', 'b@example.net']
        conn.relaying = true
        assert.equal(rcpt('a@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.net'])

        conn.relaying = false
        await conn.init_transaction()
        conn.transaction.mail_from = addr('from@example.org')
        aliases['gone@example.com'] = ['gone@example.com']
        assert.equal(rcpt('gone@example.com').code, 550)
        assert.deepEqual(rcpt_to(), [])
    })

    it('runs the other hooks of the plugin that expanded an alias that includes itself', () => {
        plugins.registered_plugins.test_aliases.vouch = (next, _conn, [r]) =>
            next(r.host === 'example.net' ? constants.ok : undefined)
        plugins.registered_hooks.rcpt.push({ plugin: 'test_aliases', method: 'vouch' })
        aliases['a@example.net'] = ['a@example.net', 'b@example.com']
        aliases['list@example.com'] = ['a@example.net']
        assert.equal(rcpt('list@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.net', 'b@example.com'])
    })

    it('skips an address seen before, so a loop ends', () => {
        aliases['a@example.com'] = ['b@example.com', 'c@example.com']
        aliases['b@example.com'] = ['a@example.com', 'c@example.com']
        assert.equal(rcpt('a@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['c@example.com'])
    })

    it('refuses a recipient that expands to an empty list', () => {
        aliases['empty@example.com'] = []
        assert.equal(rcpt('empty@example.com').code, 550)
        assert.deepEqual(rcpt_to(), [])
    })

    it('accepts a plain recipient the message already has without adding it again', () => {
        aliases['list@example.com'] = ['a@example.com', 'b@example.com']
        rcpt('list@example.com')
        assert.equal(rcpt('a@EXAMPLE.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com'])
    })

    it('refuses a recipient whose expansion leaves nothing', () => {
        aliases['a@example.com'] = ['b@example.com']
        aliases['b@example.com'] = ['a@example.com']
        assert.equal(rcpt('a@example.com').code, 550)
        assert.deepEqual(rcpt_to(), [])
    })

    it('skips a target the message already has, in any domain case', () => {
        aliases['list@example.com'] = ['a@example.com', 'b@example.com']
        aliases['nest@example.com'] = ['list@example.com', 'c@example.com']
        aliases['dup@example.com'] = ['a@EXAMPLE.com']
        rcpt('list@example.com')
        assert.equal(rcpt('nest@example.com').code, 250)
        assert.equal(rcpt('dup@example.com').code, 250)
        assert.deepEqual(rcpt_to(), ['a@example.com', 'b@example.com', 'c@example.com'])
    })

    it('defers a recipient that expands to more than max.rcpt_targets', () => {
        aliases['big@example.com'] = ['a', 'b', 'c', 'd', 'e', 'f'].map((u) => `${u}@example.com`)
        assert.equal(rcpt('big@example.com').code, 451)
        aliases['nested@example.com'] = ['x@example.com', 'y@example.com', 'z@example.com']
        aliases['x@example.com'] = ['a@example.com', 'b@example.com', 'c@example.com']
        assert.equal(rcpt('nested@example.com').code, 451)
        assert.deepEqual(rcpt_to(), [])
    })

    it('defers a recipient whose targets would pass max.rcpts, and accepts one that fits', () => {
        const before = connection.cfg.max.rcpts
        connection.cfg.max.rcpts = 3
        try {
            rcpt('first@example.com')
            aliases['big@example.com'] = ['a@example.com', 'b@example.com', 'c@example.com']
            assert.deepEqual(rcpt('big@example.com'), { code: 452, msg: '4.5.3 Too many recipients' })
            assert.deepEqual(rcpt_to(), ['first@example.com'])
            aliases['fits@example.com'] = ['a@example.com', 'b@example.com']
            assert.equal(rcpt('fits@example.com').code, 250)
            assert.deepEqual(rcpt_to(), ['first@example.com', 'a@example.com', 'b@example.com'])
        } finally {
            connection.cfg.max.rcpts = before
        }
    })

    it('applies max.rcpts to the resolved targets', () => {
        const before = connection.cfg.max.rcpts
        connection.cfg.max.rcpts = 3
        try {
            rcpt('first@example.com')
            rcpt('second@example.com')
            aliases['outer@example.com'] = ['nested@example.com', 'final@example.com']
            aliases['nested@example.com'] = ['final@example.com']
            assert.equal(rcpt('outer@example.com').code, 250)
            assert.deepEqual(rcpt_to(), ['first@example.com', 'second@example.com', 'final@example.com'])
        } finally {
            connection.cfg.max.rcpts = before
        }
    })

    it('turns expansion off with max.rcpt_targets=0', () => {
        const before = connection.cfg.max.rcpt_targets
        connection.cfg.max.rcpt_targets = 0
        try {
            aliases['list@example.com'] = ['a@example.com']
            assert.equal(rcpt('list@example.com').code, 451)
        } finally {
            connection.cfg.max.rcpt_targets = before
        }
    })

    it('defers a recipient whose targets include one that is not an address', () => {
        aliases['list@example.com'] = ['a@example.com', null]
        assert.equal(rcpt('list@example.com').code, 451)
        assert.deepEqual(rcpt_to(), [])
    })

    it('takes an Address from another copy of the class', () => {
        class OtherAddress {
            constructor(fields) {
                Object.assign(this, fields)
            }
        }
        aliases['list@example.com'] = [new OtherAddress(addr('a@example.com').toJSON())]
        assert.equal(rcpt('list@example.com').code, 250)
        assert.ok(conn.transaction.rcpt_to[0] instanceof Address)
        assert.deepEqual(rcpt_to(), ['a@example.com'])
    })

    it('keeps an array of strings as the reply text', () => {
        plugins.registered_hooks.rcpt = []
        register('test_text', (next) => next(constants.ok, ['first line', 'second line']))
        assert.deepEqual(rcpt('a@example.com'), { code: 250, msg: ['first line', 'second line'] })
        assert.deepEqual(rcpt_to(), ['a@example.com'])
    })

    it('runs rcpt_ok for the recipient the client sent, and unwinds the targets if it refuses', () => {
        aliases['list@example.com'] = ['a@example.com', 'b@example.com']
        const p = new plugins.Plugin('test_rcpt_ok')
        p.hook_rcpt_ok = (next, connection, r) => {
            assert.equal(r.address, 'list@example.com')
            next(constants.deny)
        }
        plugins.registered_plugins.test_rcpt_ok = p
        plugins.registered_hooks.rcpt_ok = [{ plugin: 'test_rcpt_ok', method: 'hook_rcpt_ok' }]
        assert.equal(rcpt('list@example.com').code, 550)
        assert.deepEqual(rcpt_to(), [])
    })
})
