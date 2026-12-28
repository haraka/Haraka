import assert from 'node:assert/strict'
import fs from 'node:fs'
import { describe, it } from 'node:test'

import { authenticate, forward, proxy } from './fixtures/backend.js'

const DEFAULTS = { connect: '220 mx', EHLO: '250 mx', MAIL: '250 ok', RCPT: '250 ok', DATA: '354 go', '.': '250 ok' }
const STEPS = Object.keys(DEFAULTS)
const ca = fs.readFileSync(new URL('./config/tls_cert.pem', import.meta.url))
const STARTTLS = ['250-mx', '250 STARTTLS']

// where the backend's answer to a step ends the smtp_proxy session
const HOOKS = { connect: 'mail', EHLO: 'mail', MAIL: 'mail', RCPT: 'rcpt a', DATA: 'data', '.': 'queue' }

for (const [name, run] of Object.entries({ forward, proxy })) {
    const last = (outcome) => (name === 'forward' ? outcome : outcome.queue)

    async function delivers(tc, script, cfg) {
        const { outcome, servers, calls, settled } = await run(tc, script, cfg)
        assert.match(last(outcome), /^OK/)
        assert.equal(servers[0].messages.length, 1)
        assert.equal(calls.count, name === 'forward' ? 1 : 3 + (cfg?.rcpts?.length ?? 1))
        assert.ok(settled, 'left a connection open')
        return servers[0]
    }

    async function gives(tc, script, step, expected, cfg) {
        const { outcome, servers, settled } = await run(tc, script, cfg)
        assert.equal(name === 'forward' ? outcome : outcome[HOOKS[step]], expected)
        if (step !== '.' && !(name === 'proxy' && step === 'RCPT')) assert.equal(servers[0].messages.length, 0)
        assert.ok(settled, 'left a connection open')
    }

    describe(`smtp_${name} and its backend`, () => {
        it('delivers', (tc) => delivers(tc, {}))
        it('delivers to two recipients', (tc) => delivers(tc, {}, { rcpts: ['a', 'b'] }))
        it('delivers a large message', (tc) => delivers(tc, {}, { size: 5e6 }))
        it('delivers after EHLO is refused', (tc) => delivers(tc, { EHLO: '500 what' }))
        it('delivers over TLS', (tc) => delivers(tc, { EHLO: STARTTLS }, { tls: 'opportunistic' }))
        it('delivers over TLS to an IP address in the certificate', (tc) =>
            delivers(tc, { EHLO: STARTTLS }, { tls: 'verified', ca }))
        it('delivers a large message over TLS', (tc) =>
            delivers(tc, { EHLO: STARTTLS }, { tls: 'opportunistic', size: 5e6 }))

        for (const step of STEPS) {
            const accepted = DEFAULTS[step]

            it(`${step}: 4xx defers`, (tc) => gives(tc, { [step]: '450 later' }, step, 'DENYSOFT later'))
            if (step !== 'EHLO') it(`${step}: 5xx denies`, (tc) => gives(tc, { [step]: '550 no' }, step, 'DENY no'))
            for (const failure of ['CLOSE', 'STALL', 'hello']) {
                it(`${step}: ${failure} gives no verdict`, (tc) => gives(tc, { [step]: failure }, step, 'none'))
            }

            it(`${step}: a second reply in the packet is not taken for the next one`, (tc) =>
                delivers(tc, { [step]: `${accepted}\r\n${accepted}` }))
        }

        it('delivers after both AUTH LOGIN prompts come at once', (tc) =>
            delivers(
                tc,
                { EHLO: '250 AUTH LOGIN', AUTH: ['334 VXNlcm5hbWU6\r\n334 UGFzc3dvcmQ6', [], '235 ok'] },
                { auth_type: 'login', auth_user: 'u', auth_pass: 'p' },
            ))

        for (const step of ['connect', 'EHLO']) {
            it(`${step}: a 421 after the reply defers`, (tc) =>
                gives(tc, { [step]: `${DEFAULTS[step]}\r\n421 bye` }, step, 'DENYSOFT bye'))
        }

        it('does not take a reply injected ahead of TLS', (tc) =>
            gives(tc, { EHLO: STARTTLS, STARTTLS: '220 go\r\n250 injected' }, 'EHLO', 'none', { tls: 'opportunistic' }))
    })
}

describe('smtp_forward', () => {
    it('does not take a reply sent with the 354 for the verdict on the message', async (tc) => {
        const { outcome, servers } = await forward(tc, { DATA: '354 go\r\n250 stray', '.': '550 spam' })
        assert.equal(outcome, 'DENY spam')
        assert.equal(servers[0].messages.length, 1)
    })

    it('reports a refusal sent with the 354', async (tc) => {
        const { outcome } = await forward(tc, { DATA: '354 go\r\n550 spam' })
        assert.equal(outcome, 'DENY spam')
    })
})

describe('auth_proxy and its backend', () => {
    const offers = (mechanism, ...replies) => ({ EHLO: ['250-mx', `250 AUTH ${mechanism}`], AUTH: replies })
    const [USERNAME, PASSWORD] = ['334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6']
    const accepts = offers('PLAIN', '235 ok')
    const DOWN = 'false 454'

    for (const [name, scripts, expected, attempts, opts] of [
        ['AUTH PLAIN', [accepts], 'true', [1]],
        ['AUTH LOGIN', [offers('LOGIN', USERNAME, PASSWORD, '235 ok')], 'true', [1]],
        ['a refusal, then no other host', [offers('PLAIN', '535 no'), accepts], 'false', [2, 0]],
        [
            'AUTH LOGIN with both prompts at once',
            [offers('LOGIN', `${USERNAME}\r\n${PASSWORD}`, [], '235 ok')],
            'true',
            [1],
        ],
        ['a 235 after an oversized reply', [offers('PLAIN', [...Array(150).fill('235-x'), '235 ok'])], DOWN, [1]],
        ['a 235 after a garbled reply', [offers('PLAIN', 'hello\r\n235 ok')], DOWN, [1]],
        ['a 4xx, then the next host', [offers('PLAIN', '454 later'), accepts], 'true', [1, 1]],
        ['a host that is down, then the next one', [null, accepts], 'true', [0, 1]],
        ['no host up', [null], DOWN, [0]],
        ['an endless username prompt', [offers('LOGIN', ...Array(6).fill(USERNAME))], 'false', [2]],
        ['250 is not acceptance', [offers('PLAIN', '250 ok')], 'false', [1]],
        ['replies with no text', [{ ...offers('PLAIN', '235'), connect: '220' }], 'true', [1]],
        ['a greeting sent twice', [{ ...accepts, connect: '220 a\r\n220 b' }], 'true', [1]],
        ['a 235 sent before AUTH', [{ EHLO: '250 AUTH PLAIN\r\n235 ok', AUTH: ['535 no', '535 no'] }], 'false', [2]],
        ['a 421 sent with the EHLO reply', [{ ...accepts, EHLO: '250 AUTH PLAIN\r\n421 bye' }], DOWN, [1]],
        ['a 235 sent with a 535', [offers('PLAIN', '535 no\r\n235 ok', '535 no')], 'false', [2]],
        ['TLS', [{ EHLO: STARTTLS, 'TLS EHLO': '250 AUTH PLAIN', AUTH: ['235 ok'] }], 'true', [1], { tls: 'required' }],
        ['no STARTTLS when it is required', [accepts], DOWN, [0], { tls: 'required' }],
        ...['connect', 'EHLO', 'AUTH'].flatMap((step) =>
            ['CLOSE', 'STALL', 'hello', '450 later'].map((reply) => [
                `${step}: ${reply}`,
                [{ ...accepts, [step]: step === 'AUTH' ? [reply] : reply }],
                DOWN,
                [step === 'AUTH' ? 1 : 0],
            ]),
        ),
    ]) {
        it(`${name}: ${expected}`, async (tc) => {
            const { outcome, servers, calls, settled } = await authenticate(tc, scripts, opts)
            assert.equal(outcome, expected)
            assert.equal(calls.count, 1)
            assert.deepEqual(
                servers.map((s) => s.commands.filter((c) => c.startsWith('AUTH')).length),
                attempts,
            )
            assert.ok(settled, 'left a connection open')
        })
    }
})
