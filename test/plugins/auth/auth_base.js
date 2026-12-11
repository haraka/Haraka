'use strict'
const assert = require('node:assert')
const { describe, it, beforeEach } = require('node:test')

const { Address } = require('@haraka/email-address')
const { makeConnection, makePlugin } = require('@haraka/test-fixtures')
const utils = require('@haraka/utils')

const { Connection } = require('../../../connection')

const _set_up = () => {
    this.plugin = makePlugin('auth/auth_base', { register: false })

    this.plugin.get_plain_passwd = (user, cb) => {
        if (user === 'test') return cb('testpass')
        return cb(null)
    }

    this.connection = makeConnection()
    this.connection.capabilities = null
    this.connection.tls.enabled = true
}

const _set_up_2 = () => {
    this.plugin = makePlugin('auth/auth_base', { register: false })

    this.plugin.get_plain_passwd = (user, connection, cb) => {
        connection.notes.auth_custom_note = 'custom_note'
        if (user === 'test') return cb('testpass')
        return cb(null)
    }

    this.connection = makeConnection()
    this.connection.capabilities = null
    this.connection.tls.enabled = true
}

const _set_up_custom_pwcb_opts = () => {
    this.plugin = makePlugin('auth/auth_base', { register: false })

    this.plugin.check_plain_passwd = (connection, user, passwd, pwok_cb) => {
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
            default:
                throw 'what?!'
        }
    }

    this.connection = makeConnection()
    this.connection.capabilities = null
    this.connection.tls.enabled = true
    this.connection.notes.resp_strings = []
    this.connection.respond = (code, msg, cb) => {
        this.connection.notes.resp_strings.push([code, msg])
        return cb()
    }
}

describe('auth_base', () => {
    describe('hook_capabilities', () => {
        beforeEach(_set_up)

        it('no TLS, no auth', (t, done) => {
            this.connection.tls.enabled = false
            this.plugin.hook_capabilities((rc, msg) => {
                assert.equal(undefined, rc)
                assert.equal(undefined, msg)
                assert.equal(null, this.connection.capabilities)
                done()
            }, this.connection)
        })

        it('with TLS, auth is offered', (t, done) => {
            this.connection.tls.enabled = true
            this.connection.capabilities = []
            this.plugin.hook_capabilities((rc, msg) => {
                assert.equal(undefined, rc)
                assert.equal(undefined, msg)
                assert.ok(this.connection.capabilities.length)
                assert.ok(this.connection.capabilities[0] === 'AUTH PLAIN LOGIN CRAM-MD5')
                // console.log(this.connection.capabilities);
                done()
            }, this.connection)
        })
    })

    describe('get_plain_passwd', () => {
        beforeEach(_set_up)

        it('get_plain_passwd, no result', (t, done) => {
            this.plugin.get_plain_passwd('user', (pass) => {
                assert.equal(pass, null)
                done()
            })
        })
        it('get_plain_passwd, test user', (t, done) => {
            this.plugin.get_plain_passwd('test', (pass) => {
                assert.equal(pass, 'testpass')
                done()
            })
        })
    })

    describe('check_plain_passwd', () => {
        beforeEach(_set_up)

        it('valid password', (t, done) => {
            this.plugin.check_plain_passwd(this.connection, 'test', 'testpass', (pass) => {
                assert.equal(pass, true)
                done()
            })
        })

        it('wrong password', (t, done) => {
            this.plugin.check_plain_passwd(this.connection, 'test', 'test1pass', (pass) => {
                assert.equal(pass, false)
                done()
            })
        })

        it('null password', (t, done) => {
            this.plugin.check_plain_passwd(this.connection, 'test', null, (pass) => {
                assert.equal(pass, false)
                done()
            })
        })
    })

    describe('select_auth_method', () => {
        beforeEach(_set_up)

        it('no auth methods yield no result', (t, done) => {
            this.plugin.select_auth_method(
                (code) => {
                    assert.equal(code, null)
                    assert.equal(false, this.connection.relaying)
                    done()
                },
                this.connection,
                'AUTH PLAIN',
            )
        })

        it('invalid AUTH method, no result', (t, done) => {
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN', 'CRAM-MD5']
            this.plugin.select_auth_method(
                (code) => {
                    assert.equal(code, null)
                    assert.equal(false, this.connection.relaying)
                    done()
                },
                this.connection,
                'AUTH FOO',
            )
        })

        it('valid AUTH method, valid attempt', (t, done) => {
            const method = `PLAIN ${utils.base64('discard\0test\0testpass')}`
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.select_auth_method(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(this.connection.relaying)
                    done()
                },
                this.connection,
                method,
            )
        })
    })

    describe('auth_plain', () => {
        beforeEach(_set_up)

        it('params type=string returns OK', (t, done) => {
            this.plugin.auth_plain(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(false, this.connection.relaying)
                    done()
                },
                this.connection,
                'AUTH FOO',
            )
        })

        it('params type=empty array, returns OK', (t, done) => {
            this.plugin.auth_plain(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.equal(false, this.connection.relaying)
                    done()
                },
                this.connection,
                [],
            )
        })

        it('params type=array, successful auth', (t, done) => {
            const method = utils.base64('discard\0test\0testpass')
            this.plugin.auth_plain(
                (rc) => {
                    assert.equal(rc, OK)
                    assert.ok(this.connection.relaying)
                    done()
                },
                this.connection,
                [method],
            )
        })

        for (const [label, plain] of [
            ['extra NUL field', 'discard\0test\0testpass\0suffix'],
            ['trailing NUL', 'discard\0test\0testpass\0'],
            ['missing authzid field', 'test\0testpass'],
        ]) {
            it(`rejects ${label}`, (t, done) => {
                const responses = []
                this.connection.respond = (code, msg, cb) => {
                    responses.push(code)
                    cb()
                }
                this.plugin.auth_plain(
                    (rc) => {
                        assert.equal(rc, OK)
                        assert.deepEqual(responses, [504])
                        assert.equal(this.connection.relaying, false)
                        done()
                    },
                    this.connection,
                    [utils.base64(plain)],
                )
            })
        }

        it('params type=with two line login', (t, done) => {
            this.plugin.auth_plain(
                (rc) => {
                    assert.equal(this.connection.notes.auth_plain_asked_login, true)
                    assert.equal(rc, OK)
                    done()
                },
                this.connection,
                '',
            )
        })
    })

    describe('check_user', () => {
        beforeEach(_set_up_2)

        it('bad auth', (t, done) => {
            const credentials = ['matt', 'ttam']
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.equal(this.connection.notes.auth_custom_note, 'custom_note')
                    done()
                },
                this.connection,
                credentials,
                'PLAIN',
            )
        })

        it('good auth', (t, done) => {
            const credentials = ['test', 'testpass']
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(this.connection.relaying)
                    assert.equal(this.connection.notes.auth_custom_note, 'custom_note')
                    done()
                },
                this.connection,
                credentials,
                'PLAIN',
            )
        })
    })

    describe('check_user rejects line breaks in credentials', () => {
        beforeEach(_set_up_custom_pwcb_opts)

        for (const [label, credentials] of [
            ['LF in user', ['x\nadd_user evil@example.com pw', 'pass']],
            ['CR in user', ['x\radd_user', 'pass']],
            ['LF in password', ['user', 'pw\nslogin a b']],
            ['NUL in password', ['user', 'pw\0x']],
        ]) {
            it(label, (t, done) => {
                let checked = false
                this.plugin.check_plain_passwd = () => {
                    checked = true
                }
                this.plugin.check_user(
                    (code) => {
                        assert.equal(code, OK)
                        assert.equal(checked, false)
                        assert.deepEqual(this.connection.notes.resp_strings, [[504, 'Invalid AUTH string']])
                        assert.ok(!this.connection.relaying)
                        done()
                    },
                    this.connection,
                    credentials,
                    'PLAIN',
                )
            })
        }
    })

    describe('check_user Authentication-Results', () => {
        beforeEach(() => {
            _set_up_2()
            this.connection.local.host = 'mx.test'
            this.connection.auth_results = Connection.prototype.auth_results
        })

        const failed_auth_header = (user) =>
            new Promise((resolve) => {
                this.plugin.check_user(
                    () => resolve(this.connection.auth_results()),
                    this.connection,
                    [user, 'wrong'],
                    'PLAIN',
                )
            })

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

        it('legacyok_nomessage', (t, done) => {
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, true)
                    assert.deepEqual(this.connection.notes.resp_strings, [[235, '2.7.0 Authentication successful']])
                    done()
                },
                this.connection,
                ['legacyok_nomessage', 'any'],
                'PLAIN',
            )
        })

        it('legacyfail_nomessage', (t, done) => {
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.deepEqual(this.connection.notes.resp_strings, [[535, '5.7.8 Authentication failed']])
                    done()
                },
                this.connection,
                ['legacyfail_nomessage', 'any'],
                'PLAIN',
            )
        })

        it('legacyok_message', (t, done) => {
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, true)
                    assert.deepEqual(this.connection.notes.resp_strings, [[235, 'GREAT SUCCESS']])
                    done()
                },
                this.connection,
                ['legacyok_message', 'any'],
                'PLAIN',
            )
        })

        it('legacyfail_message', (t, done) => {
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.deepEqual(this.connection.notes.resp_strings, [[535, 'FAIL 123']])
                    done()
                },
                this.connection,
                ['legacyfail_message', 'any'],
                'PLAIN',
            )
        })

        it('newok', (t, done) => {
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, true)
                    assert.deepEqual(this.connection.notes.resp_strings, [[215, 'KOKOKO']])
                    done()
                },
                this.connection,
                ['newok', 'any'],
                'PLAIN',
            )
        })

        it('newfail', (t, done) => {
            this.plugin.check_user(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.deepEqual(this.connection.notes.resp_strings, [[555, 'OHOHOH']])
                    done()
                },
                this.connection,
                ['newfail', 'any'],
                'PLAIN',
            )
        })
    })

    describe('auth_notes_are_set', () => {
        beforeEach(_set_up_2)

        it('bad auth: no notes should be set', (t, done) => {
            const credentials = ['matt', 'ttam']
            this.plugin.check_user(
                () => {
                    assert.equal(this.connection.notes.auth_user, undefined)
                    assert.equal(this.connection.notes.auth_passwd, undefined)
                    done()
                },
                this.connection,
                credentials,
                'PLAIN',
            )
        })

        it('good auth: dont store password', (t, done) => {
            const creds = ['test', 'testpass']
            this.plugin.blankout_password = true
            this.plugin.check_user(
                () => {
                    assert.equal(this.connection.notes.auth_user, creds[0])
                    assert.equal(this.connection.notes.auth_passwd, undefined)
                    done()
                },
                this.connection,
                creds,
                'PLAIN',
            )
        })

        it('good auth: store password (default)', (t, done) => {
            const creds = ['test', 'testpass']
            this.plugin.check_user(
                () => {
                    assert.equal(this.connection.notes.auth_user, creds[0])
                    assert.equal(this.connection.notes.auth_passwd, creds[1])
                    done()
                },
                this.connection,
                creds,
                'PLAIN',
            )
        })
    })

    describe('hook_unrecognized_command', () => {
        beforeEach(_set_up)

        it('AUTH type FOO', (t, done) => {
            const params = ['AUTH', 'FOO']
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, null)
                    assert.equal(this.connection.relaying, false)
                    done()
                },
                this.connection,
                params,
            )
        })

        it('AUTH PLAIN', (t, done) => {
            const params = ['AUTH', 'PLAIN', utils.base64('discard\0test\0testpass')]
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(this.connection.relaying)
                    done()
                },
                this.connection,
                params,
            )
        })

        it('AUTH PLAIN, authenticating', (t, done) => {
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.connection.notes.authenticating = true
            this.connection.notes.auth_method = 'PLAIN'
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.ok(this.connection.relaying)
                    done()
                },
                this.connection,
                [utils.base64('discard\0test\0testpass')],
            )
        })
    })

    describe('auth_login', () => {
        beforeEach(_set_up)

        it('AUTH LOGIN', (t, done) => {
            const params = ['AUTH', 'LOGIN']
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.equal(this.connection.notes.auth_login_asked_login, true)

                    this.plugin.hook_unrecognized_command(
                        (code) => {
                            assert.equal(code, OK)
                            assert.equal(this.connection.notes.auth_login_userlogin, 'test')
                            assert.equal(this.connection.relaying, false)
                            this.plugin.hook_unrecognized_command(
                                (code) => {
                                    assert.equal(code, OK)
                                    assert.equal(this.connection.relaying, true)
                                    done()
                                },
                                this.connection,
                                [utils.base64('testpass')],
                            )
                        },
                        this.connection,
                        [utils.base64('test')],
                    )
                },
                this.connection,
                params,
            )
        })

        it('AUTH LOGIN <username>', (t, done) => {
            const params = ['AUTH', 'LOGIN', utils.base64('test')]
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.equal(this.connection.notes.auth_login_userlogin, 'test')
                    assert.equal(this.connection.notes.auth_login_asked_login, true)

                    this.plugin.hook_unrecognized_command(
                        (code2) => {
                            assert.equal(code2, OK)
                            assert.equal(this.connection.relaying, true)
                            done()
                        },
                        this.connection,
                        [utils.base64('testpass')],
                    )
                },
                this.connection,
                params,
            )
        })

        it('AUTH LOGIN <username>, bad protocol', (t, done) => {
            const params = ['AUTH', 'LOGIN', utils.base64('test')]
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.equal(this.connection.notes.auth_login_userlogin, 'test')
                    assert.equal(this.connection.notes.auth_login_asked_login, true)

                    this.plugin.hook_unrecognized_command(
                        (code, msg) => {
                            assert.equal(code, DENYDISCONNECT)
                            assert.equal(msg, 'bad protocol')
                            assert.equal(this.connection.relaying, false)
                            done()
                        },
                        this.connection,
                        ['AUTH', 'LOGIN'],
                    )
                },
                this.connection,
                params,
            )
        })

        it('AUTH LOGIN, reauthentication', (t, done) => {
            const params = ['AUTH', 'LOGIN', utils.base64('test')]
            this.connection.notes.allowed_auth_methods = ['PLAIN', 'LOGIN']
            this.plugin.hook_unrecognized_command(
                (code) => {
                    assert.equal(code, OK)
                    assert.equal(this.connection.relaying, false)
                    assert.equal(this.connection.notes.auth_login_userlogin, 'test')
                    assert.equal(this.connection.notes.auth_login_asked_login, true)

                    this.plugin.hook_unrecognized_command(
                        (code) => {
                            assert.equal(code, OK)
                            assert.equal(this.connection.relaying, true)
                            assert.equal(this.connection.notes.auth_login_userlogin, null)
                            assert.equal(this.connection.notes.auth_login_asked_login, false)

                            this.plugin.hook_unrecognized_command(
                                (code) => {
                                    assert.equal(code, OK)
                                    done()
                                },
                                this.connection,
                                ['AUTH', 'LOGIN'],
                            )
                        },
                        this.connection,
                        [utils.base64('testpass')],
                    )
                },
                this.connection,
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
                this.plugin.hook_unrecognized_command((rc) => resolve({ rc, replies }), connection, ['AUTH', args])
            })

        for (const args of [`PLAIN ${plain}`, 'LOGIN', '']) {
            it(`rejects AUTH ${args.split(' ')[0] || '(bare)'} without TLS`, async () => {
                this.connection.tls.enabled = false
                assert.deepEqual(await auth_plain(this.connection, args), { rc: OK, replies: [530] })
                assert.notEqual(this.connection.relaying, true)
                assert.equal(this.connection.notes.authenticating, undefined)
            })
        }

        it('rejects a second AUTH after success', async () => {
            this.connection.notes.auth_user = 'test'
            assert.deepEqual(await auth_plain(this.connection), { rc: OK, replies: [503] })
            assert.notEqual(this.connection.relaying, true)
        })

        it('rejects a second AUTH with an unsupported mechanism', async () => {
            this.connection.notes.auth_user = 'test'
            assert.deepEqual(await auth_plain(this.connection, 'FOO'), { rc: OK, replies: [503] })
        })

        it('rejects AUTH with an unsupported mechanism during a mail transaction', async () => {
            this.connection.init_transaction()
            assert.deepEqual(await auth_plain(this.connection, 'FOO'), { rc: OK, replies: [503] })
        })

        it('rejects a bare AUTH after success', async () => {
            this.connection.notes.auth_user = 'test'
            assert.deepEqual(await auth_plain(this.connection, ''), { rc: OK, replies: [503] })
        })

        it('rejects a bare AUTH during a mail transaction', async () => {
            this.connection.init_transaction()
            assert.deepEqual(await auth_plain(this.connection, ''), { rc: OK, replies: [503] })
        })

        it('leaves a bare AUTH to the core otherwise', async () => {
            assert.deepEqual(await auth_plain(this.connection, ''), { rc: undefined, replies: [] })
        })

        it('passes a bare AUTH line mid-exchange to AUTH LOGIN', async () => {
            const steps = []
            this.plugin.auth_login = (next, connection, params) => (steps.push(params), next())
            this.connection.notes.authenticating = true
            this.connection.notes.auth_method = 'LOGIN'
            await auth_plain(this.connection, '')
            assert.deepEqual(steps, [['AUTH', '']])
        })

        it('leaves an unsupported mechanism to the core otherwise', async () => {
            assert.deepEqual(await auth_plain(this.connection, 'FOO'), { rc: undefined, replies: [] })
        })

        it('rejects AUTH during a mail transaction', async () => {
            this.connection.init_transaction()
            assert.deepEqual(await auth_plain(this.connection), { rc: OK, replies: [503] })
            assert.notEqual(this.connection.relaying, true)
        })

        it('accepts the first AUTH outside a transaction', async () => {
            assert.deepEqual(await auth_plain(this.connection), { rc: OK, replies: [235] })
            assert.equal(this.connection.relaying, true)
        })
    })

    describe('auth_cram_md5 challenge', () => {
        beforeEach(_set_up)

        it('is unpredictable and unique per attempt', async () => {
            const tickets = []
            this.connection.respond = (code, msg, cb) => {
                tickets.push(Buffer.from(msg, 'base64').toString())
                cb()
            }
            for (let i = 0; i < 2; i++) {
                await new Promise((resolve) => this.plugin.auth_cram_md5(resolve, this.connection))
            }
            for (const ticket of tickets) assert.match(ticket, /^<[0-9a-f]{32}\.[0-9a-f]+@[^>]+>$/)
            assert.notEqual(tickets[0], tickets[1])
        })
    })

    describe('hexi', () => {
        beforeEach(_set_up)

        it('hexi', () => {
            assert.equal(this.plugin.hexi(512), 200)
            assert.equal(this.plugin.hexi(8), 8)
        })
    })

    describe('constrain_sender', () => {
        beforeEach(_set_up)

        it('constrain_sender, domain match', (t, done) => {
            this.mfrom = new Address('user@example.com')
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })

        it('constrain_sender, domain mismatch', (t, done) => {
            this.mfrom = new Address('user@example.net')
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            this.plugin.constrain_sender(
                (resCode, denyMsg) => {
                    assert.equal(resCode, DENY)
                    assert.ok(denyMsg)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })
        it('denies two different domains without a public suffix', (t, done) => {
            this.mfrom = new Address('user@evil.invalid')
            this.connection.results.add({ name: 'auth' }, { user: 'user@corp.invalid' })
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, DENY)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })

        it('gives no verdict until the TLD lists load, then denies a mismatch', async () => {
            let loaded
            this.plugin.tlds_ready = () => new Promise((resolve) => (loaded = resolve))
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            const verdicts = []
            this.plugin.constrain_sender((resCode) => verdicts.push(resCode), this.connection, [
                new Address('user@example.net'),
            ])
            await new Promise((r) => setImmediate(r))
            assert.deepEqual(verdicts, [])
            loaded()
            await new Promise((r) => setImmediate(r))
            assert.deepEqual(verdicts, [DENY])
        })

        it('DENYSOFTs when the TLD lists failed to load', async () => {
            this.plugin.tlds_ready = () => Promise.reject(new Error('empty list'))
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            const verdict = await new Promise((resolve) =>
                this.plugin.constrain_sender(resolve, this.connection, [new Address('user@example.com')]),
            )
            assert.equal(verdict, DENYSOFT)
        })

        it('accepts the same domain without a public suffix', (t, done) => {
            this.mfrom = new Address('user@Corp.invalid')
            this.connection.results.add({ name: 'auth' }, { user: 'user@corp.invalid' })
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })

        // flat_file declares +core.constrain_sender; auth_vpopmaild declares
        // +main.constrain_sender. The shared hook must honour either.
        it('is disabled via the core section (flat_file)', (t, done) => {
            this.mfrom = new Address('user@example.net')
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            this.plugin.cfg = { main: {}, core: { constrain_sender: false } }
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })

        it('still denies a mismatch when enabled in the core section', (t, done) => {
            this.mfrom = new Address('user@example.net')
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            this.plugin.cfg = { main: {}, core: { constrain_sender: true } }
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, DENY)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })

        describe('AUTH user without a domain', () => {
            // The fixture's haraka_require resolves inside @haraka/test-fixtures, which has no domains.mjs
            beforeEach(() => {
                this.plugin.haraka_require = (name) => require(`../../../${name}`)
            })

            const verdict = (user, mfrom) => {
                this.connection.results.add({ name: 'auth' }, { user })
                return new Promise((resolve) =>
                    this.plugin.constrain_sender((code, msg) => resolve({ code, msg }), this.connection, [
                        new Address(mfrom),
                    ]),
                )
            }

            it('accepts a sender in config/host_list', async () => {
                assert.equal((await verdict('user', 'user@haraka.local')).code, undefined)
            })

            it('accepts a sender whose organizational domain is local', async () => {
                this.plugin.haraka_require = () => ({ kind: (d) => (d === 'example.com' ? 'local' : null) })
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

            it('is disabled by core.constrain_domain=false (flat_file)', async () => {
                this.plugin.cfg = { main: {}, core: { constrain_sender: true, constrain_domain: false } }
                assert.equal((await verdict('user', 'ceo@external.test')).code, undefined)
            })

            it('is disabled by main.constrain_domain=false (vpopmaild)', async () => {
                this.plugin.cfg = { main: { constrain_sender: true, constrain_domain: false } }
                assert.equal((await verdict('user', 'ceo@external.test')).code, undefined)
            })

            it('constrain_domain=false leaves users with a domain constrained', async () => {
                this.plugin.cfg = { main: { constrain_sender: true, constrain_domain: false } }
                assert.equal((await verdict('user@example.com', 'user@example.net')).code, DENY)
            })
        })

        it('is disabled by main.constrain_sender=false', (t, done) => {
            this.mfrom = new Address('user@example.net')
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            this.plugin.cfg = { main: { constrain_sender: false } }
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, undefined)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })

        it('still denies a mismatch when main.constrain_sender is true', (t, done) => {
            this.mfrom = new Address('user@example.net')
            this.connection.results.add({ name: 'auth' }, { user: 'user@example.com' })
            this.plugin.cfg = { main: { constrain_sender: true } }
            this.plugin.constrain_sender(
                (resCode) => {
                    assert.equal(resCode, DENY)
                    done()
                },
                this.connection,
                [this.mfrom],
            )
        })
    })
})
