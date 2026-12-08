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

// a plugin loaded as Haraka loads one: its hooks run through plugins.run_hooks
function plugin(name, hooks, lane_opts) {
    const p = new plugins.Plugin(name)
    p.timeout = 0
    if (lane_opts) p.register_lane(lane_opts)
    for (const [hook, fn] of Object.entries(hooks)) {
        p[`hook_${hook}`] = fn
        ;(plugins.registered_hooks[hook] ??= []).push({ plugin: name, method: `hook_${hook}` })
    }
    plugins.registered_plugins[name] = p
    return p
}

function newConnection() {
    const conn = connection.createConnection(
        { destroy() {}, pause() {}, resume() {} },
        { address: () => null },
        Server.cfg,
    )
    conn.init_transaction()
    conn.transaction.mail_from = new Address('<from@example.org>')
    conn.replies = []
    conn.respond = (code, msg, cb) => {
        conn.replies.push({ code, msg })
        if (cb) cb()
    }
    return conn
}

let saved
beforeEach(() => {
    saved = {
        lanes: plugins.registered_lanes,
        hooks: plugins.registered_hooks,
        plugins: plugins.registered_plugins,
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
        assert.deepEqual([r.lane, r.lane_key], [undefined, undefined])
    })

    it('defers a recipient named into a lane nobody owns', () => {
        const r = rcpt('a@example.com')
        assert.equal(lanes.assign(r, new plugins.Plugin('aliases'), { lane: 'nope' }), 'lane nope is not available')
        assert.equal(r.lane, undefined)
    })

    it('finds no lane in a name inherited from Object, or in the bounce lane only core sets', () => {
        for (const name of ['constructor', 'bounce']) {
            const r = rcpt('a@example.com')
            assert.equal(
                lanes.assign(r, new plugins.Plugin('aliases'), { lane: name }),
                `lane ${name} is not available`,
            )
        }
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

    it('splits recipients into discard, outbound and laneless, in that order', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const x = rcpt('c@example.com', 'discard')
        const n = rcpt('d@example.net')
        assert.deepEqual(lanes.shares({ rcpt_to: [d, x, n] }, false), [
            { kind: 'discard', rcpts: [x] },
            { kind: 'outbound', rcpts: [d] },
            { kind: 'inbound', rcpts: [n] },
        ])
    })

    it('marks laneless recipients of a relaying client as relayed', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const n = rcpt('d@example.net')
        assert.equal(lanes.shares({ rcpt_to: [d, n] }, true)[2].kind, 'relay')
    })

    it('queues an exclusive lane that shares the message with another lane', () => {
        const f = rcpt('a@fwd.test', 'smtp_forward')
        const d = rcpt('b@example.com', 'dovecot')
        const o = rcpt('c@example.net', 'outbound')
        const n = rcpt('d@example.com')
        const x = rcpt('e@example.com', 'discard')
        assert.deepEqual(lanes.shares({ rcpt_to: [f, d, o, n, x] }, false), [
            { kind: 'discard', rcpts: [x] },
            { kind: 'outbound', rcpts: [f, d, o] },
            { kind: 'inbound', rcpts: [n] },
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
    const answers = { none: constants.cont, refused: constants.deny }
    let asked

    beforeEach(() => {
        asked = []
        plugin('other', {
            get_mx(next) {
                asked.push('other')
                next(constants.ok, 'mx.other')
            },
        })
        plugin(
            'dovecot',
            {
                get_mx(next, hmail, domain) {
                    asked.push([hmail.todo.lane_key, domain, hmail.todo.rcpt_to.map(String)])
                    next(answers[hmail.todo.lane_key] ?? constants.ok, 'mx.dovecot')
                },
            },
            {},
        )
    })

    it("asks only the owner's get_mx, once per lane, key and domain, skipping recipients routed by DNS", async () => {
        const rcpts = [
            rcpt('a@example.com', 'dovecot', 'k1'),
            rcpt('b@example.com', 'dovecot', 'k1'),
            rcpt('c@example.com', 'dovecot', 'k2'),
            rcpt('d@example.net'),
            rcpt('e@example.net', 'outbound'),
        ]
        assert.equal(await lanes.unrouted(txn, rcpts), undefined)
        assert.deepEqual(asked, [
            ['k1', 'example.com', ['<a@example.com>', '<b@example.com>']],
            ['k2', 'example.com', ['<c@example.com>']],
        ])
    })

    it('names the first lane its owner has no route for', async () => {
        const rcpts = [rcpt('a@example.com', 'dovecot', 'none')]
        assert.equal(await lanes.unrouted(txn, rcpts), 'Lane dovecot has no route for example.com')
    })

    it("counts an owner's DENY as no route", async () => {
        const rcpts = [rcpt('a@example.com', 'dovecot', 'refused')]
        assert.equal(await lanes.unrouted(txn, rcpts), 'Lane dovecot has no route for example.com')
    })

    it('names a lane no plugin owns, without asking', async () => {
        assert.equal(await lanes.unrouted(txn, [rcpt('a@example.com', 'gone')]), 'No plugin owns lane gone')
        assert.deepEqual(asked, [])
    })
})

describe('plugins.run_hooks', () => {
    it('runs only the hooks of the plugins it selects', () => {
        const ran = []
        for (const name of ['first', 'dovecot']) {
            plugin(name, {
                get_mx(next) {
                    ran.push(name)
                    next()
                },
            })
        }
        const hmail = { logdebug() {}, loginfo() {}, get_mx_respond() {} }
        plugins.run_hooks('get_mx', hmail, 'example.com', lanes.owned_by('dovecot'))
        assert.deepEqual(ran, ['dovecot'])
    })

    it('tells the respond method which plugin answered', () => {
        const p = plugin('dovecot', { rcpt: (next) => next(constants.ok) })
        let answered
        const conn = {
            logdebug() {},
            loginfo() {},
            rcpt_respond(retval, msg, params, by) {
                answered = by
            },
        }
        plugins.run_hooks('rcpt', conn, [])
        assert.equal(answered, p)
    })
})

describe('at RCPT', () => {
    let conn

    function send(to) {
        conn.cmd_rcpt(`TO:<${to}>`)
        return conn.replies.at(-1)
    }

    function lanes_of() {
        return conn.transaction.rcpt_to.map((r) => [r.address, r.lane])
    }

    beforeEach(() => {
        const aliases = {
            'tap@example.com': ['a@example.com', 'b@fwd.test'],
            'pair@example.com': ['a@example.com', 'c@example.com'],
        }
        plugin('test_aliases', {
            rcpt(next, connection, [r]) {
                const targets = aliases[r.address]
                if (!targets) return next()
                next(
                    constants.ok,
                    targets.map((t) => new Address(`<${t}>`)),
                )
            },
        })
        plugin('lane_namer', {
            rcpt(next, connection, [r]) {
                if (r.host === 'drop.test') return next(constants.ok, { lane: 'discard' })
                if (r.host === 'gone.test') return next(constants.ok, { lane: 'gone' })
                next()
            },
        })
        plugin('dovecot', { rcpt: (next, c, [r]) => next(r.host === 'example.com' ? constants.ok : undefined) }, {})
        plugin(
            'smtp_forward',
            { rcpt: (next, c, [r]) => next(r.host === 'fwd.test' ? constants.ok : undefined) },
            {
                exclusive: true,
            },
        )
        conn = newConnection()
    })

    it('records the lane of the plugin that answered OK', () => {
        assert.equal(send('a@example.com').code, 250)
        assert.deepEqual(lanes_of(), [['a@example.com', 'dovecot']])
    })

    it('takes the lane from the OK answer, which is no reply text', () => {
        const reply = send('x@drop.test')
        assert.equal(reply.code, 250)
        assert.match(reply.msg, /x@drop.test/)
        assert.deepEqual(lanes_of(), [['x@drop.test', 'discard']])
    })

    it('defers a recipient named into a lane nobody owns, without naming the lane', () => {
        const reply = send('x@gone.test')
        assert.equal(reply.code, 450)
        assert.doesNotMatch(reply.msg, /lane/)
        assert.deepEqual(conn.transaction.rcpt_to, [])
    })

    it('sets no lane when a relaying client is accepted by default', () => {
        conn.relaying = true
        assert.equal(send('x@example.net').code, 250)
        assert.deepEqual(lanes_of(), [['x@example.net', undefined]])
    })

    it('accepts a recipient beside an exclusive lane', () => {
        assert.equal(send('f@fwd.test').code, 250)
        assert.equal(send('a@example.com').code, 250)
        assert.deepEqual(lanes_of(), [
            ['f@fwd.test', 'smtp_forward'],
            ['a@example.com', 'dovecot'],
        ])
    })

    it('puts each alias target in the lane of the plugin that accepts it', () => {
        assert.equal(send('pair@example.com').code, 250)
        assert.deepEqual(lanes_of(), [
            ['a@example.com', 'dovecot'],
            ['c@example.com', 'dovecot'],
        ])
    })

    it('copies alias targets, so a lane is never written on an Address the plugin keeps', () => {
        const kept = new Address('<a@example.com>')
        plugin('cached_aliases', {
            rcpt: (next, c, [r]) => (r.host === 'cache.test' ? next(constants.ok, [kept]) : next()),
        })
        assert.equal(send('list@cache.test').code, 250)
        assert.deepEqual(lanes_of(), [['a@example.com', 'dovecot']])
        assert.equal(kept.lane, undefined)
    })

    it('accepts alias targets in an exclusive lane and another lane', () => {
        assert.equal(send('tap@example.com').code, 250)
        assert.deepEqual(lanes_of(), [
            ['a@example.com', 'dovecot'],
            ['b@fwd.test', 'smtp_forward'],
        ])
    })
})

describe('the queue step', () => {
    let conn
    let seen
    let queued
    let answers

    // each plugin records what it saw, then answers from `answers`, or as its kind does
    function recorder(name, hook, fallback) {
        return (next, connection) => {
            const rcpts = hook === 'get_mx' ? connection.todo.rcpt_to : connection.transaction.rcpt_to
            seen.push(`${name}:${hook} ${rcpts.map((r) => r.address).join(',')}`)
            const answer = answers[`${name}:${hook}`] ?? fallback
            if (typeof answer === 'function') return answer(next)
            next(...answer)
        }
    }

    function load(name, hooks, lane_opts) {
        const fns = {}
        for (const [hook, fallback] of Object.entries(hooks)) fns[hook] = recorder(name, hook, fallback)
        plugin(name, fns, lane_opts)
    }

    async function queue() {
        conn.queue_by_lane()
        for (let i = 0; i < 20 && !conn.replies.length; i++) await new Promise(setImmediate)
        return conn.replies.at(-1)
    }

    beforeEach(() => {
        seen = []
        queued = []
        answers = {}
        // config order: a check that answers CONT, the lane owners, then a sink
        load('karma', { queue: [constants.cont], queue_outbound: [constants.cont] })
        load('dovecot', { get_mx: [constants.ok, 'lmtp.local'] }, {})
        load(
            'smtp_forward',
            {
                get_mx: [constants.ok, 'fwd.local'],
                queue: [constants.ok, 'forwarded as ABC'],
                queue_outbound: [constants.ok, 'forwarded as DEF'],
            },
            { exclusive: true },
        )
        load('qmail-queue', { queue: [constants.ok, 'qmail queued'] })
        outbound.send_trans_email = (txn, next) => {
            queued.push(txn.rcpt_to.map((r) => (r.lane === 'bounce' ? `bounce ${r.address}` : r.address)))
            next(constants.ok, 'Message Queued')
        }
        conn = newConnection()
        conn.reset_transaction = (cb) => cb && cb()
    })

    function message(...rcpts) {
        conn.transaction.rcpt_to.push(...rcpts)
        return rcpts
    }

    it('runs queue hooks as before when no recipient has a lane', async () => {
        message(rcpt('a@example.com'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen, ['karma:queue a@example.com', 'qmail-queue:queue a@example.com'])
        assert.deepEqual(queued, [])
    })

    it("hands each share its own recipients, then restores the message's", async () => {
        const all = message(rcpt('a@example.com', 'dovecot'), rcpt('c@example.com', 'discard'), rcpt('d@example.com'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen, [
            'dovecot:get_mx a@example.com',
            'karma:queue d@example.com',
            'qmail-queue:queue d@example.com',
        ])
        assert.deepEqual(queued, [['a@example.com']])
        assert.deepEqual(conn.transaction.rcpt_to, all)
        assert.equal(conn.lane_queue, null)
    })

    it('sends relayed recipients that no queue_outbound hook takes to outbound', async () => {
        conn.relaying = true
        message(rcpt('a@example.com', 'dovecot'), rcpt('d@example.net'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(queued, [['a@example.com'], ['d@example.net']])
    })

    it('routes and queues an exclusive lane that shares the message', async () => {
        message(rcpt('a@fwd.test', 'smtp_forward'), rcpt('b@example.com', 'dovecot'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen, ['smtp_forward:get_mx a@fwd.test', 'dovecot:get_mx b@example.com'])
        assert.deepEqual(queued, [['a@fwd.test', 'b@example.com']])
    })

    it("runs the checks and the owner's queue hook for an exclusive lane, with every recipient, and replies with the owner's text", async () => {
        message(rcpt('a@fwd.test', 'smtp_forward'), rcpt('d@example.com'))
        const reply = await queue()
        assert.deepEqual(seen, ['karma:queue a@fwd.test,d@example.com', 'smtp_forward:queue a@fwd.test,d@example.com'])
        assert.deepEqual(queued, [])
        assert.equal(reply.code, 250)
        assert.match(reply.msg, /^forwarded as ABC/)
    })

    it("runs the checks and the owner's queue_outbound for a relayed exclusive lane", async () => {
        conn.relaying = true
        message(rcpt('a@fwd.test', 'smtp_forward'))
        assert.match((await queue()).msg, /^forwarded as DEF/)
        assert.deepEqual(seen, ['karma:queue_outbound a@fwd.test', 'smtp_forward:queue_outbound a@fwd.test'])
    })

    it("sends a relayed exclusive lane its owner's queue_outbound doesn't take to outbound", async () => {
        conn.relaying = true
        answers['smtp_forward:queue_outbound'] = [constants.cont]
        message(rcpt('a@fwd.test', 'smtp_forward'), rcpt('d@example.net'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen.slice(-1), ['smtp_forward:get_mx a@fwd.test'])
        assert.deepEqual(queued, [['a@fwd.test', 'd@example.net']])
    })

    it('defers a relayed exclusive lane its owner neither takes nor routes', async () => {
        conn.relaying = true
        answers['smtp_forward:queue_outbound'] = [constants.cont]
        answers['smtp_forward:get_mx'] = [constants.cont]
        message(rcpt('a@fwd.test', 'smtp_forward'))
        assert.equal((await queue()).code, 451)
        assert.deepEqual(queued, [])
    })

    it('defers an inbound exclusive lane that no queue hook takes', async () => {
        answers['smtp_forward:queue'] = [constants.cont]
        plugins.registered_hooks.queue = plugins.registered_hooks.queue.filter((h) => h.plugin !== 'qmail-queue')
        message(rcpt('a@fwd.test', 'smtp_forward'))
        assert.equal((await queue()).code, 451)
        assert.deepEqual(queued, [])
    })

    it('replies with the first share that fails, and stops there', async () => {
        outbound.send_trans_email = (txn, next) => next(constants.denysoft, 'queue write failed')
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        assert.equal((await queue()).code, 450)
        assert.ok(!seen.some((s) => s.includes(':queue')))
        assert.equal(conn.transaction.rcpt_to.length, 2)
    })

    it('bounces the recipients of a share that fails after another took the message, and replies 250', async () => {
        answers['qmail-queue:queue'] = [constants.denysoft, 'qmail-queue failed']
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(queued, [['a@example.com'], ['bounce b@example.com']])
        assert.equal(conn.transaction.rcpt_to[1].lane_key, 'qmail-queue failed')
    })

    it('refuses a share a queue hook denies after another took the message, without a bounce', async () => {
        answers['qmail-queue:queue'] = [constants.deny, 'spam']
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        const reply = await queue()
        assert.equal(reply.code, 550)
        assert.match(reply.msg, /spam/)
        assert.deepEqual(queued, [['a@example.com']])
    })

    it("defers a message whose lane its owner can't route, before queueing any share, without naming it", async () => {
        answers['dovecot:get_mx'] = [constants.cont]
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        const reply = await queue()
        assert.equal(reply.code, 451)
        assert.doesNotMatch(reply.msg, /dovecot/)
        assert.deepEqual(seen, ['dovecot:get_mx a@example.com'])
        assert.deepEqual(queued, [])
    })

    it("defers a message whose lane owner's get_mx denies it, before queueing any share", async () => {
        answers['dovecot:get_mx'] = [constants.deny]
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        assert.equal((await queue()).code, 451)
        assert.deepEqual(queued, [])
    })

    it("restores the message's recipients when the transaction resets with a share still out", async () => {
        answers['qmail-queue:queue'] = () => {}
        const all = message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        const txn = conn.transaction
        await queue()
        assert.deepEqual(txn.rcpt_to, [all[1]])
        connection.Connection.prototype.reset_transaction.call(conn)
        assert.deepEqual(txn.rcpt_to, all)
        assert.equal(conn.lane_queue, null)
    })

    it('drops a route check that answers after the client disconnected', async () => {
        answers['dovecot:get_mx'] = (next) => {
            conn.transaction = null
            next(constants.ok, 'lmtp.local')
        }
        message(rcpt('a@example.com', 'dovecot'))
        await queue()
        assert.deepEqual(queued, [])
        assert.deepEqual(conn.replies, [])
    })

    it('defers inbound recipients that no queue hook takes', async () => {
        answers['qmail-queue:queue'] = [constants.cont]
        message(rcpt('b@example.com'), rcpt('a@example.com', 'discard'))
        assert.equal((await queue()).code, 451)
    })
})

describe('outbound', () => {
    const { queue_dir } = require('../outbound/queue')
    beforeEach(() => fs.promises.mkdir(queue_dir, { recursive: true }))
    afterEach(() => fs.promises.rm(queue_dir, { recursive: true, force: true }))

    // the next hop each get_mx gives names the plugin that gave it
    function routers(answer = constants.ok) {
        plugin('other', { get_mx: (next) => next(constants.ok, 'other.mx') })
        plugin('dovecot', { get_mx: (next) => next(answer, 'dovecot.mx') }, {})
    }

    function deliver(recipient, check) {
        return (t, done) => {
            util_hmailitem.newMockHMailItem(outbound_context, done, { mail_recipients: [recipient] }, (hmail) =>
                check(hmail, done),
            )
        }
    }

    it(
        'writes the lane and key into the queue file and reads them back',
        deliver(rcpt('a@domain', 'dovecot', { user: 'a' }), (hmail, done) => {
            assert.equal(hmail.todo.lane, 'dovecot')
            assert.deepEqual(hmail.todo.lane_key, { user: 'a' })
            done()
        }),
    )

    it("routes a lane by its owner's get_mx only", (t, done) => {
        routers()
        deliver(rcpt('a@domain', 'dovecot'), (hmail) => {
            hmail.found_mx = ([mx]) => {
                assert.equal(mx.exchange, 'dovecot.mx')
                done()
            }
            hmail.get_mx()
        })(t, done)
    })

    for (const lane of ['outbound', undefined]) {
        it(`routes ${lane ?? 'no'} lane by the get_mx of plugins that own no lane`, (t, done) => {
            routers()
            deliver(rcpt('a@domain', lane), (hmail) => {
                hmail.found_mx = ([mx]) => {
                    assert.equal(mx.exchange, 'other.mx')
                    done()
                }
                hmail.get_mx()
            })(t, done)
        })
    }

    it('defers when the lane owner gives no route, never asking DNS', (t, done) => {
        routers(constants.cont)
        deliver(rcpt('a@domain', 'dovecot'), (hmail) => {
            hmail.found_mx = () => assert.fail('no DNS for a lane')
            hmail.temp_fail = (err) => {
                assert.equal(err, 'Lane dovecot has no route for domain')
                done()
            }
            hmail.get_mx()
        })(t, done)
    })

    it('defers a lane that no plugin owns', (t, done) => {
        routers()
        deliver(rcpt('a@domain', 'gone'), (hmail) => {
            hmail.found_mx = () => assert.fail('no route for an orphaned lane')
            hmail.temp_fail = (err) => {
                assert.equal(err, 'No plugin owns lane gone')
                assert.equal(hmail.todo.rcpt_to[0].dsn_status, '4.3.0')
                done()
            }
            hmail.get_mx()
        })(t, done)
    })

    it('bounces a recipient of a share that failed after another took the message', (t, done) => {
        routers()
        deliver(rcpt('a@domain', 'bounce', 'qmail-queue failed'), (hmail) => {
            hmail.found_mx = () => assert.fail('a failed share is not delivered')
            hmail.bounce = (reason) => {
                assert.equal(reason, 'qmail-queue failed')
                assert.equal(hmail.todo.rcpt_to[0].dsn_status, '5.3.0')
                done()
            }
            hmail.get_mx()
        })(t, done)
    })

    // whatever DNS answers, reaching any of these means it was asked
    it('falls back to DNS for the outbound lane when no get_mx hook routes it', (t, done) => {
        plugin('dovecot', { get_mx: (next) => next(constants.ok, 'dovecot.mx') }, {})
        deliver(rcpt('a@domain', 'outbound'), (hmail) => {
            hmail.defer_lane = (err) => assert.fail(err)
            hmail.found_mx = ([mx]) => {
                assert.notEqual(mx?.exchange, 'dovecot.mx')
                done()
            }
            hmail.bounce = hmail.get_mx_error = () => done()
            hmail.get_mx()
        })(t, done)
    })

    it('is a lane registered with no owner', () => {
        assert.deepEqual(plugins.registered_lanes.outbound, { owner: null, exclusive: false })
    })

    it('sends an email built from a connection’s recipients without their lanes', () => {
        let sent
        outbound.send_trans_email = (txn) => {
            sent = txn.rcpt_to
        }
        outbound.send_email('<from@example.org>', [rcpt('a@example.com', 'discard')], 'Subject: x\n\nbody\n', () => {})
        assert.deepEqual(
            sent.map((r) => [r.address, r.lane]),
            [['a@example.com', undefined]],
        )
    })
})
