'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const constants = require('@haraka/constants')
const { Address } = require('@haraka/email-address')

const lanes = require('../lanes')
const plugins = require('../plugins')
const connection = require('../connection')
const outbound = require('../outbound')
const Server = require('../server')
const util_hmailitem = require('./fixtures/util_hmailitem')

const outbound_context = { TODOItem: outbound.TODOItem, exports: outbound }

function rcpt(addr, lane, lane_key) {
    const a = new Address(`<${addr}>`)
    if (lane) a.lane = lane
    if (lane_key !== undefined) a.lane_key = lane_key
    return a
}

function owner(name, opts) {
    const p = new plugins.Plugin(name)
    p.register_lane(opts)
    return p
}

let saved
beforeEach(() => {
    saved = {
        lanes: plugins.registered_lanes,
        hooks: plugins.registered_hooks,
        plugins: plugins.registered_plugins,
        run_hooks: plugins.run_hooks,
        send_trans_email: outbound.send_trans_email,
    }
    plugins.registered_lanes = Object.assign(Object.create(null), saved.lanes)
    plugins.registered_hooks = {}
    plugins.registered_plugins = {}
})
afterEach(() => {
    plugins.registered_lanes = saved.lanes
    plugins.registered_hooks = saved.hooks
    plugins.registered_plugins = saved.plugins
    plugins.run_hooks = saved.run_hooks
    outbound.send_trans_email = saved.send_trans_email
})

describe('lanes.assign', () => {
    it('puts a recipient in the lane of the owner that accepted it', () => {
        const dovecot = owner('dovecot')
        const r = rcpt('a@example.com')
        assert.equal(lanes.assign({ rcpt_to: [r] }, r, dovecot), undefined)
        assert.equal(r.lane, 'dovecot')
    })

    it('sets no lane for a plugin that owns none', () => {
        const r = rcpt('a@example.com')
        lanes.assign({ rcpt_to: [r] }, r, new plugins.Plugin('rcpt_to.in_host_list'))
        assert.equal(r.lane, undefined)
    })

    it('keeps a lane the accepting plugin named', () => {
        const r = rcpt('a@example.com', 'discard')
        lanes.assign({ rcpt_to: [r] }, r, new plugins.Plugin('aliases'))
        assert.equal(r.lane, 'discard')
    })

    it('drops a lane when no plugin accepted the recipient', () => {
        const r = rcpt('a@example.com', 'dovecot', 'k')
        lanes.assign({ rcpt_to: [r] }, r, undefined)
        assert.equal(r.lane, undefined)
        assert.equal(r.lane_key, undefined)
    })

    it('defers a recipient named into a lane nobody owns', () => {
        const r = rcpt('a@example.com', 'nope')
        assert.equal(lanes.assign({ rcpt_to: [r] }, r, new plugins.Plugin('aliases')), 'lane nope is not available')
        assert.equal(r.lane, undefined)
    })

    it('defers a recipient whose lane would share a message with an exclusive lane', () => {
        const fwd = owner('smtp_forward', { consumer: true, exclusive: true })
        const dovecot = owner('dovecot')
        const first = rcpt('a@example.com', 'smtp_forward')
        const second = rcpt('b@example.com')
        assert.equal(lanes.assign({ rcpt_to: [first, second] }, second, dovecot), 'Split transaction, retry soon')

        const third = rcpt('c@example.com', 'dovecot')
        const fourth = rcpt('d@example.com')
        assert.equal(lanes.assign({ rcpt_to: [third, fourth] }, fourth, fwd), 'Split transaction, retry soon')
    })

    it('lets an exclusive lane take more of its own recipients and laneless ones', () => {
        const fwd = owner('smtp_forward', { consumer: true, exclusive: true })
        const laneless = rcpt('a@example.com')
        const first = rcpt('b@example.com', 'smtp_forward')
        const second = rcpt('c@example.com')
        assert.equal(lanes.assign({ rcpt_to: [laneless, first, second] }, second, fwd), undefined)
        assert.equal(second.lane, 'smtp_forward')
    })

    it('finds no lane in a name inherited from Object', () => {
        const r = rcpt('a@example.com', 'constructor')
        assert.equal(
            lanes.assign({ rcpt_to: [r] }, r, new plugins.Plugin('aliases')),
            'lane constructor is not available',
        )
    })

    it('ignores exclusive for a lane that is not a consumer', () => {
        owner('dovecot', { exclusive: true })
        assert.equal(plugins.registered_lanes.dovecot.exclusive, false)
    })
})

describe('lanes.shares', () => {
    beforeEach(() => {
        owner('dovecot')
        owner('queue/qmail-queue', { consumer: true })
        owner('smtp_forward', { consumer: true, exclusive: true })
    })

    it('is undefined when no recipient has a lane', () => {
        assert.equal(lanes.shares({ rcpt_to: [rcpt('a@example.com')] }, false), undefined)
    })

    it('splits recipients into consumers, laneless and outbound, outbound last', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const q = rcpt('b@example.com', 'queue/qmail-queue')
        const x = rcpt('c@example.com', 'discard')
        const n = rcpt('d@example.net')
        assert.deepEqual(lanes.shares({ rcpt_to: [d, q, x, n] }, false), [
            { kind: 'consumer', lane: 'queue/qmail-queue', rcpts: [q] },
            { kind: 'consumer', lane: 'discard', rcpts: [x] },
            { kind: 'inbound', rcpts: [n] },
            { kind: 'outbound', rcpts: [d] },
        ])
    })

    it('marks laneless recipients of a relaying client as relayed', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const n = rcpt('d@example.net')
        assert.equal(lanes.shares({ rcpt_to: [d, n] }, true)[0].kind, 'relay')
    })

    it('gives an exclusive lane every recipient', () => {
        const n = rcpt('a@example.net')
        const f = rcpt('b@example.com', 'smtp_forward')
        assert.deepEqual(lanes.shares({ rcpt_to: [n, f] }, false), [
            { kind: 'consumer', lane: 'smtp_forward', rcpts: [n, f] },
        ])
    })
})

describe('plugins.run_hooks for one plugin', () => {
    it("runs only the named plugin's hooks", () => {
        const ran = []
        for (const name of ['first', 'dovecot']) {
            const p = new plugins.Plugin(name)
            p.hook_get_mx = (next) => {
                ran.push(name)
                next()
            }
            plugins.registered_plugins[name] = p
            ;(plugins.registered_hooks.get_mx ??= []).push({ plugin: name, method: 'hook_get_mx' })
        }
        const hmail = { logdebug() {}, loginfo() {}, get_mx_respond() {} }
        plugins.run_hooks('get_mx', hmail, 'example.com', 'dovecot')
        assert.deepEqual(ran, ['dovecot'])
    })

    it('tells the respond method which plugin answered', () => {
        const p = new plugins.Plugin('dovecot')
        p.hook_rcpt = (next) => next(constants.ok)
        plugins.registered_plugins.dovecot = p
        plugins.registered_hooks.rcpt = [{ plugin: 'dovecot', method: 'hook_rcpt' }]
        let answered
        const conn = {
            logdebug() {},
            loginfo() {},
            rcpt_respond(retval, msg, params, plugin) {
                answered = plugin
            },
        }
        plugins.run_hooks('rcpt', conn, [])
        assert.equal(answered, p)
    })
})

describe('connection', () => {
    let conn
    let calls

    beforeEach(() => {
        owner('dovecot')
        owner('queue/qmail-queue', { consumer: true })
        conn = connection.createConnection(
            { destroy() {}, pause() {}, resume() {} },
            { address: () => null },
            Server.cfg,
        )
        calls = { hooks: [], respond: [], outbound: [] }
        conn.init_transaction()
        conn.transaction.mail_from = new Address('<from@example.org>')
        conn.respond = (code, msg, cb) => {
            calls.respond.push({ code, msg })
            if (cb) cb()
        }
        conn.reset_transaction = (cb) => cb && cb()
    })

    describe('rcpt_respond', () => {
        it('records the lane of the plugin that answered OK', () => {
            const r = rcpt('a@example.com')
            conn.transaction.rcpt_to.push(r)
            plugins.run_hooks = (hook) => calls.hooks.push(hook)
            conn.rcpt_respond(
                constants.ok,
                '',
                [r],
                plugins.registered_plugins.dovecot ?? new plugins.Plugin('dovecot'),
            )
            assert.equal(r.lane, 'dovecot')
            assert.deepEqual(calls.hooks, ['rcpt_ok'])
        })

        it('sets no lane when a relaying client is accepted by default', () => {
            conn.relaying = true
            const r = rcpt('a@example.net', 'dovecot')
            conn.transaction.rcpt_to.push(r)
            plugins.run_hooks = () => {}
            conn.rcpt_respond(constants.cont, '', [r], new plugins.Plugin('dovecot'))
            assert.equal(r.lane, undefined)
        })

        it('defers a recipient that conflicts with an exclusive lane', () => {
            owner('smtp_forward', { consumer: true, exclusive: true })
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'smtp_forward'))
            const r = rcpt('b@example.com')
            conn.transaction.rcpt_to.push(r)
            plugins.run_hooks = (hook) => calls.hooks.push(hook)
            conn.rcpt_respond(constants.ok, '', [r], new plugins.Plugin('dovecot'))
            assert.deepEqual(calls.respond, [{ code: 450, msg: 'Split transaction, retry soon' }])
            assert.equal(conn.transaction.rcpt_to.length, 1)
            assert.deepEqual(calls.hooks, [])
        })
    })

    describe('queue_by_lane', () => {
        function stub_queue_hooks(replies) {
            plugins.run_hooks = (hook, object, params, only) => {
                calls.hooks.push({ hook, only, rcpts: object.transaction?.rcpt_to.map(String) })
                if (hook === 'queue_ok') return object.respond(250, params)
                const reply = replies[`${hook}:${only ?? ''}`] ?? constants.ok
                object[`${hook}_respond`](reply)
            }
            outbound.send_trans_email = (txn, next) => {
                calls.outbound.push(txn.rcpt_to.map(String))
                next(constants.ok, 'Message Queued')
            }
        }

        it('runs queue hooks as before when no recipient has a lane', () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com'))
            stub_queue_hooks({})
            conn.queue_by_lane()
            assert.deepEqual(
                calls.hooks.map((h) => h.hook),
                ['queue', 'queue_ok'],
            )
            assert.deepEqual(calls.outbound, [])
        })

        it("hands each share its own recipients, then restores the message's", () => {
            const all = [
                rcpt('a@example.com', 'dovecot'),
                rcpt('b@example.com', 'queue/qmail-queue'),
                rcpt('c@example.com', 'discard'),
                rcpt('d@example.com'),
            ]
            conn.transaction.rcpt_to.push(...all)
            stub_queue_hooks({})
            conn.queue_by_lane()
            assert.deepEqual(calls.hooks.slice(0, 2), [
                { hook: 'queue', only: 'queue/qmail-queue', rcpts: ['<b@example.com>'] },
                { hook: 'queue', only: undefined, rcpts: ['<d@example.com>'] },
            ])
            assert.deepEqual(calls.outbound, [['<a@example.com>']])
            assert.equal(calls.respond.at(-1).code, 250)
            assert.deepEqual(conn.transaction.rcpt_to, all)
            assert.equal(conn.lane_queue, null)
        })

        it('sends relayed recipients no queue_outbound hook took to outbound with the laned ones', () => {
            conn.relaying = true
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('d@example.net'))
            stub_queue_hooks({ 'queue_outbound:': constants.cont })
            conn.queue_by_lane()
            assert.deepEqual(calls.outbound, [['<a@example.com>', '<d@example.net>']])
            assert.equal(calls.respond.at(-1).code, 250)
        })

        it('replies with the first share that fails and stops there', () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com', 'queue/qmail-queue'))
            stub_queue_hooks({ 'queue:queue/qmail-queue': constants.denysoft })
            conn.queue_by_lane()
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 450)
            assert.equal(conn.transaction.rcpt_to.length, 2)
        })

        it('defers inbound recipients that no queue hook took', () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('d@example.com'))
            stub_queue_hooks({ 'queue:': constants.cont })
            conn.queue_by_lane()
            assert.equal(calls.respond.at(-1).code, 451)
        })
    })
})

describe('outbound', () => {
    const { queue_dir } = require('../outbound/queue')
    beforeEach(() => fs.promises.mkdir(queue_dir, { recursive: true }))
    afterEach(() => fs.promises.rm(queue_dir, { recursive: true, force: true }))

    it('writes the lane and key into the queue file and reads them back', (t, done) => {
        owner('dovecot')
        util_hmailitem.newMockHMailItem(
            outbound_context,
            done,
            { mail_recipients: [rcpt('a@domain', 'dovecot', { user: 'a' })] },
            (hmail) => {
                assert.equal(hmail.todo.lane, 'dovecot')
                assert.deepEqual(hmail.todo.lane_key, { user: 'a' })
                done()
            },
        )
    })

    it("asks only the lane owner's get_mx", (t, done) => {
        owner('dovecot')
        util_hmailitem.newMockHMailItem(
            outbound_context,
            done,
            { mail_recipients: [rcpt('a@domain', 'dovecot')] },
            (hmail) => {
                plugins.run_hooks = (hook, object, params, only) => {
                    assert.deepEqual([hook, params, only], ['get_mx', 'domain', 'dovecot'])
                    done()
                }
                hmail.get_mx()
            },
        )
    })

    it('defers when the lane owner gives no route, never asking DNS', (t, done) => {
        owner('dovecot')
        util_hmailitem.newMockHMailItem(
            outbound_context,
            done,
            { mail_recipients: [rcpt('a@domain', 'dovecot')] },
            (hmail) => {
                hmail.found_mx = () => assert.fail('no DNS for a lane')
                hmail.temp_fail = (err) => {
                    assert.equal(err, 'Lane dovecot has no route for domain')
                    done()
                }
                hmail.get_mx_respond(constants.cont)
            },
        )
    })

    it('defers a lane that no plugin owns', (t, done) => {
        util_hmailitem.newMockHMailItem(
            outbound_context,
            done,
            { mail_recipients: [rcpt('a@domain', 'gone')] },
            (hmail) => {
                plugins.run_hooks = () => assert.fail('no get_mx for an orphaned lane')
                hmail.temp_fail = (err) => {
                    assert.equal(err, 'No plugin owns lane gone')
                    assert.equal(hmail.todo.rcpt_to[0].dsn_status, '4.3.0')
                    done()
                }
                hmail.get_mx()
            },
        )
    })
})
