import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import * as constants from '@haraka/constants'

import { BODY, HELLO, MAIL, RCPT, session } from './fixtures/session.js'

const { deny, denysoft, denydisconnect, denysoftdisconnect, disconnect, ok, cont } = constants
const VERDICTS = { deny, denysoft, denydisconnect, denysoftdisconnect, disconnect, ok, cont }
const { CMD, DATA, PAUSE_DATA } = constants.connection.state

const DELIVERY = [HELLO, MAIL, RCPT, 'DATA', BODY]
const DELIVERED = '220 250 250 250 354 250'
const HANG_UP = ' END'

const outcome = ({ replies, ended }) => replies.join(' ') + (ended ? HANG_UP : '')

// each hook, the commands up to the one it judges, and its reply to each verdict in turn
const expected = [
    ['connect', [], '554, 421, 554 END, 421 END, 554 END, 220, 220'],
    ['lookup_rdns', [], '554, 421, 554 END, 421 END, 554 END, 220, 220'],
    ['helo', ['HELO c.example.com'], '550, 450, 550 END, 421 END, 250, 250, 250'],
    ['ehlo', [HELLO], '550, 450, 550 END, 421 END, 250, 250, 250'],
    ['vrfy', ['VRFY x'], '550, 450, 550 END, 421 END, 252, 250, 252'],
    ['noop', ['NOOP'], '500, 250, 500 END, 250, 250, 250, 250'],
    ['quit', ['QUIT'], Array(7).fill('221 END').join(', ')],
    ['mail', DELIVERY.slice(0, 2), '550, 450, 550 END, 421 END, 250, 250, 250'],
    ['rcpt', DELIVERY.slice(0, 3), '550, 450, 550 END, 421 END, 550, 250, 550'],
    ['rcpt_ok', DELIVERY.slice(0, 3), '550, 450, 550 END, 421 END, 250, 250, 250'],
    ['data', DELIVERY.slice(0, 4), '554, 451, 554 END, 421 END, 354, 354, 354'],
    ['data_post', DELIVERY, '550, 450, 550 END, 421 END, 250, 250, 250'],
    ['queue', DELIVERY, '550, 450, 550 END, 421 END, 451, 250, 451'],
    ['queue_outbound', DELIVERY, '550, 450, 550 END, 421 END, 451, 250, 451'],
    ['max_data_exceeded', DELIVERY, '552, 450, 552, 552, 552, 552, 552'],
]
const options = (hook) => ({
    relaying: hook === 'queue_outbound',
    max_bytes: hook === 'max_data_exceeded' ? 10 : undefined,
})
const before = (script) => DELIVERED.split(' ').slice(0, script.length)

describe('the reply to each verdict of a hook', () => {
    for (const [hook, script, replies] of expected) {
        for (const [i, [name, verdict]] of Object.entries(VERDICTS).entries()) {
            const reply = replies.split(', ')[i]
            it(`${hook} ${name}: ${reply}`, async (tc) => {
                const result = await session(tc, script, { hooks: { [hook]: [verdict] }, ...options(hook) })
                assert.equal(outcome(result), [...before(script), reply].join(' '))
                assert.equal(result.hooks.filter((h) => h === 'disconnect').length, result.ended ? 1 : 0)
            })
        }
    }
})

describe('after a refusal', () => {
    for (const [hook, retval, counts, transaction] of [
        ['mail', deny, {}, false],
        ['rcpt', deny, { rcpts: { accept: 0, tempfail: 0, reject: 1 } }, true],
        ['rcpt', denysoft, { rcpts: { accept: 0, tempfail: 1, reject: 0 } }, true],
        ['rcpt_ok', deny, { rcpts: { accept: 0, tempfail: 0, reject: 1 } }, true],
        ['data', denysoft, {}, false],
        ['data_post', deny, { counts: { accept: 0, tempfail: 0, reject: 1 } }, false],
        ['data_post', denysoftdisconnect, { counts: { accept: 0, tempfail: 1, reject: 0 } }, false],
        ['queue', denydisconnect, { counts: { accept: 0, tempfail: 0, reject: 1 } }, false],
        ['queue', cont, { counts: { accept: 0, tempfail: 1, reject: 0 } }, false],
        ['queue_outbound', deny, { counts: { accept: 0, tempfail: 0, reject: 1 } }, false],
    ]) {
        it(`${hook} ${constants.translate(retval)}: counts it, and ${transaction ? 'keeps' : 'ends'} the transaction`, async (tc) => {
            const script = expected.find(([name]) => name === hook)[1]
            const result = await session(tc, script, { hooks: { [hook]: [retval] }, ...options(hook) })
            for (const [name, value] of Object.entries(counts)) assert.deepEqual(result[name], value)
            assert.equal(result.transaction, transaction)
        })
    }

    it('EHLO: a new one is needed before MAIL', async (tc) => {
        assert.equal(outcome(await session(tc, [HELLO, MAIL], { hooks: { ehlo: [deny] } })), '220 550 503')
    })

    it('EHLO: the name it gave is kept for the disconnect log', async (tc) => {
        let hello
        const hooks = {
            ehlo: [denydisconnect],
            disconnect: (next, conn) => {
                hello = conn.hello.host
                next()
            },
        }
        await session(tc, [HELLO], { hooks })
        assert.equal(hello, 'client.example.com')
    })

    it('connect: 503 to all but QUIT', async (tc) => {
        const result = await session(tc, [HELLO, MAIL, 'QUIT'], { hooks: { connect: [deny] } })
        assert.equal(outcome(result), '554 503 503 221 END')
        assert.deepEqual(result.errors, [])
    })
})

describe('pipelining', () => {
    for (const delay of [undefined, 2]) {
        for (const [name, script, expected_outcome] of [
            ['a group', [HELLO, [MAIL, RCPT, RCPT, 'DATA'], BODY, 'QUIT'], '220 250 250 250 250 354 250 221 END'],
            ['RSET in a group', [HELLO, [MAIL, RCPT, 'RSET', MAIL], 'NOOP'], '220 250 250 250 250 250 250'],
            ['two messages', [...DELIVERY, [MAIL, RCPT, 'DATA'], BODY], `${DELIVERED} 250 250 354 250`],
            ['the message with DATA', [HELLO, MAIL, RCPT, ['DATA', BODY], 'NOOP'], `${DELIVERED} 250`],
            [
                'commands with the message',
                [HELLO, MAIL, RCPT, 'DATA', [BODY, 'RSET', MAIL], 'NOOP'],
                `${DELIVERED} 503 503 250`,
            ],
            ['two QUITs', [HELLO, ['QUIT', 'QUIT']], '220 250 221 END'],
        ]) {
            it(`${name}, hooks answering ${delay ? 'later' : 'at once'}`, async (tc) => {
                assert.equal(outcome(await session(tc, script, { delay })), expected_outcome)
            })
        }
    }
})

describe('a message sent with DATA keeps its long lines', () => {
    const line = `X-Long: ${'x'.repeat(700)}`
    for (const [name, data] of Object.entries({
        'a hook that answers at once': (next) => next(),
        'a hook that answers later': (next) => setTimeout(next, 5),
        'a hook that pauses the connection': (next, conn) => {
            conn.pause()
            setTimeout(() => {
                conn.resume()
                next()
            }, 5)
        },
    })) {
        it(name, async (tc) => {
            let message
            const queue = async (next, { transaction }) => {
                message = await transaction.message_stream.get_data()
                next(ok)
            }
            const script = [HELLO, MAIL, RCPT, ['DATA', `${line}\r\n\r\nbody\r\n.`]]
            const result = await session(tc, script, { hooks: { data, queue } })
            assert.equal(outcome(result), DELIVERED)
            assert.ok(message.toString().split('\r\n').includes(line))
        })
    }
})

describe('a client that sends the message before the reply to DATA', () => {
    for (const length of [100, 700, 5000]) {
        it(`is an early talker, with a first line of ${length} bytes`, async (tc) => {
            // as haraka-plugin-early_talker does
            const data = (next, conn) => setTimeout(() => (conn.early_talker ? next(deny) : next()), 5)
            const script = [HELLO, MAIL, RCPT, ['DATA', `X-Long: ${'x'.repeat(length)}\r\n\r\nbody\r\n.`]]
            const { replies } = await session(tc, script, { hooks: { data } })
            assert.equal(replies[4], '554')
        })
    }
})

it('loop_respond() during a message locks the client out', async (tc) => {
    const refuse = async ({ conn, until, replies }) => {
        conn().loop_respond(554, 'no')
        await until(() => replies().includes('554 no'))
    }
    const { replies, errors } = await session(tc, [...DELIVERY.slice(0, 4), refuse, 'NOOP', MAIL])
    assert.deepEqual(replies.slice(-2), ['503', '503'])
    assert.deepEqual(errors, [])
})

for (const hook of ['mail', 'data_post', 'queue']) {
    it(`loop_respond() in ${hook} locks the client out`, async (tc) => {
        const script = [...expected.find(([name]) => name === hook)[1], 'NOOP', MAIL, 'QUIT']
        const result = await session(tc, script, { hooks: { [hook]: (next, conn) => conn.loop_respond(554, 'no') } })
        assert.deepEqual(result.replies.slice(-4), ['554', '503', '503', '221'])
        assert.deepEqual(result.errors, [])
    })
}

describe('a plugin that pauses the connection', () => {
    const answers = { lookup_rdns: [ok, 'c.example.com'], rcpt: [ok], queue: [ok], queue_outbound: [ok] }
    const later = (fn) => setTimeout(fn, 2)

    for (const hook of ['connect', 'ehlo', 'mail', 'rcpt', 'data', 'data_post', 'queue', 'queue_ok']) {
        const answer = answers[hook] ?? []
        for (const [name, pause] of Object.entries({
            'resumes, then answers': (next, conn) => {
                conn.pause()
                conn.pause()
                later(() => {
                    conn.resume()
                    next(...answer)
                })
            },
            'answers, then resumes': (next, conn) => {
                conn.pause()
                later(() => {
                    next(...answer)
                    conn.resume()
                })
            },
        })) {
            it(`in ${hook}, and ${name}`, async (tc) => {
                const result = await session(tc, [...DELIVERY, 'NOOP'], { hooks: { [hook]: pause } })
                assert.equal(outcome(result), `${DELIVERED} 250`)
                assert.equal(result.state, CMD)
            })
        }
    }

    it('is told PAUSE_DATA, and then what it was doing before', async (tc) => {
        const states = []
        const script = [
            ...DELIVERY.slice(0, 4),
            ({ conn }) => {
                states.push(conn().state)
                conn().pause()
                states.push(conn().state)
                conn().resume()
                states.push(conn().state)
            },
            BODY,
        ]
        const result = await session(tc, script, {
            hooks: {
                data_post: (next, conn) => {
                    states.push(conn.state)
                    next()
                },
            },
        })
        assert.deepEqual(states, [DATA, PAUSE_DATA, DATA, PAUSE_DATA])
        assert.equal(outcome(result), DELIVERED)
    })

    it('and never resumes it still has the commands already read answered', async (tc) => {
        const noop = (next, conn) => {
            conn.pause()
            next()
        }
        const result = await session(tc, [HELLO, ['NOOP', 'NOOP', 'NOOP']], { hooks: { noop } })
        assert.equal(outcome(result), '220 250 250 250 250')
    })

    it('before MAIL survives an overlong line', async (tc) => {
        const hooks = {
            ehlo: (next, conn) => {
                conn.pause()
                later(() => {
                    conn.resume()
                    next()
                })
            },
        }
        const script = [
            ({ client }) => client.write(`${HELLO}\r\n${'x'.repeat(2000)}`),
            ({ until, ran }) => until(() => ran.includes('disconnect')),
        ]
        const result = await session(tc, script, { hooks })
        assert.deepEqual(result.errors, [])
        assert.equal(outcome(result), '220 250 421 END')
    })
})

describe('a client that hangs up while a hook runs', () => {
    for (const [hook, script] of expected) {
        if (['connect', 'lookup_rdns'].includes(hook)) continue
        for (const how of ['end', 'resetAndDestroy']) {
            it(`${hook}, ${how}`, async (tc) => {
                let client
                const hang_up = (next) => {
                    client[how]()
                    setTimeout(() => next(ok), 10)
                }
                const steps = [(s) => (client = s.client), ...script]
                const { hooks, errors, transaction } = await session(tc, steps, {
                    hooks: { [hook]: hang_up },
                    ...options(hook),
                })
                assert.deepEqual(hooks.slice(-1), ['disconnect'])
                assert.equal(hooks.filter((h) => h === 'disconnect').length, 1)
                assert.equal(transaction, false)
                assert.deepEqual(errors, [])
            })
        }
    }
})

it('nothing revives a connection that is disconnecting', async (tc) => {
    const { DISCONNECTED } = constants.connection.state
    const revive = ({ conn }) => {
        conn().disconnect()
        conn().pause()
        conn().resume()
        conn().respond(354, 'go ahead')
        conn().data_respond(cont)
        conn().loop_respond(554, 'no')
    }
    const result = await session(tc, [HELLO, MAIL, revive])
    assert.equal(result.state, DISCONNECTED)
    assert.equal(outcome(result), '220 250 250 END')
})
