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

function owner(name) {
    const p = new plugins.Plugin(name)
    p.register_lane()
    return p
}

// a plugin loaded as Haraka loads one: its hooks run through plugins.run_hooks
function plugin(name, hooks, owns_lane) {
    const p = new plugins.Plugin(name)
    p.timeout = 0
    if (owns_lane) p.register_lane()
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

    it('finds no lane in a name inherited from Object', () => {
        const r = rcpt('a@example.com')
        assert.equal(
            lanes.assign(r, new plugins.Plugin('aliases'), { lane: 'constructor' }),
            'lane constructor is not available',
        )
    })
})

describe('lanes.drop_discarded', () => {
    it('removes the recipients in discard from the transaction and returns them', () => {
        const d = rcpt('a@example.com', 'dovecot')
        const x = rcpt('b@example.com', 'discard')
        const n = rcpt('c@example.com')
        const txn = { rcpt_to: [d, x, n] }
        assert.deepEqual(lanes.drop_discarded(txn), [x])
        assert.deepEqual(txn.rcpt_to, [d, n])
    })
})

describe('lanes.every_laned', () => {
    it('is true only when every recipient has a lane', () => {
        assert.equal(lanes.every_laned([rcpt('a@example.com', 'dovecot'), rcpt('b@example.net', 'outbound')]), true)
        assert.equal(lanes.every_laned([rcpt('a@example.com', 'dovecot'), rcpt('b@example.com')]), false)
        assert.equal(lanes.every_laned([]), false)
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
            true,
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

describe('transaction.set_lane', () => {
    let txn
    let r

    beforeEach(() => {
        owner('dovecot')
        owner('quarantine')
        txn = newConnection().transaction
        r = rcpt('a@example.com', 'dovecot', 'k')
        txn.rcpt_to.push(r)
    })

    it('moves a recipient to discard, outbound or a registered lane, setting or clearing its key', () => {
        assert.equal(txn.set_lane(r, 'quarantine', { user: 'a' }), undefined)
        assert.deepEqual([r.lane, r.lane_key], ['quarantine', { user: 'a' }])
        for (const lane of ['outbound', 'discard']) {
            assert.equal(txn.set_lane(r, lane), undefined)
            assert.deepEqual([r.lane, r.lane_key], [lane, undefined])
        }
    })

    it('refuses an unavailable lane, and the recipient keeps its lane and key', () => {
        for (const lane of ['nope', 'constructor', undefined]) {
            assert.equal(txn.set_lane(r, lane), `lane ${lane} is not available`)
            assert.deepEqual([r.lane, r.lane_key], ['dovecot', 'k'])
        }
    })

    it('refuses an address that is not one of the recipients', () => {
        const copy = rcpt('a@example.com', 'dovecot')
        assert.equal(txn.set_lane(copy, 'discard'), '<a@example.com> is not a recipient of this transaction')
        assert.equal(copy.lane, 'dovecot')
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
        plugin('dovecot', { rcpt: (next, c, [r]) => next(r.host === 'example.com' ? constants.ok : undefined) }, true)
        plugin(
            'recipient_routes',
            { rcpt: (next, c, [r]) => next(r.host === 'fwd.test' ? constants.ok : undefined) },
            true,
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

    it('accepts recipients in two lanes', () => {
        assert.equal(send('f@fwd.test').code, 250)
        assert.equal(send('a@example.com').code, 250)
        assert.deepEqual(lanes_of(), [
            ['f@fwd.test', 'recipient_routes'],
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

    it('accepts alias targets in two lanes', () => {
        assert.equal(send('tap@example.com').code, 250)
        assert.deepEqual(lanes_of(), [
            ['a@example.com', 'dovecot'],
            ['b@fwd.test', 'recipient_routes'],
        ])
    })
})

describe('the queue step', () => {
    let conn
    let seen
    let queued
    let answers

    // each plugin records what it saw, then answers from `answers`, or with its fallback
    function recorder(name, hook, fallback) {
        return (next, connection) => {
            const rcpts = hook === 'get_mx' ? connection.todo.rcpt_to : connection.transaction.rcpt_to
            seen.push(`${name}:${hook} ${rcpts.map((r) => r.address).join(',')}`)
            const answer = answers[`${name}:${hook}`] ?? fallback
            if (typeof answer === 'function') return answer(next)
            next(...answer)
        }
    }

    function load(name, hooks, owns_lane) {
        const fns = {}
        for (const [hook, fallback] of Object.entries(hooks)) fns[hook] = recorder(name, hook, fallback)
        plugin(name, fns, owns_lane)
    }

    async function reply() {
        for (let i = 0; i < 20 && !conn.replies.length; i++) await new Promise(setImmediate)
        return conn.replies.at(-1)
    }

    function queue() {
        conn.queue_message()
        return reply()
    }

    // a content check at data_post decides, then the queue step runs, as at the end of DATA
    function after_data(decide) {
        plugin('spam_policy', {
            data_post(next, connection) {
                decide(connection.transaction)
                next()
            },
        })
        plugins.run_hooks('data_post', conn)
        return reply()
    }

    beforeEach(() => {
        seen = []
        queued = []
        answers = {}
        // config order: a check that answers CONT, a lane owner, then a plugin that takes messages
        load('karma', { queue: [constants.cont], queue_outbound: [constants.cont] })
        load('dovecot', { get_mx: [constants.ok, 'lmtp.local'] }, true)
        load('qmail-queue', { queue: [constants.cont] })
        outbound.send_trans_email = (txn, next) => {
            queued.push(txn.rcpt_to.map((r) => r.address))
            next(constants.ok, 'Message Queued')
        }
        conn = newConnection()
        conn.reset_transaction = (cb) => cb && cb()
    })

    function message(...rcpts) {
        conn.transaction.rcpt_to.push(...rcpts)
        return rcpts
    }

    it('gives a queue hook that takes the message every recipient, whatever its lane', async () => {
        answers['qmail-queue:queue'] = [constants.ok, 'qmail queued']
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'), rcpt('c@example.com', 'discard'))
        const reply = await queue()
        assert.equal(reply.code, 250)
        assert.match(reply.msg, /^qmail queued/)
        assert.deepEqual(seen, [
            'karma:queue a@example.com,b@example.com',
            'qmail-queue:queue a@example.com,b@example.com',
        ])
        assert.deepEqual(queued, [])
    })

    it('sends a message no queue hook takes to outbound when every recipient has a lane', async () => {
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.net', 'outbound'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen.slice(-1), ['dovecot:get_mx a@example.com'])
        assert.deepEqual(queued, [['a@example.com', 'b@example.net']])
    })

    it('defers an inbound message no queue hook takes when a recipient has no lane', async () => {
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        assert.equal((await queue()).code, 451)
        assert.deepEqual(queued, [])
    })

    it('sends a relayed message no queue_outbound hook takes to outbound, routing its lanes', async () => {
        conn.relaying = true
        message(rcpt('a@example.com', 'dovecot'), rcpt('d@example.net'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen, ['karma:queue_outbound a@example.com,d@example.net', 'dovecot:get_mx a@example.com'])
        assert.deepEqual(queued, [['a@example.com', 'd@example.net']])
    })

    it('replies 250 without running queue hooks when every recipient is discarded', async () => {
        message(rcpt('a@example.com', 'discard'))
        assert.equal((await queue()).code, 250)
        assert.deepEqual(seen, [])
        assert.deepEqual(queued, [])
    })

    it("defers a message whose lane its owner can't route, without naming the lane", async () => {
        answers['dovecot:get_mx'] = [constants.cont]
        message(rcpt('a@example.com', 'dovecot'))
        const reply = await queue()
        assert.equal(reply.code, 451)
        assert.doesNotMatch(reply.msg, /dovecot/)
        assert.deepEqual(queued, [])
    })

    it("defers a message whose lane owner's get_mx denies it", async () => {
        answers['dovecot:get_mx'] = [constants.deny]
        message(rcpt('a@example.com', 'dovecot'))
        assert.equal((await queue()).code, 451)
        assert.deepEqual(queued, [])
    })

    it('defers when the route check throws', async () => {
        answers['dovecot:get_mx'] = () => {
            throw new Error('lookup failed')
        }
        message(rcpt('a@example.com', 'dovecot'))
        assert.equal((await queue()).code, 451)
        assert.deepEqual(queued, [])
    })

    it('delivers the other recipients of one that data_post moves to discard', async () => {
        const [, b] = message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com', 'dovecot'))
        assert.equal((await after_data((txn) => txn.set_lane(b, 'discard'))).code, 250)
        assert.deepEqual(seen.slice(-1), ['dovecot:get_mx a@example.com'])
        assert.deepEqual(queued, [['a@example.com']])
    })

    it("routes a recipient that data_post moves to another lane with a key by that lane's get_mx", async () => {
        const keys = []
        plugin(
            'quarantine',
            {
                get_mx(next, hmail) {
                    keys.push([hmail.todo.rcpt_to.map((r) => r.address), hmail.todo.lane_key])
                    next(constants.ok, 'quarantine.local')
                },
            },
            true,
        )
        const [, b] = message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com', 'dovecot'))
        assert.equal((await after_data((txn) => txn.set_lane(b, 'quarantine', 'spam'))).code, 250)
        assert.deepEqual(keys, [[['b@example.com'], 'spam']])
        assert.deepEqual(queued, [['a@example.com', 'b@example.com']])
        assert.deepEqual([b.lane, b.lane_key], ['quarantine', 'spam'])
    })

    it('replies 250 and delivers nothing when data_post discards every recipient', async () => {
        message(rcpt('a@example.com', 'dovecot'), rcpt('b@example.com'))
        const reply = await after_data((txn) => {
            for (const r of txn.rcpt_to) txn.set_lane(r, 'discard')
        })
        assert.equal(reply.code, 250)
        assert.deepEqual(seen, [])
        assert.deepEqual(queued, [])
    })

    it('refuses a lane change from a queue hook, as the queue step has read the lanes', async () => {
        const [a] = message(rcpt('a@example.com', 'dovecot'))
        let refusal
        answers['karma:queue'] = (next) => {
            refusal = conn.transaction.set_lane(a, 'discard')
            next(constants.cont)
        }
        assert.equal((await queue()).code, 250)
        assert.equal(refusal, 'the queue step has begun')
        assert.deepEqual(queued, [['a@example.com']])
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
})

describe('outbound', () => {
    const { queue_dir } = require('../outbound/queue')
    beforeEach(() => fs.promises.mkdir(queue_dir, { recursive: true }))
    afterEach(() => fs.promises.rm(queue_dir, { recursive: true, force: true }))

    // the next hop each get_mx gives names the plugin that gave it
    function routers(answer = constants.ok) {
        plugin('other', { get_mx: (next) => next(constants.ok, 'other.mx') })
        plugin('dovecot', { get_mx: (next) => next(answer, 'dovecot.mx') }, true)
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

    it('falls back to DNS for the outbound lane when no get_mx hook routes it', (t, done) => {
        plugin('dovecot', { get_mx: (next) => next(constants.ok, 'dovecot.mx') }, true)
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
        assert.deepEqual(plugins.registered_lanes.outbound, { owner: null })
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
