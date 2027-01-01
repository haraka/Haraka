import { createRequire } from 'node:module'
import assert from 'node:assert'
import { describe, it, beforeEach, mock } from 'node:test'

import { Address } from '@haraka/email-address'
import { makeConnection, makePlugin } from '@haraka/test-fixtures'
import * as utils from '@haraka/utils'
import connection from '../../../connection.js'
import plugins from '../../../plugins.js'

const t = {}

const require = createRequire(import.meta.url)

const { Connection } = connection

const _set_up = () => {
    t.plugin = makePlugin('auth/auth_base', { register: false })

    t.plugin.get_plain_passwd = (user, cb) => {
        if (user === 'test') return cb('testpass')
        return cb(null)
    }

    t.connection = makeConnection()
    t.connection.capabilities = null
    t.connection.tls.enabled = true
}

const _set_up_2 = () => {
    t.plugin = makePlugin('auth/auth_base', { register: false })

    t.plugin.get_plain_passwd = (user, connection, cb) => {
        connection.notes.auth_custom_note = 'custom_note'
        if (user === 'test') return cb('testpass')
        return cb(null)
    }

    t.connection = makeConnection()
    t.connection.capabilities = null
    t.connection.tls.enabled = true
}

const _set_up_custom_pwcb_opts = () => {
    t.plugin = makePlugin('auth/auth_base', { register: false })

    t.plugin.check_plain_passwd = (connection, user, passwd, pwok_cb) => {
        switch (user) {
            case 'legacyok_nomessage':
                return pwok_cb(true)
            case 'legacyfail_nomessage':
                return pwok_cb(false)
            case 'legacyok_message':
                return pwok_cb(true, 'GREAT SUCCESS')
            case 'legacyfail_message':
                return pwok_cb(false, 'FAIL 123')
            case 'newok':
                return pwok_cb(true, { message: 'KOKOKO', code: 215 })
            case 'newfail':
                return pwok_cb(false, { message: 'OHOHOH', code: 555 })
            case 'tempfail':
                return pwok_cb(false, { message: '4.7.0 Temporary authentication failure', code: 454 })
            default:
                throw 'what?!'
        }
    }

    t.connection = makeConnection()
    t.connection.capabilities = null
    t.connection.tls.enabled = true
    t.connection.notes.resp_strings = []
    t.connection.respond = (code, msg, cb) => {
        t.connection.notes.resp_strings.push([code, msg])
        return cb()
    }
}

// the failed-auth backoff is a real setTimeout of a second or more
const checkUser = async (credentials, method = 'PLAIN') => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
        const verdict = new Promise((resolve) => t.plugin.check_user(resolve, t.connection, credentials, method))
        mock.timers.runAll()
        return await verdict
    } finally {
        mock.timers.reset()
    }
}

describe('auth_base', () => {
    describe('hook_capabilities', () => {
        beforeEach(_set_up)

        it('no TLS, no auth', (tc, done) => {
            t.connection.tls.enabled = false
            t.plugin.hook_capabilities((rc, msg) => {
                assert.equal(undefined, rc)
                assert.equal(undefined, msg)
                assert.equal(null, t.connection.capabilities)
                done()
            }, t.connection)
        })

        it('with TLS, auth is offered', (tc, done) => {
            t.connection.tls.enabled = true
            t.connection.capabilities = []
            t.plugin.hook_capabilities((rc, msg) => {
                assert.equal(undefined, rc)
                assert.equal(undefined, msg)
                assert.ok(t.connection.capabilities.length)
                assert.ok(t.connection.capabilities[0] === 'AUTH PLAIN LOGIN CRAM-MD5')
                // console.log(t.connection.capabilities);
                done()
            }, t.connection)
        })
    })

    describe('get_plain_passwd', () => {
        beforeEach(_set_up)

        it('get_plain_passwd, no result', (tc, done) => {
            t.plugin.get_plain_passwd('user', (pass) => {
                assert.equal(pass, null)
                done()
            })
        })
        it('get_plain_passwd, test user', (tc, done) => {
            t.plugin.get_plain_passwd('test', (pass) => {
                assert.equal(pass, 'testpass')
                done()
            })
        })
    })

    describe('check_plain_passwd', () => {
        beforeEach(_set_up)

        it('valid password', (tc, done) => {
            t.plugin.check_plain_passwd(t.connection, 'test', 'testpass', (pass) => {
                assert.equal(pass, true)
                done()
            })
        })

        it('wrong password', (tc, done) => {
            t.plugin.check_plain_passwd(t.connection, 'test', 'test1pass', (pass) => {
                assert.equal(pass, false)
                done()
            })
        })

        it('null password', (tc, done) => {
            t.plugin.check_plain_passwd(t.connection, 'test', null, (pass) => {
                assert.equal(pass, false)
                done()
            })
        })
    })

    describe('select_auth_method', () => {
        beforeEach(_set_up)

        it('no auth methods yield no result', (tc, done) => {
            t.plugin.select_auth_method(
                (code) => {
                    assert.equal(code, null)
                    assert.equal(false, t.connection.relaying)
                    done()
                },
                t.connection,
                'AUTH PLAIN',
            )
        })

        it('invalid AUTH method, no result', (tc, done) => {
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN', 'CRAM-MD5']
            t.plugin.select_auth_method(
                (code) => {
                    assert.equal(code, null)
                    assert.equal(false, t.connection.relaying)
                    done()
                },
                t.connection,
                'AUTH FOO',
            )
        })

        it('valid AUTH method, valid attempt', (tc, done) => {
            const method = `PLAIN ${utils.base64('discard\0test\0testpass')}`
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.select_auth_method(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(t.connection.relaying)
                    done()
                },
                t.connection,
                method,
            )
        })
    })

    describe('auth_plain', () => {
        beforeEach(_set_up)

        it('params type=string returns OK', (tc, done) => {
            t.plugin.auth_plain(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(false, t.connection.relaying)
                    done()
                },
                t.connection,
                'AUTH FOO',
            )
        })

        it('params type=empty array, returns OK', (tc, done) => {
            t.plugin.auth_plain(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(false, t.connection.relaying)
                    done()
                },
                t.connection,
                [],
            )
        })

        it('params type=array, successful auth', (tc, done) => {
            const method = utils.base64('discard\0test\0testpass')
            t.plugin.auth_plain(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.ok(t.connection.relaying)
                    done()
                },
                t.connection,
                [method],
            )
        })

        for (const [label, plain] of [
            ['extra NUL field', 'discard\0test\0testpass\0suffix'],
            ['trailing NUL', 'discard\0test\0testpass\0'],
            ['missing authzid field', 'test\0testpass'],
        ]) {
            it(`rejects ${label}`, (tc, done) => {
                const responses = []
                t.connection.respond = (code, msg, cb) => {
                    responses.push(code)
                    cb()
                }
                t.plugin.auth_plain(
                    (rc) => {
                        assert.equal(rc, OK)
                        assert.deepEqual(responses, [504])
                        assert.equal(t.connection.relaying, false)
                        done()
                    },
                    t.connection,
                    [utils.base64(plain)],
                )
            })
        }

        it('params type=with two line login', (tc, done) => {
            t.plugin.auth_plain(
                (rc) => {
                    assert.equal(t.connection.notes.auth_plain_asked_login, true)
                    assert.equal(rc, OK)
                    done()
                },
                t.connection,
                '',
            )
        })

        it('allows a new PLAIN challenge after a failed challenge response', async () => {
            const replies = []
            t.connection.notes.allowed_auth_methods = ['PLAIN']
            t.connection.respond = (code, msg, cb) => {
                replies.push(code)
                cb()
            }
            const run = (params) =>
                new Promise((resolve) => {
                    t.plugin.hook_unrecognized_command((rc) => resolve(rc), t.connection, params)
                })

            assert.equal(await run(['AUTH', 'PLAIN']), OK)
            assert.deepEqual(replies, [334])
            assert.equal(t.connection.notes.auth_plain_asked_login, true)

            assert.equal(await run(['AAAA']), OK)
            assert.deepEqual(replies, [334, 504])
            assert.equal(t.connection.notes.authenticating, false)

            assert.equal(await run(['AUTH', 'PLAIN']), OK)
            assert.deepEqual(replies, [334, 504, 334])
            assert.equal(t.connection.notes.auth_plain_asked_login, true)
        })
    })

    describe('check_user', () => {
        beforeEach(_set_up_2)

        it('bad auth', async () => {
            assert.equal(await checkUser(['matt', 'ttam']), OK)
            assert.equal(t.connection.relaying, false)
            assert.equal(t.connection.notes.auth_custom_note, 'custom_note')
        })

        it('good auth', async () => {
            assert.equal(await checkUser(['test', 'testpass']), OK)
            assert.ok(t.connection.relaying)
            assert.equal(t.connection.notes.auth_custom_note, 'custom_note')
        })
    })

    describe('a backend that answers after the hook timed out', () => {
        beforeEach(_set_up_2)

        const auth_with_backend = async (tc, valid, { answer_after, timeout }) => {
            tc.mock.timers.enable({ apis: ['setTimeout'] })
            const { connection: conn, plugin } = t
            const replies = []
            plugin.timeout = timeout
            plugin.check_plain_passwd = (c, user, passwd, cb) => setTimeout(() => cb(valid), answer_after * 1000)
            conn.notes.allowed_auth_methods = ['PLAIN']
            conn.respond = (code, msg, cb) => {
                replies.push(code)
                cb?.()
            }
            conn.unrecognized_command_respond = (rc) => replies.push(rc)
            conn.hooks_to_run = [[plugin, 'hook_unrecognized_command']]
            plugins.run_next_hook('unrecognized_command', conn, ['AUTH', `PLAIN ${utils.base64('\0test\0testpass')}`])
            for (let s = 0; s < 10; s++) tc.mock.timers.tick(1000)
            return replies
        }

        it('grants nothing and sends no second reply', async (tc) => {
            assert.deepEqual(await auth_with_backend(tc, true, { answer_after: 3, timeout: 2 }), [DENYSOFT])
            assert.ok(!t.connection.relaying)
            assert.equal(t.connection.notes.auth_user, undefined)
            assert.equal(t.connection.results.get('auth'), undefined)
        })

        it('sends no second reply when the failure delay outlasts the hook', async (tc) => {
            t.connection.notes.auth_fails = 1
            assert.deepEqual(await auth_with_backend(tc, false, { answer_after: 3, timeout: 4 }), [DENYSOFT])
        })

        it('grants nothing when the plugin wraps next', async (tc) => {
            const { plugin } = t
            const { check_user } = plugin
            plugin.check_user = (next, ...args) => check_user.call(plugin, (...rc) => next(...rc), ...args)
            assert.deepEqual(await auth_with_backend(tc, true, { answer_after: 3, timeout: 2 }), [DENYSOFT])
            assert.ok(!t.connection.relaying)
            assert.equal(t.connection.notes.auth_user, undefined)
        })

        it('grants nothing when the plugin threw before the backend answered', () => {
            const { connection: conn, plugin } = t
            let answer
            plugin.check_plain_passwd = (c, user, passwd, cb) => {
                answer = cb
                throw new Error('oops')
            }
            conn.notes.allowed_auth_methods = ['PLAIN']
            conn.unrecognized_command_respond = () => {}
            conn.hooks_to_run = [[plugin, 'hook_unrecognized_command']]
            plugins.run_next_hook('unrecognized_command', conn, ['AUTH', `PLAIN ${utils.base64('\0test\0testpass')}`])
            answer(true)
            assert.ok(!conn.relaying)
            assert.equal(conn.notes.auth_user, undefined)
        })

        it('still accepts an answer in time', async (tc) => {
            assert.deepEqual(await auth_with_backend(tc, true, { answer_after: 1, timeout: 2 }), [235, OK])
            assert.ok(t.connection.relaying)
        })
    })

    describe('failed login delay', () => {
        for (const [name, seconds] of [
            ['a fast backend', 0],
            ['a slow backend', 5],
            ['a backend that used up the hook timeout', 29.5],
        ]) {
            it(`answers 535 before the hook times out, after ${name}`, () => {
                mock.timers.enable({ apis: ['setTimeout', 'Date'] })
                try {
                    _set_up()
                    t.plugin.timeout = 30
                    t.connection.notes.auth_fails = 8
                    let refuse
                    t.plugin.check_plain_passwd = (_conn, _user, _pass, cb) => (refuse = cb)
                    let code
                    t.connection.respond = (c) => (code = c)
                    t.plugin.check_user(() => {}, t.connection, ['test', 'wrong'], 'PLAIN')
                    mock.timers.tick(seconds * 1000)
                    refuse(false)
                    mock.timers.tick(29900 - seconds * 1000)
                    assert.equal(code, 535)
                } finally {
                    mock.timers.reset()
                }
            })
        }
    })

    describe('check_user rejects line breaks in credentials', () => {
        beforeEach(_set_up_custom_pwcb_opts)

        for (const [label, credentials] of [
            ['LF in user', ['x\nadd_user evil@example.com pw', 'pass']],
            ['CR in user', ['x\radd_user', 'pass']],
            ['LF in password', ['user', 'pw\nslogin a b']],
            ['NUL in password', ['user', 'pw\0x']],
        ]) {
            it(label, async () => {
                let checked = false
                t.plugin.check_plain_passwd = () => {
                    checked = true
                }
                assert.equal(await checkUser(credentials), OK)
                assert.equal(checked, false)
                assert.deepEqual(t.connection.notes.resp_strings, [[504, 'Invalid AUTH string']])
                assert.ok(!t.connection.relaying)
            })
        }
    })

    describe('check_user Authentication-Results', () => {
        beforeEach(() => {
            _set_up_2()
            t.connection.local.host = 'mx.test'
            t.connection.auth_results = Connection.prototype.auth_results
        })

        const failed_auth_header = async (user) => {
            await checkUser([user, 'wrong'])
            return t.connection.auth_results()
        }

        it('leaves a plain username bare', async () => {
            assert.equal(await failed_auth_header('matt'), 'mx.test;\r\n\tauth=fail (plain) smtp.auth=matt')
        })

        it('leaves an addr-spec username bare', async () => {
            assert.equal(
                await failed_auth_header('matt@example.com'),
                'mx.test;\r\n\tauth=fail (plain) smtp.auth=matt@example.com',
            )
        })

        it('quotes a username that would inject resinfo clauses', async () => {
            const header = await failed_auth_header('x; dkim=pass header.d=bank.example; dmarc=pass')
            assert.equal(
                header,
                'mx.test;\r\n\tauth=fail (plain) smtp.auth="x; dkim=pass header.d=bank.example; dmarc=pass"',
            )
        })

        it('escapes quotes and backslashes inside the quoted username', async () => {
            const header = await failed_auth_header('a"; dkim=pass \\')
            assert.equal(header, 'mx.test;\r\n\tauth=fail (plain) smtp.auth="a\\"; dkim=pass \\\\"')
        })
    })

    describe('check_user_custom_opts', () => {
        beforeEach(_set_up_custom_pwcb_opts)

        for (const [user, relaying, response] of [
            ['legacyok_nomessage', true, [235, '2.7.0 Authentication successful']],
            ['legacyfail_nomessage', false, [535, '5.7.8 Authentication failed']],
            ['legacyok_message', true, [235, 'GREAT SUCCESS']],
            ['legacyfail_message', false, [535, 'FAIL 123']],
            ['newok', true, [215, 'KOKOKO']],
            ['newfail', false, [555, 'OHOHOH']],
        ]) {
            it(user, async () => {
                assert.equal(await checkUser([user, 'any']), OK)
                assert.equal(t.connection.relaying, relaying)
                assert.deepEqual(t.connection.notes.resp_strings, [response])
            })
        }

        it('answers a 4xx at once, without counting a failed login', async () => {
            const verdict = new Promise((resolve) =>
                t.plugin.check_user(resolve, t.connection, ['tempfail', 'any'], 'PLAIN'),
            )
            assert.equal(await verdict, OK)
            assert.equal(t.connection.relaying, false)
            assert.deepEqual(t.connection.notes.resp_strings, [[454, '4.7.0 Temporary authentication failure']])
            assert.equal(t.connection.notes.auth_fails, undefined)
            assert.deepEqual(t.connection.results.get('auth').fail, [])
            assert.match(t.connection.results.get('auth').err.join(), /Temporary authentication failure/)
        })
    })

    describe('check_cram_md5_passwd forwards a reply from get_plain_passwd', () => {
        beforeEach(_set_up)

        for (const [desc, opts, want] of [
            ['an SMTP reply', { code: 454, message: 'try later' }, { code: 454, message: 'try later' }],
            ['not an Error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), undefined],
        ]) {
            it(`forwards ${desc}`, async () => {
                t.plugin.get_plain_passwd = (user, cb) => cb(null, opts)
                const args = await new Promise((resolve) =>
                    t.plugin.check_cram_md5_passwd(t.connection, 'u', 'digest', (...a) => resolve(a)),
                )
                assert.deepEqual(args, [false, want])
            })
        }
    })

    describe('auth_notes_are_set', () => {
        beforeEach(_set_up_2)

        it('bad auth: no notes should be set', async () => {
            await checkUser(['matt', 'ttam'])
            assert.equal(t.connection.notes.auth_user, undefined)
            assert.equal(t.connection.notes.auth_passwd, undefined)
        })

        it('good auth: dont store password', async () => {
            t.plugin.blankout_password = true
            await checkUser(['test', 'testpass'])
            assert.equal(t.connection.notes.auth_user, 'test')
            assert.equal(t.connection.notes.auth_passwd, undefined)
        })

        it('good auth: store password (default)', async () => {
            await checkUser(['test', 'testpass'])
            assert.equal(t.connection.notes.auth_user, 'test')
            assert.equal(t.connection.notes.auth_passwd, 'testpass')
        })
    })

    describe('hook_unrecognized_command', () => {
        beforeEach(_set_up)

        it('AUTH type FOO', (tc, done) => {
            const params = ['AUTH', 'FOO']
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, null)
                    assert.equal(t.connection.relaying, false)
                    done()
                },
                t.connection,
                params,
            )
        })

        it('AUTH PLAIN', (tc, done) => {
            const params = ['AUTH', 'PLAIN', utils.base64('discard\0test\0testpass')]
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(t.connection.relaying)
                    done()
                },
                t.connection,
                params,
            )
        })

        it('AUTH PLAIN, authenticating', (tc, done) => {
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.connection.notes.authenticating = true
            t.connection.notes.auth_method = 'PLAIN'
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(t.connection.relaying)
                    done()
                },
                t.connection,
                [utils.base64('discard\0test\0testpass')],
            )
        })
    })

    describe('cancelling and restarting an exchange (RFC 4954 §4)', () => {
        let replies
        beforeEach(() => {
            _set_up()
            replies = []
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN', 'CRAM-MD5']
            t.connection.respond = (code, msg, cb) => {
                replies.push(code)
                cb()
            }
        })
        const send = (...params) =>
            new Promise((resolve) => t.plugin.hook_unrecognized_command(resolve, t.connection, params))

        for (const [name, lines] of [
            ['PLAIN', []],
            ['LOGIN, at the username', []],
            ['LOGIN, at the password', [utils.base64('test')]],
            ['CRAM-MD5', []],
        ]) {
            it(`501 to "*" during ${name}`, async () => {
                await send('AUTH', name.split(',')[0])
                for (const line of lines) await send(line, '')
                assert.equal(await send('*', ''), OK)
                assert.equal(replies.at(-1), 501)
                assert.equal(t.connection.notes.authenticating, false)
                assert.equal(t.connection.notes.auth_fails, undefined)

                await send('AUTH', 'PLAIN', utils.base64('\0test\0testpass'))
                assert.equal(replies.at(-1), 235)
            })
        }

        for (const [method, lines] of [
            ['PLAIN', [utils.base64('\0test\0testpass')]],
            ['LOGIN', [utils.base64('test'), utils.base64('testpass')]],
        ]) {
            it(`${method} starts over after an exchange that was refused part way`, async () => {
                await send('AUTH', method)
                if (method === 'LOGIN') await send(lines[0], '')
                t.connection.notes.authenticating = false // as unrecognized_command_respond does
                await send('AUTH', method)
                for (const line of lines) await send(line, '')
                assert.equal(replies.at(-1), 235)
            })
        }

        it('an empty LOGIN username still ends at the password', async () => {
            await send('AUTH', 'LOGIN')
            await send('=', '')
            await send(utils.base64('testpass'), '')
            assert.deepEqual(replies, [334, 334, 504])
            assert.equal(t.connection.notes.authenticating, false)
        })
    })

    describe('auth_login', () => {
        beforeEach(_set_up)

        it('AUTH LOGIN', (tc, done) => {
            const params = ['AUTH', 'LOGIN']
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(t.connection.relaying, false)
                    assert.equal(t.connection.notes.auth_login_asked_login, true)

                    t.plugin.hook_unrecognized_command(
                        (code) => {
                            assert.equal(code, OK)
                            assert.equal(t.connection.notes.auth_login_userlogin, 'test')
                            assert.equal(t.connection.relaying, false)
                            t.plugin.hook_unrecognized_command(
                                (code) => {
                                    assert.equal(code, OK)
                                    assert.equal(t.connection.relaying, true)
                                    done()
                                },
                                t.connection,
                                [utils.base64('testpass')],
                            )
                        },
                        t.connection,
                        [utils.base64('test')],
                    )
                },
                t.connection,
                params,
            )
        })

        it('AUTH LOGIN <username>', (tc, done) => {
            const params = ['AUTH', 'LOGIN', utils.base64('test')]
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(t.connection.relaying, false)
                    assert.equal(t.connection.notes.auth_login_userlogin, 'test')
                    assert.equal(t.connection.notes.auth_login_asked_login, true)

                    t.plugin.hook_unrecognized_command(
                        (code2) => {
                            assert.equal(code2, OK)
                            assert.equal(t.connection.relaying, true)
                            done()
                        },
                        t.connection,
                        [utils.base64('testpass')],
                    )
                },
                t.connection,
                params,
            )
        })

        it('AUTH LOGIN <username>, bad protocol', (tc, done) => {
            const params = ['AUTH', 'LOGIN', utils.base64('test')]
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(t.connection.relaying, false)
                    assert.equal(t.connection.notes.auth_login_userlogin, 'test')
                    assert.equal(t.connection.notes.auth_login_asked_login, true)

                    t.plugin.hook_unrecognized_command(
                        (code, msg) => {
                            assert.equal(code, DENYDISCONNECT)
                            assert.equal(msg, 'bad protocol')
                            assert.equal(t.connection.relaying, false)
                            done()
                        },
                        t.connection,
                        ['AUTH', 'LOGIN'],
                    )
                },
                t.connection,
                params,
            )
        })

        it('AUTH LOGIN, reauthentication', (tc, done) => {
            const params = ['AUTH', 'LOGIN', utils.base64('test')]
            t.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            t.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(t.connection.relaying, false)
                    assert.equal(t.connection.notes.auth_login_userlogin, 'test')
                    assert.equal(t.connection.notes.auth_login_asked_login, true)

                    t.plugin.hook_unrecognized_command(
                        (code) => {
                            assert.equal(code, OK)
                            assert.equal(t.connection.relaying, true)
                            assert.equal(t.connection.notes.auth_login_userlogin, null)
                            assert.equal(t.connection.notes.auth_login_asked_login, false)

                            t.plugin.hook_unrecognized_command(
                                (code) => {
                                    assert.equal(code, OK)
                                    done()
                                },
                                t.connection,
                                ['AUTH', 'LOGIN'],
                            )
                        },
                        t.connection,
                        [utils.base64('testpass')],
                    )
                },
                t.connection,
                params,
            )
        })
    })

    describe('select_auth_method RFC 4954 §4', () => {
        beforeEach(_set_up)

        const plain = Buffer.from('\0test\0testpass').toString('base64')
        const auth_plain = (connection, args = `PLAIN ${plain}`) =>
            new Promise((resolve) => {
                const replies = []
                connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN', 'CRAM-MD5']
                connection.respond = (code, msg, cb) => {
                    replies.push(code)
                    cb()
                }
                t.plugin.hook_unrecognized_command((rc) => resolve({ rc, replies }), connection, ['AUTH', args])
            })

        for (const args of [`PLAIN ${plain}`, 'LOGIN', '']) {
            it(`rejects AUTH ${args.split(' ')[0] || '(bare)'} without TLS`, async () => {
                t.connection.tls.enabled = false
                assert.deepEqual(await auth_plain(t.connection, args), { rc: OK, replies: [530] })
                assert.notEqual(t.connection.relaying, true)
                assert.equal(t.connection.notes.authenticating, undefined)
            })
        }

        it('rejects a second AUTH after success', async () => {
            t.connection.notes.auth_user = 'test'
            assert.deepEqual(await auth_plain(t.connection), { rc: OK, replies: [503] })
            assert.notEqual(t.connection.relaying, true)
        })

        it('rejects a second AUTH with an unsupported mechanism', async () => {
            t.connection.notes.auth_user = 'test'
            assert.deepEqual(await auth_plain(t.connection, 'FOO'), { rc: OK, replies: [503] })
        })

        it('rejects AUTH with an unsupported mechanism during a mail transaction', async () => {
            t.connection.init_transaction()
            assert.deepEqual(await auth_plain(t.connection, 'FOO'), { rc: OK, replies: [503] })
        })

        it('rejects a bare AUTH after success', async () => {
            t.connection.notes.auth_user = 'test'
            assert.deepEqual(await auth_plain(t.connection, ''), { rc: OK, replies: [503] })
        })

        it('rejects a bare AUTH during a mail transaction', async () => {
            t.connection.init_transaction()
            assert.deepEqual(await auth_plain(t.connection, ''), { rc: OK, replies: [503] })
        })

        it('leaves a bare AUTH to the core otherwise', async () => {
            assert.deepEqual(await auth_plain(t.connection, ''), { rc: undefined, replies: [] })
        })

        it('passes a bare AUTH line mid-exchange to AUTH LOGIN', async () => {
            const steps = []
            t.plugin.auth_login = (next, connection, params) => (steps.push(params), next())
            t.connection.notes.authenticating = true
            t.connection.notes.auth_method = 'LOGIN'
            await auth_plain(t.connection, '')
            assert.deepEqual(steps, [['AUTH', '']])
        })

        it('leaves an unsupported mechanism to the core otherwise', async () => {
            assert.deepEqual(await auth_plain(t.connection, 'FOO'), { rc: undefined, replies: [] })
        })

        it('rejects AUTH during a mail transaction', async () => {
            t.connection.init_transaction()
            assert.deepEqual(await auth_plain(t.connection), { rc: OK, replies: [503] })
            assert.notEqual(t.connection.relaying, true)
        })

        it('accepts the first AUTH outside a transaction', async () => {
            assert.deepEqual(await auth_plain(t.connection), { rc: OK, replies: [235] })
            assert.equal(t.connection.relaying, true)
        })
    })

    describe('auth_cram_md5 challenge', () => {
        beforeEach(_set_up)

        it('is unpredictable and unique per attempt', async () => {
            const tickets = []
            t.connection.respond = (code, msg, cb) => {
                tickets.push(Buffer.from(msg, 'base64').toString())
                cb()
            }
            for (let i = 0; i < 2; i++) {
                await new Promise((resolve) => t.plugin.auth_cram_md5(resolve, t.connection))
            }
            for (const ticket of tickets) assert.match(ticket, /^<[0-9a-f]{32}\.[0-9a-f]+@[^>]+>$/)
            assert.notEqual(tickets[0], tickets[1])
        })
    })

    describe('hexi', () => {
        beforeEach(_set_up)

        it('hexi', () => {
            assert.equal(t.plugin.hexi(512), 200)
            assert.equal(t.plugin.hexi(8), 8)
        })
    })

    describe('constrain_sender', () => {
        beforeEach(_set_up)

        it('constrain_sender, domain match', (tc, done) => {
            t.mfrom = new Address('user@example.com')
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })

        it('constrain_sender, domain mismatch', (tc, done) => {
            t.mfrom = new Address('user@example.net')
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            t.plugin.constrain_sender(
                (resCode, denyMsg) => {
                    assert.equal(resCode, DENY)
                    assert.ok(denyMsg)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })
        it('denies two different domains without a public suffix', (tc, done) => {
            t.mfrom = new Address('user@evil.invalid')
            t.connection.results.add({ name: 'auth' }, { user: 'user@corp.invalid' })
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, DENY)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })

        it('gives no verdict until the TLD lists load, then denies a mismatch', async () => {
            let loaded
            t.plugin.tlds_ready = () => new Promise((resolve) => (loaded = resolve))
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            const verdicts = []
            t.plugin.constrain_sender((resCode) => verdicts.push(resCode), t.connection, [
                new Address('user@example.net'),
            ])
            await new Promise((r) => setImmediate(r))
            assert.deepEqual(verdicts, [])
            loaded()
            await new Promise((r) => setImmediate(r))
            assert.deepEqual(verdicts, [DENY])
        })

        it('DENYSOFTs when the TLD lists failed to load', async () => {
            t.plugin.tlds_ready = () => Promise.reject(new Error('empty list'))
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            const verdict = await new Promise((resolve) =>
                t.plugin.constrain_sender(resolve, t.connection, [new Address('user@example.com')]),
            )
            assert.equal(verdict, DENYSOFT)
        })

        it('accepts the same domain without a public suffix', (tc, done) => {
            t.mfrom = new Address('user@Corp.invalid')
            t.connection.results.add({ name: 'auth' }, { user: 'user@corp.invalid' })
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })

        // flat_file declares +core.constrain_sender; auth_vpopmaild declares
        // +main.constrain_sender. The shared hook must honour either.
        it('is disabled via the core section (flat_file)', (tc, done) => {
            t.mfrom = new Address('user@example.net')
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            t.plugin.cfg = { main: {}, core: { constrain_sender: false } }
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })

        it('still denies a mismatch when enabled in the core section', (tc, done) => {
            t.mfrom = new Address('user@example.net')
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            t.plugin.cfg = { main: {}, core: { constrain_sender: true } }
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, DENY)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })

        describe('AUTH user without a domain', () => {
            // The fixture's haraka_require resolves inside @haraka/test-fixtures, which has no domains.mjs
            beforeEach(() => {
                t.plugin.haraka_require = (name) => require(`../../../${name}`)
            })

            const verdict = (user, mfrom) => {
                t.connection.results.add({ name: 'auth' }, { user })
                return new Promise((resolve) =>
                    t.plugin.constrain_sender((code, msg) => resolve({ code, msg }), t.connection, [
                        new Address(mfrom),
                    ]),
                )
            }

            it('accepts a sender in config/host_list', async () => {
                assert.equal((await verdict('user', 'user@haraka.local')).code, undefined)
            })

            it('accepts a sender whose organizational domain is local', async () => {
                t.plugin.haraka_require = () => ({ kind: (d) => (d === 'example.com' ? 'local' : null) })
                assert.equal((await verdict('user', 'user@mail.example.com')).code, undefined)
            })

            it('denies a sender outside config/host_list', async () => {
                const { code, msg } = await verdict('user', 'ceo@external.test')
                assert.equal(code, DENY)
                assert.match(msg, /external\.test/)
            })

            it('treats an empty domain as none', async () => {
                assert.equal((await verdict('user@', 'ceo@external.test')).code, DENY)
            })

            it('accepts the null sender', async () => {
                assert.equal((await verdict('user', '<>')).code, undefined)
            })

            it('is disabled by constrain_sender=false', async () => {
                t.plugin.cfg = { main: {}, core: { constrain_sender: false } }
                assert.equal((await verdict('user', 'ceo@external.test')).code, undefined)
            })
        })

        it('is disabled by main.constrain_sender=false', (tc, done) => {
            t.mfrom = new Address('user@example.net')
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            t.plugin.cfg = { main: { constrain_sender: false } }
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })

        it('still denies a mismatch when main.constrain_sender is true', (tc, done) => {
            t.mfrom = new Address('user@example.net')
            t.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            t.plugin.cfg = { main: { constrain_sender: true } }
            t.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, DENY)
                    done()
                },
                t.connection,
                [t.mfrom],
            )
        })
    })
})
