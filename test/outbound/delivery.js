// What becomes of a message for each way that a remote server can behave. These tests know
// nothing of how HMailItem works, so they hold across a rewrite of it.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { deliver } from '../fixtures/delivery.js'

const STARTTLS = ['250-mx', '250 STARTTLS']
const ehlo_auth = (mechanisms) => ['250-mx', `250 AUTH ${mechanisms}`]
const BAD = '550 5.1.1 unknown'
const FULL = '450 4.2.2 full'
const NO_MX = 'deferred: Tried all MXs example.net'

const remote_error = (reply) => `deferred: Remote error: ${reply}`
const bounced = (status, reply) => `bounced: failed | ${status} | smtp;${reply}`
const some_deferred = (...users) =>
    `deferred: Some recipients temp failed: ${users.map((user) => `<${user}@example.net>`).join(', ')}`

/**
 * @param {object} setup see deliver()
 * @param {Record<string, string>} outcome the fate of each recipient
 * @param {string[]} taken the recipients whose message each server took, '' for none
 */
function check(name, setup, outcome, taken) {
    it(name, async (tc) => {
        const result = await deliver(tc, { rcpts: Object.keys(outcome), ...setup })
        assert.deepEqual(result.outcome, outcome)
        assert.deepEqual(
            result.servers.map((s) => s.messages.map((m) => m.rcpts.join('')).join()),
            taken,
        )
        const deferred = Object.keys(outcome).filter((user) => outcome[user].startsWith('deferred'))
        assert.deepEqual(result.queued, deferred, 'only deferred recipients stay queued')
        assert.ok(result.settled, 'a connection is still open')
        assert.deepEqual(result.slots, [0, 0], 'the queue slot is released once')
        setup.also?.(result)
    })
}

describe('outbound delivery', () => {
    describe('accepted', () => {
        check('one recipient', {}, { a: 'delivered' }, ['a'])
        check('two recipients', {}, { a: 'delivered', b: 'delivered' }, ['ab'])
        check('251 for a recipient', { servers: [{ RCPT: '251 will forward' }] }, { a: 'delivered' }, ['a'])
        check('EHLO refused, HELO accepted', { servers: [{ EHLO: '500 what?' }] }, { a: 'delivered' }, ['a'])
        check(
            'multi-line replies',
            { servers: [{ EHLO: ['250-mx', '250 SIZE 1000'], '.': ['250-ok', '250 done'] }] },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'a server that answers QUIT and does not close',
            { servers: [{ stays_open: true }] },
            { a: 'delivered' },
            ['a'],
        )
        for (const how of ['STALL', 'CLOSE']) {
            check(`QUIT answered with ${how}`, { servers: [{ QUIT: how }] }, { a: 'delivered' }, ['a'])
        }
    })

    describe('refused before any recipient', () => {
        for (const [step, script] of [
            ['connect', (reply) => ({ connect: reply })],
            ['HELO', (reply) => ({ EHLO: '500 what?', HELO: reply })],
            ['MAIL', (reply) => ({ MAIL: reply })],
        ]) {
            const [soft, hard] = ['450 4.7.1 later', '550 5.7.1 blocked']
            // the second server is not tried: the first has given its answer
            check(`4xx to ${step}`, { servers: [script(soft), {}] }, { a: remote_error(soft), b: remote_error(soft) }, [
                '',
                '',
            ])
            check(
                `5xx to ${step}`,
                { servers: [script(hard), {}] },
                { a: bounced('5.7.1', hard), b: bounced('5.7.1', hard) },
                ['', ''],
            )
        }
        check('4xx to EHLO', { servers: [{ EHLO: '450 later' }] }, { a: remote_error('450 later') }, [''])
        check(
            'an enhanced status code on the first line only',
            { servers: [{ connect: ['554-5.7.1 go', '554 away'] }] },
            { a: bounced('5.7.1', '554 5.7.1 go away') },
            [''],
        )
        check(
            '5xx without an enhanced status code',
            { servers: [{ connect: '554 no' }] },
            { a: bounced('5.0.0', '554 no') },
            [''],
        )
    })

    describe('refused recipients', () => {
        check(
            'accepted, refused and deferred',
            { servers: [{ 'RCPT b': BAD, 'RCPT c': FULL }] },
            { a: 'delivered', b: bounced('5.1.1', BAD), c: some_deferred('c') },
            ['a'],
        )
        const no_data = ({ servers }) => assert.ok(!servers[0].commands.includes('DATA'))
        check(
            'all refused',
            { servers: [{ RCPT: BAD }], also: no_data },
            { a: bounced('5.1.1', BAD), b: bounced('5.1.1', BAD) },
            [''],
        )
        check(
            'all deferred',
            { servers: [{ RCPT: FULL }] },
            { a: some_deferred('a', 'b'), b: some_deferred('a', 'b') },
            [''],
        )
        check(
            'one refused, one deferred',
            { servers: [{ 'RCPT a': BAD, 'RCPT b': FULL }] },
            { a: bounced('5.1.1', BAD), b: some_deferred('b') },
            [''],
        )
        // RFC 5321 §4.5.3.1.10: 552 can mean too many recipients
        check(
            '552 is temporary',
            { servers: [{ 'RCPT b': '552 too many' }] },
            { a: 'delivered', b: some_deferred('b') },
            ['a'],
        )
    })

    describe('a message split in several', () => {
        const servers = [{ 'RCPT b': BAD, 'RCPT c': FULL }]
        const split = { a: 'delivered', b: bounced('5.1.1', BAD), c: some_deferred('c') }
        const delivered_first = ({ hooks }) => assert.deepEqual(hooks, ['delivered', 'deferred'])

        check('runs the delivered hook first', { servers, also: delivered_first }, split, ['a'])
        check('with a slow delivered hook', { servers, slow_hook: 100, also: delivered_first }, split, ['a'])
        const reason = 'Error splitting to new recipients: disk full; disk full'
        const lost = (reply) => `bounced: delayed | 4.3.0 (450 ${reason}) | smtp;${reply}`
        for (const slow_hook of [0, 100]) {
            check(
                `bounces what can't be split off, with a delivered hook of ${slow_hook} ms`,
                { servers, slow_hook, split_error: 'disk full' },
                { a: 'delivered', b: lost(BAD), c: lost(FULL) },
                ['a'],
            )
        }
    })

    describe('refused message', () => {
        const [soft, hard] = ['451 4.3.0 error', '554 5.7.1 spam']
        for (const [step, taken] of [
            ['DATA', ['', '']],
            ['.', ['ab', '']],
        ]) {
            check(
                `4xx to ${step}`,
                { servers: [{ [step]: soft }, {}] },
                { a: remote_error(soft), b: remote_error(soft) },
                taken,
            )
            check(
                `5xx to ${step}`,
                { servers: [{ [step]: hard }, {}] },
                { a: bounced('5.7.1', hard), b: bounced('5.7.1', hard) },
                taken,
            )
        }
        check(
            'a refused recipient keeps its reply when the message is deferred',
            { servers: [{ 'RCPT a': BAD, DATA: soft }] },
            { a: bounced('5.1.1', BAD), b: some_deferred('b') },
            [''],
        )
        check(
            'a refused recipient keeps its reply when the message is refused',
            { servers: [{ 'RCPT a': BAD, '.': hard }] },
            { a: bounced('5.1.1', BAD), b: bounced('5.7.1', hard) },
            ['b'],
        )
        check(
            'a deferred recipient is retried when the message is deferred',
            { servers: [{ 'RCPT a': FULL, '.': soft }] },
            { a: remote_error(soft), b: remote_error(soft) },
            ['b'],
        )
        check(
            'a deferred recipient bounces with a refused message',
            { servers: [{ 'RCPT a': FULL, '.': hard }] },
            { a: bounced('5.7.1', hard), b: bounced('5.7.1', hard) },
            ['b'],
        )
    })

    describe('replies out of order', () => {
        check('250 to DATA', { servers: [{ DATA: '250 odd' }] }, { a: remote_error('250 odd') }, [''])
        check('354 to MAIL', { servers: [{ MAIL: '354 odd' }] }, { a: remote_error('354 odd') }, [''])
        for (const step of ['connect', 'EHLO', 'MAIL', 'RCPT']) {
            const reply = '250 ok\r\n250 again'.replace(/^250/, step === 'connect' ? '220' : '250')
            check(`two replies to ${step}`, { servers: [{ [step]: reply }, {}] }, { a: 'delivered' }, ['', 'a'])
        }
        check(
            'a 421 along with the reply to a recipient keeps that reply',
            { rcpts: ['a', 'b'], servers: [{ 'RCPT b': `${BAD}\r\n421 4.7.0 bye` }, {}] },
            { a: some_deferred('a'), b: bounced('5.1.1', BAD) },
            ['', ''],
        )
        for (const [what, reply] of [
            ['a line that is no reply', 'hello'],
            ['an endless reply', Array(200).fill('250-more')],
        ]) {
            check(what, { servers: [{ MAIL: reply }] }, { a: NO_MX }, [''])
            check(`${what}, then the next server`, { servers: [{ MAIL: reply }, {}] }, { a: 'delivered' }, ['', 'a'])
        }
    })

    describe('refused before the end of the message', () => {
        const [soft, hard] = ['451 4.3.0 error', '552 5.3.4 too big']
        check('4xx', { big: true, servers: [{ mid_body: soft }, {}] }, { a: remote_error(soft) }, ['', ''])
        check('5xx', { big: true, servers: [{ mid_body: hard }, {}] }, { a: bounced('5.3.4', hard) }, ['', ''])
        for (const [reply, fate] of [
            [hard, bounced('5.3.4', hard)],
            [soft, remote_error(soft)],
            ['250 odd', remote_error('250 odd')],
        ]) {
            const servers = [{ DATA: `354 go ahead\r\n${reply}` }, {}]
            check(`${reply}, along with the 354`, { servers }, { a: fate }, ['', ''])
        }
        check('CLOSE', { big: true, servers: [{ mid_body: 'CLOSE' }, {}] }, { a: 'delivered' }, ['', 'a'])
    })

    describe('lost connections', () => {
        check('no server listens', { servers: [null] }, { a: NO_MX }, [''])
        check('the first server is down', { servers: [null, {}] }, { a: 'delivered' }, ['', 'a'])
        for (const step of ['connect', 'EHLO', 'MAIL', 'RCPT', 'DATA', '.']) {
            for (const how of ['CLOSE', 'STALL']) {
                const taken = step === '.' ? 'a' : ''
                check(`${how} at ${step}`, { servers: [{ [step]: how }] }, { a: NO_MX }, [taken])
                check(
                    `${how} at ${step}, then the next server`,
                    { servers: [{ [step]: how }, {}] },
                    { a: 'delivered' },
                    [taken, 'a'],
                )
            }
        }
        check(
            'the next server decides about a recipient that the lost one refused',
            { servers: [{ 'RCPT a': BAD, DATA: 'CLOSE' }, {}] },
            { a: 'delivered', b: 'delivered' },
            ['', 'ab'],
        )
    })

    describe('last attempt', () => {
        const num_failures = 99
        check(
            'a deferred recipient bounces, though another was accepted',
            { num_failures, servers: [{ 'RCPT b': FULL }] },
            { a: 'delivered', b: bounced('5.2.2', FULL) },
            ['a'],
        )
        check(
            '4xx bounces',
            { num_failures, servers: [{ MAIL: '450 4.7.1 later' }] },
            { a: bounced('5.7.1', '450 4.7.1 later') },
            [''],
        )
        check(
            'no server bounces',
            { num_failures, servers: [null] },
            { a: 'bounced: failed | 5.1.2 (550 Tried all MXs example.net)' },
            [''],
        )
    })

    describe('LMTP', () => {
        const lmtp = (...servers) => ({ mx: { using_lmtp: true }, servers })
        const all = { a: 'delivered', b: 'delivered', c: 'delivered' }
        const rest = { a: 'delivered', b: some_deferred('b', 'c'), c: some_deferred('b', 'c') }

        check('all accepted', lmtp({}), all, ['abc'])
        check(
            'a reply per recipient',
            lmtp({ '. b': '550 5.2.2 full', '. c': '450 4.2.0 later' }),
            { a: 'delivered', b: bounced('5.2.2', '550 5.2.2 full'), c: some_deferred('c') },
            ['abc'],
        )
        check(
            'replies skip a recipient refused at RCPT',
            lmtp({ 'RCPT a': BAD, '. c': '450 4.2.0 later' }),
            { a: bounced('5.1.1', BAD), b: 'delivered', c: some_deferred('c') },
            ['bc'],
        )
        check(
            'an odd first reply',
            lmtp({ '. a': '354 odd' }, {}),
            { a: remote_error('354 odd'), b: remote_error('354 odd') },
            ['ab', ''],
        )
        check('lost before the first reply', lmtp({ '.': 'CLOSE' }, {}), all, ['abc', 'abc'])
        // the next server would deliver to the first recipient again
        for (const how of ['CLOSE', 'STALL', 'hello', '354 odd']) {
            check(`${how} after the first reply`, lmtp({ '. b': how }, {}), rest, ['abc', ''])
        }
    })

    describe('TLS', () => {
        const secured = ({ servers }) => assert.ok(servers.at(-1).messages.every((m) => m.secured))
        const plaintext = ({ servers }) => assert.ok(servers.at(-1).messages.every((m) => !m.secured))
        const required = { tls: 'required' }

        check('used when offered', { servers: [{ EHLO: STARTTLS }], also: secured }, { a: 'delivered' }, ['a'])
        check(
            'refused, so plaintext',
            { servers: [{ EHLO: STARTTLS, STARTTLS: '454 no' }], also: plaintext },
            { a: 'delivered' },
            ['a'],
        )
        check(
            '421 to STARTTLS',
            { servers: [{ EHLO: STARTTLS, STARTTLS: '421 bye' }, {}] },
            { a: remote_error('421 bye') },
            ['', ''],
        )
        for (const [what, script] of [
            ['a stray reply to STARTTLS', { STARTTLS: '250 odd' }],
            ['plaintext injected after STARTTLS', { STARTTLS: '220 go ahead\r\n250 injected' }],
            ['half a line injected after STARTTLS', { STARTTLS: '220 go ahead\r\n250 injected\r\n250-' }],
            ['a failed handshake', { handshake: 'FAIL' }],
            ['a connection lost after the handshake', { 'TLS EHLO': 'CLOSE' }],
        ]) {
            const server = { EHLO: STARTTLS, ...script }
            check(what, { servers: [server] }, { a: NO_MX }, [''])
            check(`${what}, then the next server`, { servers: [server, {}] }, { a: 'delivered' }, ['', 'a'])
        }

        check(
            'required and offered',
            { mx: required, servers: [{ EHLO: STARTTLS }], also: secured },
            { a: 'delivered' },
            ['a'],
        )
        for (const [what, script] of [
            ['not offered', {}],
            ['refused', { EHLO: STARTTLS, STARTTLS: '454 no' }],
            ['without EHLO', { EHLO: '500 what?' }],
            ['a failed handshake', { EHLO: STARTTLS, handshake: 'FAIL' }],
        ]) {
            check(`required, but ${what}: never plaintext`, { mx: required, servers: [script] }, { a: NO_MX }, [''])
        }
        check(
            'verified, but the certificate is not trusted',
            { mx: { tls: 'verified' }, servers: [{ EHLO: STARTTLS }] },
            { a: NO_MX },
            [''],
        )
    })

    describe('AUTH', () => {
        const auth = (auth_type, tls = 'none') => ({ auth_user: 'u', auth_pass: 'p', auth_type, tls })
        const authenticated = (sent) => (result) => {
            const { commands } = result.servers[0]
            assert.deepEqual(
                commands.slice(
                    1,
                    commands.findIndex((c) => c.startsWith('MAIL')),
                ),
                sent,
            )
        }

        check(
            'PLAIN',
            {
                mx: auth(),
                servers: [{ EHLO: ehlo_auth('PLAIN LOGIN'), AUTH: '235 ok' }],
                also: authenticated(['AUTH PLAIN AHUAcA==']),
            },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'LOGIN',
            {
                mx: auth('login'),
                servers: [{ EHLO: ehlo_auth('LOGIN'), AUTH: ['334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6', '235 ok'] }],
                also: authenticated(['AUTH LOGIN', 'dQ==', 'cA==']),
            },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'LOGIN with all-digit credentials, which the ini reader makes numbers',
            {
                mx: { ...auth('login'), auth_user: 12, auth_pass: 34 },
                servers: [{ EHLO: ehlo_auth('LOGIN'), AUTH: ['334 VXNlcm5hbWU6', '334 UGFzc3dvcmQ6', '235 ok'] }],
                also: authenticated(['AUTH LOGIN', 'MTI=', 'MzQ=']),
            },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'a prompt that repeats is answered once',
            {
                mx: auth('login'),
                servers: [{ EHLO: ehlo_auth('LOGIN'), AUTH: Array(5).fill('334 VXNlcm5hbWU6') }],
                also: ({ servers }) => assert.equal(servers[0].commands.filter((c) => c === 'dQ==').length, 1),
            },
            { a: remote_error('334 VXNlcm5hbWU6') },
            [''],
        )
        check(
            'CRAM-MD5',
            {
                mx: auth(),
                servers: [{ EHLO: ehlo_auth('CRAM-MD5'), AUTH: ['334 PHg+', '235 ok'] }],
                also: authenticated(['AUTH CRAM-MD5', 'dSAyZWM1NWRiOTBjMzVmM2I5MGZkOTYwOWE3ZDQwYWY3ZA==']),
            },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'a challenge that repeats is answered once',
            {
                mx: auth(),
                servers: [{ EHLO: ehlo_auth('CRAM-MD5'), AUTH: Array(5).fill('334 PHg+') }],
                also: ({ servers }) => assert.equal(servers[0].commands.filter((c) => /^dSAy/.test(c)).length, 1),
            },
            { a: remote_error('334 PHg+') },
            [''],
        )
        check(
            'refused',
            { mx: auth(), servers: [{ EHLO: ehlo_auth('PLAIN'), AUTH: '535 5.7.8 bad' }] },
            { a: bounced('5.7.8', '535 5.7.8 bad') },
            [''],
        )
        check(
            'temporary failure',
            { mx: auth(), servers: [{ EHLO: ehlo_auth('PLAIN'), AUTH: '454 4.7.0 later' }] },
            { a: remote_error('454 4.7.0 later') },
            [''],
        )
        check(
            'not offered, so sent without',
            { mx: auth(), servers: [{}], also: authenticated([]) },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'no common mechanism, so sent without',
            { mx: auth('login'), servers: [{ EHLO: ehlo_auth('PLAIN') }], also: authenticated([]) },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'no TLS: credentials are not sent',
            {
                mx: auth('plain', 'opportunistic'),
                servers: [{ EHLO: ehlo_auth('PLAIN') }],
                also: ({ servers }) => assert.ok(!servers[0].commands.some((c) => c.startsWith('AUTH'))),
            },
            { a: NO_MX },
            [''],
        )
    })

    describe('SMTPUTF8', () => {
        const sender = (expected) => (result) =>
            assert.ok(result.servers[0].commands.includes(expected), result.servers[0].commands.join())
        check(
            'offered',
            {
                mail_from: 'j\u00fc@example.com',
                servers: [{ EHLO: ['250-mx', '250 SMTPUTF8'] }],
                also: sender('MAIL FROM:<j\u00fc@example.com> SMTPUTF8'),
            },
            { a: 'delivered' },
            ['a'],
        )
        check(
            'not offered, so the domain is converted',
            { mail_from: 'j@b\u00fccher.example', also: sender('MAIL FROM:<j@xn--bcher-kva.example>') },
            { a: 'delivered' },
            ['a'],
        )
    })
})
