import * as constants from '@haraka/constants'
import assert from 'node:assert/strict'
import { describe, it, beforeEach, afterEach } from 'node:test'

import { Address } from '@haraka/email-address'
import ResultStore from '@haraka/results'
import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import connection from '../../connection.js'
import plugins from '../../plugins.js'
import transaction from '../../transaction.js'
constants.import(global)

// params layout: [code, msg, pi_name, pi_function, pi_params, pi_hook]
function makeParams({ code = DENY, msg = 'test deny', name = 'some_plugin', fn = 'hook_fn', hook = 'ehlo' } = {}) {
    return [code, msg, name, fn, null, hook]
}

describe('delay_deny', () => {
    let plugin, conn

    beforeEach(() => {
        plugin = makePlugin('delay_deny', { register: false })
        plugin.config.get = () => ({ main: {} })
        conn = makeConnection({ withTxn: true })
    })

    describe('hook_deny', () => {
        it('skips itself (pi_name === delay_deny)', (t, done) => {
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ name: 'delay_deny' }),
            )
        })

        for (const [what, name, code] of [
            ['a smtp_forward split deferral', 'queue/smtp_forward', DENYSOFT],
            ['a recipient refused by the smtp_proxy backend', 'queue/smtp_proxy', DENY],
        ]) {
            it(`does not delay ${what}, even when relaying`, () => {
                conn.relaying = true
                const calls = []
                plugin.hook_deny((...args) => calls.push(args), conn, makeParams({ code, name, hook: 'rcpt_ok' }))
                assert.deepEqual(calls, [[]])
                assert.equal(conn.transaction.notes.delay_deny_pre, undefined)
            })
        }

        it('stores connection-level pre-DATA deny for ehlo hook', (t, done) => {
            const params = makeParams({ hook: 'ehlo' })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(conn.notes.delay_deny_pre.length, 1)
                    assert.equal(conn.notes.delay_deny_pre[0], params)
                    assert.equal(conn.notes.delay_deny_pre_fail['some_plugin'], 1)
                    done()
                },
                conn,
                params,
            )
        })

        it('stores connection-level pre-DATA deny for connect hook', (t, done) => {
            const params = makeParams({ hook: 'connect' })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.ok(conn.notes.delay_deny_pre.includes(params))
                    done()
                },
                conn,
                params,
            )
        })

        it('stores transaction-level pre-DATA deny for mail hook', (t, done) => {
            const params = makeParams({ hook: 'mail' })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(conn.transaction.notes.delay_deny_pre.length, 1)
                    assert.equal(conn.transaction.notes.delay_deny_pre[0], params)
                    assert.equal(conn.transaction.notes.delay_deny_pre_fail['some_plugin'], 1)
                    done()
                },
                conn,
                params,
            )
        })

        it('stores transaction-level pre-DATA deny for rcpt hook', (t, done) => {
            const params = makeParams({ hook: 'rcpt' })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(conn.transaction.notes.delay_deny_pre.length, 1)
                    assert.equal(conn.transaction.notes.delay_deny_pre[0], params)
                    done()
                },
                conn,
                params,
            )
        })

        it('calls next (no delay) for data_post hook', (t, done) => {
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ hook: 'data_post' }),
            )
        })

        it('calls next (no delay) for data hook', (t, done) => {
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ hook: 'data' }),
            )
        })

        it('delays when plugin is in included_plugins list', (t, done) => {
            plugin.config.get = () => ({ main: { included_plugins: 'allowed_plugin' } })
            const params = makeParams({ name: 'allowed_plugin', hook: 'ehlo' })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, OK)
                    done()
                },
                conn,
                params,
            )
        })

        it('passes through when plugin is not in included_plugins list', (t, done) => {
            plugin.config.get = () => ({ main: { included_plugins: 'allowed_plugin' } })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ name: 'other_plugin', hook: 'ehlo' }),
            )
        })

        it('passes through when plugin is in excluded_plugins list', (t, done) => {
            plugin.config.get = () => ({ main: { excluded_plugins: 'skip_plugin' } })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ name: 'skip_plugin', hook: 'ehlo' }),
            )
        })

        it('delays when plugin is not in excluded_plugins list', (t, done) => {
            plugin.config.get = () => ({ main: { excluded_plugins: 'skip_plugin' } })
            const params = makeParams({ name: 'other_plugin', hook: 'ehlo' })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, OK)
                    done()
                },
                conn,
                params,
            )
        })

        it('can exclude by plugin:hook format', (t, done) => {
            plugin.config.get = () => ({ main: { excluded_plugins: 'some_plugin:helo' } })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ name: 'some_plugin', hook: 'helo' }),
            )
        })

        it('can exclude by plugin:hook:function format', (t, done) => {
            plugin.config.get = () => ({ main: { excluded_plugins: 'some_plugin:ehlo:hook_fn' } })
            plugin.hook_deny(
                (rc) => {
                    assert.equal(rc, undefined)
                    done()
                },
                conn,
                makeParams({ name: 'some_plugin', fn: 'hook_fn', hook: 'ehlo' }),
            )
        })
    })

    describe('hook_rcpt_ok', () => {
        it('calls next when there is no transaction', (t, done) => {
            conn.transaction = null
            plugin.hook_rcpt_ok((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('bypasses all denies when connection is relaying', (t, done) => {
            conn.relaying = true
            conn.notes.delay_deny_pre = [makeParams({ hook: 'ehlo' })]
            plugin.hook_rcpt_ok((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('applies deferred connection-level deny', (t, done) => {
            conn.relaying = false
            conn.notes.delay_deny_pre = [[DENY, 'deferred ehlo deny', 'check_relay', 'fn', null, 'ehlo']]
            plugin.hook_rcpt_ok((rc, msg) => {
                assert.equal(rc, DENY)
                assert.equal(msg, 'deferred ehlo deny')
                done()
            }, conn)
        })

        it('applies deferred transaction-level deny', (t, done) => {
            conn.relaying = false
            conn.transaction.notes.delay_deny_pre = [[DENYSOFT, 'deferred mail deny', 'check_helo', 'fn', null, 'mail']]
            plugin.hook_rcpt_ok((rc, msg) => {
                assert.equal(rc, DENYSOFT)
                assert.equal(msg, 'deferred mail deny')
                done()
            }, conn)
        })

        describe('per recipient', () => {
            const deny = (msg, hook = 'rcpt') => plugin.hook_deny(() => {}, conn, makeParams({ msg, hook }))
            const rcpt_ok = () => {
                const calls = []
                plugin.hook_rcpt_ok((...args) => calls.push(args), conn)
                return calls
            }
            const answer = (action) => conn.transaction.rcpt_count[action]++

            beforeEach(() => {
                conn.relaying = false
            })

            it('applies a deferred deny to its recipient', () => {
                deny('no such mailbox')
                assert.deepEqual(rcpt_ok(), [[DENY, 'no such mailbox']])
                answer('reject')
                assert.deepEqual(rcpt_ok(), [[]])
            })

            for (const action of ['reject', 'tempfail']) {
                it(`drops the deny of a recipient that no plugin accepted (${action})`, () => {
                    deny('no such mailbox')
                    answer(action)
                    assert.deepEqual(rcpt_ok(), [[]])
                })
            }

            it('drops every deny of a refused recipient', () => {
                deny('no such mailbox')
                deny('over quota')
                assert.deepEqual(rcpt_ok(), [[DENY, 'no such mailbox']])
                answer('reject')
                assert.deepEqual(rcpt_ok(), [[]])
            })

            it('keeps a deferred mail deny for every recipient', () => {
                deny('bad sender', 'mail')
                assert.deepEqual(rcpt_ok(), [[DENY, 'bad sender']])
                answer('reject')
                assert.deepEqual(rcpt_ok(), [[DENY, 'bad sender']])
            })
        })

        describe('in an SMTP session', () => {
            const saved = {}
            const replies = []

            beforeEach(() => {
                Object.assign(saved, { hooks: plugins.registered_hooks, plugins: plugins.registered_plugins })
                plugins.registered_hooks = {}
                plugins.registered_plugins = {}
                replies.length = 0
                conn = connection.createConnection(
                    { on() {}, destroy() {}, address: () => null, remoteAddress: null },
                    { address: () => null, notes: {} },
                    { main: {} },
                )
                conn.esmtp = true
                conn.transaction = transaction.createTransaction(undefined, { main: {}, headers: {} })
                conn.transaction.results = new ResultStore(conn)
                conn.transaction.mail_from = new Address('<a@example.com>')
                conn.respond = (code, msg, cb) => {
                    replies.push(code)
                    cb?.()
                }
            })

            afterEach(() => {
                plugins.registered_hooks = saved.hooks
                plugins.registered_plugins = saved.plugins
            })

            const add = (hook, name, handler) => {
                const registered = (plugins.registered_plugins[name] ??= { name })
                registered[hook] = handler
                ;(plugins.registered_hooks[hook] ??= []).push({ plugin: name, method: hook })
            }
            const rcpt_to = (user) => conn.cmd_rcpt(`TO:<${user}@example.com>`)

            const refuse_bad = (next, c, rcpt) => (rcpt.user === 'bad' ? next(DENY, 'no') : next())
            const delay_deny = () => {
                add('deny', 'delay_deny', (...args) => plugin.hook_deny(...args))
                add('rcpt_ok', 'delay_deny', (...args) => plugin.hook_rcpt_ok(...args))
            }

            it('refuses a denied recipient that a later plugin replaced', () => {
                add('rcpt', 'checker', (next, c, [rcpt]) => (rcpt.user === 'alias' ? next(DENY, 'no') : next()))
                add('rcpt', 'aliases', (next, c, [rcpt]) => {
                    if (rcpt.user === 'alias') {
                        c.transaction.rcpt_to.pop()
                        c.transaction.rcpt_to.push(new Address('<target@example.com>'))
                    }
                    next(OK)
                })
                delay_deny()
                rcpt_to('alias')
                rcpt_to('good')
                assert.deepEqual(replies, [550, 250])
            })

            for (const order of ['before', 'after']) {
                for (const relaying of [false, true]) {
                    it(`${relaying ? 'bypasses' : 'applies'} a rcpt_ok deny from a plugin ${order} it, relaying=${relaying}`, () => {
                        conn.relaying = relaying
                        add('rcpt', 'accepter', (next) => next(OK))
                        if (order === 'before') add('rcpt_ok', 'backend', refuse_bad)
                        delay_deny()
                        if (order === 'after') add('rcpt_ok', 'backend', refuse_bad)
                        for (const user of ['good', 'bad', 'other']) rcpt_to(user)
                        assert.deepEqual(replies, [250, relaying ? 250 : 550, 250])
                    })
                }
            }
        })

        it('calls next when no deferred denies are present', (t, done) => {
            conn.relaying = false
            plugin.hook_rcpt_ok((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })
    })

    describe('hook_data', () => {
        it('calls next when no pre-DATA failures exist', (t, done) => {
            plugin.hook_data((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('calls next when transaction is missing', (t, done) => {
            conn.transaction = null
            plugin.hook_data((rc) => {
                assert.equal(rc, undefined)
                done()
            }, conn)
        })

        it('does not label a message with the failures of refused recipients', () => {
            conn.relaying = false
            conn.transaction.notes.delay_deny_pre_fail = { bad_plugin: 1 }
            plugin.hook_data(() => {}, conn)
            assert.equal(conn.transaction.header.get('X-Haraka-Fail-Pre'), '')
        })

        it('adds a header that names the plugins of the bypassed pre-DATA failures', (t, done) => {
            conn.relaying = true
            conn.notes.delay_deny_pre_fail = { helo_plugin: 1 }
            conn.transaction.notes.delay_deny_pre_fail = { bad_plugin: 1, another_plugin: 1 }
            plugin.hook_data((rc) => {
                assert.equal(rc, undefined)
                assert.equal(
                    conn.transaction.header.get('X-Haraka-Fail-Pre').trim(),
                    'helo_plugin bad_plugin another_plugin',
                )
                done()
            }, conn)
        })
    })
})
