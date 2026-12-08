'use strict'

const { describe, it, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')

const constants = require('@haraka/constants')
const { Address } = require('@haraka/email-address')

const lanes = require('../lanes.mjs')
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
        assert.equal(lanes.assign(r, dovecot), undefined)
        assert.equal(r.lane, 'dovecot')
    })

    it('sets no lane for a plugin that owns none', () => {
        const r = rcpt('a@example.com')
        lanes.assign(r, new plugins.Plugin('rcpt_to.in_host_list'))
        assert.equal(r.lane, undefined)
    })

    it('takes the lane and key the accepting plugin named', () => {
        owner('dovecot')
        const r = rcpt('a@example.com')
        lanes.assign(r, new plugins.Plugin('aliases'), { lane: 'dovecot', key: 'k' })
        assert.deepEqual([r.lane, r.lane_key], ['dovecot', 'k'])
    })

    it("takes a key for the owner's own lane", () => {
        const r = rcpt('a@example.com')
        lanes.assign(r, owner('dovecot'), { key: 'k' })
        assert.deepEqual([r.lane, r.lane_key], ['dovecot', 'k'])
    })

    it('warns about a key from a plugin that names and owns no lane', () => {
        const aliases = new plugins.Plugin('aliases')
        const warnings = []
        aliases.logwarn = (msg) => warnings.push(msg)
        const r = rcpt('a@example.com')
        lanes.assign(r, aliases, { key: 'k' })
        assert.deepEqual([r.lane, r.lane_key], [undefined, undefined])
        assert.equal(warnings.length, 1)
    })

    it('clears a lane set on the recipient by a plugin that did not accept it', () => {
        const r = rcpt('a@example.com', 'discard', 'k')
        lanes.assign(r, new plugins.Plugin('rcpt_to.in_host_list'))
        assert.deepEqual([r.lane, r.lane_key], [undefined, undefined])
    })

    it('drops a lane when no plugin accepted the recipient', () => {
        const r = rcpt('a@example.com', 'dovecot', 'k')
        lanes.assign(r, undefined)
        assert.equal(r.lane, undefined)
        assert.equal(r.lane_key, undefined)
    })

    it('defers a recipient named into a lane nobody owns', () => {
        const r = rcpt('a@example.com')
        assert.equal(lanes.assign(r, new plugins.Plugin('aliases'), { lane: 'nope' }), 'lane nope is not available')
        assert.equal(r.lane, undefined)
    })

    it('finds no lane in a name inherited from Object', () => {
        const r = rcpt('a@example.com')
        assert.equal(
            lanes.assign(r, new plugins.Plugin('aliases'), { lane: 'constructor' }),
            'lane constructor is not available',
        )
    })
})

describe('lanes.shares', () => {
    beforeEach(() => {
        owner('dovecot')
        owner('smtp_forward', { exclusive: true })
    })

    it('is undefined when no recipient has a lane', () => {
        assert.equal(lanes.shares({ rcpt_to: [rcpt('a@example.com')] }, false), undefined)
    })

    it('splits recipients into discard, laneless and outbound, outbound last', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const x = rcpt('c@example.com', 'discard')
        const n = rcpt('d@example.net')
        assert.deepEqual(lanes.shares({ rcpt_to: [d, x, n] }, false), [
            { kind: 'discard', rcpts: [x] },
            { kind: 'inbound', rcpts: [n] },
            { kind: 'outbound', rcpts: [d] },
        ])
    })

    it('marks laneless recipients of a relaying client as relayed', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const n = rcpt('d@example.net')
        assert.equal(lanes.shares({ rcpt_to: [d, n] }, true)[1].kind, 'relay')
    })

    it('queues an exclusive lane that shares the message with another lane', () => {
        const f = rcpt('a@fwd.test', 'smtp_forward')
        const d = rcpt('b@example.com', 'dovecot')
        const o = rcpt('c@example.net', 'outbound')
        const n = rcpt('d@example.com')
        const x = rcpt('e@example.com', 'discard')
        assert.deepEqual(lanes.shares({ rcpt_to: [f, d, o, n, x] }, false), [
            { kind: 'discard', rcpts: [x] },
            { kind: 'inbound', rcpts: [n] },
            { kind: 'outbound', rcpts: [f, d, o] },
        ])
    })

    it('gives an exclusive lane every recipient but the discarded', () => {
        const n = rcpt('a@example.net')
        const f = rcpt('b@example.com', 'smtp_forward')
        const x = rcpt('c@example.com', 'discard')
        assert.deepEqual(lanes.shares({ rcpt_to: [n, f, x] }, false), [
            { kind: 'discard', rcpts: [x] },
            { kind: 'exclusive', lane: 'smtp_forward', rcpts: [n, f] },
        ])
    })
})

describe('lanes.unrouted', () => {
    const txn = { uuid: 'u', mail_from: new Address('<s@example.org>'), notes: {} }
    let asked

    beforeEach(() => {
        owner('dovecot')
        asked = []
        plugins.run_hooks = (hook, check, domain, select) => {
            asked.push([
                select('dovecot') && !select('other'),
                check.todo.lane_key,
                domain,
                check.todo.rcpt_to.map(String),
            ])
            const answers = { none: constants.cont, refused: constants.deny }
            check.get_mx_respond(answers[check.todo.lane_key] ?? constants.ok)
        }
    })

    it("asks the owner's get_mx once per lane, key and domain, skipping recipients routed by DNS", async () => {
        const rcpts = [
            rcpt('a@example.com', 'dovecot', 'k1'),
            rcpt('b@example.com', 'dovecot', 'k1'),
            rcpt('c@example.com', 'dovecot', 'k2'),
            rcpt('d@example.net'),
            rcpt('e@example.net', 'outbound'),
        ]
        assert.equal(await lanes.unrouted(txn, rcpts), undefined)
        assert.deepEqual(asked, [
            [true, 'k1', 'example.com', ['<a@example.com>', '<b@example.com>']],
            [true, 'k2', 'example.com', ['<c@example.com>']],
        ])
    })

    it('names the first lane its owner has no route for', async () => {
        const rcpts = [rcpt('a@example.com', 'dovecot', 'none')]
        assert.deepEqual(await lanes.unrouted(txn, rcpts), {
            retval: constants.cont,
            msg: 'Lane dovecot has no route for example.com',
        })
    })

    it("refuses the message when the owner's get_mx denies it", async () => {
        const rcpts = [rcpt('a@example.com', 'dovecot', 'refused')]
        assert.equal((await lanes.unrouted(txn, rcpts)).retval, constants.deny)
    })

    it('names a lane no plugin owns, without asking', async () => {
        assert.deepEqual(await lanes.unrouted(txn, [rcpt('a@example.com', 'gone')]), {
            retval: constants.cont,
            msg: 'No plugin owns lane gone',
        })
        assert.deepEqual(asked, [])
    })
})

describe('plugins.run_hooks', () => {
    it('runs only the hooks of the plugins it selects', () => {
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
        plugins.run_hooks('get_mx', hmail, 'example.com', lanes.owned_by('dovecot'))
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
        owner('smtp_forward', { exclusive: true })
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

        it('takes the lane from the OK answer, which is no reply text', () => {
            const r = rcpt('a@example.com')
            conn.transaction.rcpt_to.push(r)
            plugins.run_hooks = () => {}
            conn.rcpt_respond(constants.ok, { lane: 'discard' }, [r], new plugins.Plugin('aliases'))
            assert.equal(r.lane, 'discard')
            assert.equal(conn.last_rcpt_msg, undefined)
        })

        it('sets no lane when a relaying client is accepted by default', () => {
            conn.relaying = true
            const r = rcpt('a@example.net', 'dovecot')
            conn.transaction.rcpt_to.push(r)
            plugins.run_hooks = () => {}
            conn.rcpt_respond(constants.cont, '', [r], new plugins.Plugin('dovecot'))
            assert.equal(r.lane, undefined)
        })

        it('accepts a recipient beside an exclusive lane', () => {
            conn.transaction.rcpt_to.push(rcpt('a@fwd.test', 'smtp_forward'))
            const r = rcpt('b@example.com')
            conn.transaction.rcpt_to.push(r)
            plugins.run_hooks = (hook) => calls.hooks.push(hook)
            conn.rcpt_respond(constants.ok, '', [r], new plugins.Plugin('dovecot'))
            assert.equal(r.lane, 'dovecot')
            assert.deepEqual(calls.hooks, ['rcpt_ok'])
        })
    })

    describe('queue_by_lane', () => {
        function stub_queue_hooks(replies) {
            plugins.run_hooks = (hook, object, params, select) => {
                const only = select ? ['dovecot', 'smtp_forward', 'queue/test'].filter(select).join() : 'all'
                calls.hooks.push({ hook, only, rcpts: object.transaction?.rcpt_to.map(String) })
                if (hook === 'queue_ok') return object.respond(250, params)
                const reply = replies[`${hook}:${only}`] ?? constants.ok
                object[`${hook}_respond`](reply)
            }
            outbound.send_trans_email = (txn, next) => {
                calls.outbound.push(txn.rcpt_to.map(String))
                next(constants.ok, 'Message Queued')
            }
        }

        async function queue() {
            conn.queue_by_lane()
            await new Promise(setImmediate)
        }

        it('runs queue hooks as before when no recipient has a lane', async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com'))
            stub_queue_hooks({})
            await queue()
            assert.deepEqual(calls.hooks[0], { hook: 'queue', only: 'queue/test', rcpts: ['<a@example.com>'] })
            assert.equal(calls.hooks[1].hook, 'queue_ok')
            assert.deepEqual(calls.outbound, [])
        })

        it("hands each share its own recipients, then restores the message's", async () => {
            const all = [rcpt('a@example.com', 'dovecot'), rcpt('c@example.com', 'discard'), rcpt('d@example.com')]
            conn.transaction.rcpt_to.push(...all)
            stub_queue_hooks({})
            await queue()
            assert.deepEqual(
                calls.hooks.find((h) => h.hook === 'queue'),
                { hook: 'queue', only: 'queue/test', rcpts: ['<d@example.com>'] },
            )
            assert.deepEqual(calls.outbound, [['<a@example.com>']])
            assert.equal(calls.respond.at(-1).code, 250)
            assert.deepEqual(conn.transaction.rcpt_to, all)
            assert.equal(conn.lane_queue, null)
        })

        it('sends relayed recipients no queue_outbound hook took to outbound with the laned ones', async () => {
            conn.relaying = true
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('d@example.net'))
            stub_queue_hooks({ 'queue_outbound:queue/test': constants.cont })
            await queue()
            assert.deepEqual(calls.outbound, [['<a@example.com>', '<d@example.net>']])
            assert.equal(calls.respond.at(-1).code, 250)
        })

        it('routes and queues an exclusive lane that shares the message', async () => {
            conn.transaction.rcpt_to.push(rcpt('a@fwd.test', 'smtp_forward'), rcpt('b@example.com', 'dovecot'))
            stub_queue_hooks({})
            await queue()
            assert.deepEqual(
                calls.hooks.filter((h) => h.hook !== 'queue_ok').map((h) => `${h.hook}:${h.only}`),
                ['get_mx:smtp_forward', 'get_mx:dovecot'],
            )
            assert.deepEqual(calls.outbound, [['<a@fwd.test>', '<b@example.com>']])
            assert.equal(calls.respond.at(-1).code, 250)
        })

        it("runs only an exclusive lane's queue hooks, with every recipient", async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'smtp_forward'), rcpt('d@example.com'))
            stub_queue_hooks({})
            await queue()
            assert.deepEqual(calls.hooks[0], {
                hook: 'queue',
                only: 'smtp_forward',
                rcpts: ['<a@example.com>', '<d@example.com>'],
            })
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 250)
        })

        it('replies with the first share that fails and stops there', async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
            stub_queue_hooks({ 'queue:queue/test': constants.denysoft })
            await queue()
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 450)
            assert.equal(conn.transaction.rcpt_to.length, 2)
        })

        it("defers a message whose lane its owner can't route, before queueing any share", async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
            stub_queue_hooks({ 'get_mx:dovecot': constants.cont })
            await queue()
            assert.deepEqual(
                calls.hooks.map((h) => h.hook),
                ['get_mx'],
            )
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 451)
            assert.match(calls.respond.at(-1).msg, /^Lane dovecot has no route for example.com/)
        })

        it("restores the message's recipients when the transaction resets with a share still out", async () => {
            const all = [rcpt('a@example.com', 'dovecot'), rcpt('b@example.com')]
            conn.transaction.rcpt_to.push(...all)
            const txn = conn.transaction
            stub_queue_hooks({})
            const answer = plugins.run_hooks
            plugins.run_hooks = (hook, ...args) => {
                if (hook !== 'queue') answer(hook, ...args)
            }
            await queue()
            assert.deepEqual(txn.rcpt_to, [all[1]])
            connection.Connection.prototype.reset_transaction.call(conn)
            assert.deepEqual(txn.rcpt_to, all)
            assert.equal(conn.lane_queue, null)
        })

        it('drops a route check that answers after the client disconnected', async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'))
            stub_queue_hooks({})
            plugins.run_hooks = (hook, check) => {
                conn.transaction = null
                check.get_mx_respond(constants.ok)
            }
            await queue()
            assert.deepEqual(calls.outbound, [])
            assert.deepEqual(calls.respond, [])
        })

        it("refuses a message whose lane owner's get_mx denies it, before queueing it", async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'))
            stub_queue_hooks({ 'get_mx:dovecot': constants.deny })
            await queue()
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 550)
        })

        it("sends a relayed exclusive lane its owner's queue_outbound doesn't take to outbound", async () => {
            conn.relaying = true
            conn.transaction.rcpt_to.push(rcpt('a@fwd.test', 'smtp_forward'), rcpt('d@example.net'))
            stub_queue_hooks({ 'queue_outbound:smtp_forward': constants.cont })
            await queue()
            assert.deepEqual(
                calls.hooks.filter((h) => h.hook !== 'queue_ok').map((h) => `${h.hook}:${h.only}`),
                ['queue_outbound:smtp_forward', 'get_mx:smtp_forward'],
            )
            assert.deepEqual(calls.outbound, [['<a@fwd.test>', '<d@example.net>']])
            assert.equal(calls.respond.at(-1).code, 250)
        })

        it('defers a relayed exclusive lane its owner neither takes nor routes', async () => {
            conn.relaying = true
            conn.transaction.rcpt_to.push(rcpt('a@fwd.test', 'smtp_forward'))
            stub_queue_hooks({ 'queue_outbound:smtp_forward': constants.cont, 'get_mx:smtp_forward': constants.cont })
            await queue()
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 451)
        })

        it("defers an inbound exclusive lane its owner's queue hook doesn't take", async () => {
            conn.transaction.rcpt_to.push(rcpt('a@fwd.test', 'smtp_forward'))
            stub_queue_hooks({ 'queue:smtp_forward': constants.cont })
            await queue()
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 451)
        })

        it('defers when the route check throws', async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'))
            stub_queue_hooks({})
            plugins.run_hooks = () => {
                throw new Error('boom')
            }
            await queue()
            assert.deepEqual(calls.outbound, [])
            assert.equal(calls.respond.at(-1).code, 451)
            assert.match(calls.respond.at(-1).msg, /^Route check failed/)
        })

        it('defers inbound recipients that no queue hook took', async () => {
            conn.transaction.rcpt_to.push(rcpt('a@example.com', 'dovecot'), rcpt('d@example.com'))
            stub_queue_hooks({ 'queue:queue/test': constants.cont })
            await queue()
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
                plugins.run_hooks = (hook, object, params, select) => {
                    assert.deepEqual(
                        [hook, params, select('dovecot'), select('other')],
                        ['get_mx', 'domain', true, false],
                    )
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

describe('the outbound lane', () => {
    const { queue_dir } = require('../outbound/queue')
    beforeEach(() => fs.promises.mkdir(queue_dir, { recursive: true }))
    afterEach(() => fs.promises.rm(queue_dir, { recursive: true, force: true }))

    it('is registered with no owner', () => {
        assert.deepEqual(plugins.registered_lanes.outbound, { owner: null, exclusive: false })
    })

    it('goes to outbound with the laned recipients, on an inbound message', () => {
        const o = rcpt('a@example.net', 'outbound')
        const n = rcpt('b@example.com')
        assert.deepEqual(lanes.shares({ rcpt_to: [o, n] }, false), [
            { kind: 'discard', rcpts: [] },
            { kind: 'inbound', rcpts: [n] },
            { kind: 'outbound', rcpts: [o] },
        ])
    })

    for (const lane of ['outbound', undefined]) {
        it(`asks the get_mx hooks of plugins that own no lane, for ${lane ?? 'no'} lane`, (t, done) => {
            owner('dovecot')
            util_hmailitem.newMockHMailItem(
                outbound_context,
                done,
                { mail_recipients: [rcpt('a@domain', lane)] },
                (hmail) => {
                    assert.equal(hmail.todo.lane, lane)
                    plugins.run_hooks = (hook, object, params, select) => {
                        assert.deepEqual(
                            [hook, params, select('dovecot'), select('other')],
                            ['get_mx', 'domain', false, true],
                        )
                        done()
                    }
                    hmail.get_mx()
                },
            )
        })
    }

    // whatever DNS answers, reaching any of these means it was asked
    it('falls back to DNS when no get_mx hook routes it', (t, done) => {
        util_hmailitem.newMockHMailItem(
            outbound_context,
            done,
            { mail_recipients: [rcpt('a@domain', 'outbound')] },
            (hmail) => {
                hmail.defer_lane = (err) => assert.fail(err)
                hmail.found_mx = hmail.bounce = hmail.get_mx_error = () => done()
                hmail.get_mx_respond(constants.cont)
            },
        )
    })
})

describe('alias targets', () => {
    let conn
    let replies

    function register(name, hook_rcpt, lane_opts) {
        const p = new plugins.Plugin(name)
        if (lane_opts) p.register_lane(lane_opts)
        p.hook_rcpt = hook_rcpt
        plugins.registered_plugins[name] = p
        ;(plugins.registered_hooks.rcpt ??= []).push({ plugin: name, method: 'hook_rcpt' })
    }

    function send(to) {
        conn.cmd_rcpt(`TO:<${to}>`)
        return replies.at(-1).code
    }

    beforeEach(() => {
        const aliases = {
            'tap@example.com': ['a@example.com', 'b@fwd.test'],
            'pair@example.com': ['a@example.com', 'c@example.com'],
        }
        register('test_aliases', (next, connection, [r]) => {
            const targets = aliases[r.address]
            if (!targets) return next()
            next(
                constants.ok,
                targets.map((t) => new Address(`<${t}>`)),
            )
        })
        register('dovecot', (next, connection, [r]) => next(r.host === 'example.com' ? constants.ok : undefined), {})
        register('smtp_forward', (next, connection, [r]) => next(r.host === 'fwd.test' ? constants.ok : undefined), {
            exclusive: true,
        })

        conn = connection.createConnection(
            { destroy() {}, pause() {}, resume() {} },
            { address: () => null },
            Server.cfg,
        )
        conn.init_transaction()
        conn.transaction.mail_from = new Address('<from@example.org>')
        replies = []
        conn.respond = (code, msg, cb) => {
            replies.push({ code, msg })
            if (cb) cb()
        }
    })

    it('puts each target in the lane of the plugin that accepts it', () => {
        assert.equal(send('pair@example.com'), 250)
        assert.deepEqual(
            conn.transaction.rcpt_to.map((r) => [r.address, r.lane]),
            [
                ['a@example.com', 'dovecot'],
                ['c@example.com', 'dovecot'],
            ],
        )
    })

    it('copies the targets, so a lane is never written on an Address the plugin keeps', () => {
        const kept = new Address('<a@example.com>')
        register('cached_aliases', (next, connection, [r]) =>
            r.host === 'cache.test' ? next(constants.ok, [kept]) : next(),
        )
        assert.equal(send('list@cache.test'), 250)
        assert.equal(conn.transaction.rcpt_to[0].lane, 'dovecot')
        assert.equal(kept.lane, undefined)
    })

    it('accepts targets in an exclusive lane and another lane', () => {
        assert.equal(send('tap@example.com'), 250)
        assert.deepEqual(
            conn.transaction.rcpt_to.map((r) => [r.address, r.lane]),
            [
                ['a@example.com', 'dovecot'],
                ['b@fwd.test', 'smtp_forward'],
            ],
        )
    })
})
