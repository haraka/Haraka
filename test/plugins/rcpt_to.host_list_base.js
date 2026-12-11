import assert from 'node:assert/strict'
import { describe, it, beforeEach } from 'node:test'

import { Address } from '@haraka/email-address'
import { assertResult, makeConnection, makePlugin } from '@haraka/test-fixtures'

const t = {}

const _set_up = () => {
    t.plugin = makePlugin('rcpt_to.host_list_base', { register: false })
    t.plugin.cfg = {}
    t.plugin.host_list = {}

    t.connection = makeConnection({ withTxn: true })
}

describe('rcpt_to.host_list_base', () => {
    describe('in_host_list', () => {
        beforeEach(_set_up)

        it('miss', () => {
            assert.equal(false, t.plugin.in_host_list('test.com'))
        })

        it('hit', () => {
            t.plugin.host_list['test.com'] = true
            assert.equal(true, t.plugin.in_host_list('test.com'))
        })
    })

    describe('load_host_list', () => {
        beforeEach(_set_up)

        const load = (host_list, host_list_regex = []) => {
            t.plugin.config = { get: (name) => ({ host_list, host_list_regex })[name] }
            t.plugin.load_host_list()
        }

        it('lowercases configured hosts', () => {
            load(['Example.COM'])
            assert.equal(t.plugin.in_host_list('example.com'), true)
            assert.equal(t.plugin.in_host_list('nothere.com'), false)
        })

        it('reads entries without ^…$ literally', () => {
            load(['mail.example.com', '[192.0.2.1]', '.*\\.example\\.net', '[abc]'])
            assert.equal(t.plugin.in_host_list('mail.example.com'), true)
            assert.equal(t.plugin.in_host_list('[192.0.2.1]'), true)
            assert.equal(t.plugin.hl_re, null)
        })

        it('reads ^…$ entries as regexes', () => {
            load(['example.com', '^.*\\.example\\.net$', '^[abc]\\.example\\.org$'])
            assert.equal(t.plugin.in_host_list('example.com'), true)
            assert.equal(t.plugin.in_host_regex('mx.example.net'), true)
            assert.equal(t.plugin.in_host_regex('example.net.evil.com'), false)
            assert.equal(t.plugin.in_host_regex('b.example.org'), true)
            assert.equal(t.plugin.in_host_regex('d.example.org'), false)
        })

        it('anchors an alternation as a whole', () => {
            load(['^a\\.example\\.com|b\\.example\\.com$'])
            assert.equal(t.plugin.in_host_regex('a.example.com'), true)
            assert.equal(t.plugin.in_host_regex('a.example.com.evil.net'), false)
            assert.equal(t.plugin.in_host_regex('evil.b.example.com'), false)
        })

        it('skips an invalid regex, keeps the rest', () => {
            load(['^*.example.com$', '^mx[0-9]\\.example\\.com$'])
            assert.equal(t.plugin.in_host_regex('mx1.example.com'), true)
            assert.equal(t.plugin.in_host_regex('www.example.com'), false)
        })

        it('still reads the deprecated host_list_regex', () => {
            load(['example.com'], ['example.net'])
            assert.equal(t.plugin.in_host_list('example.com'), true)
            assert.equal(t.plugin.in_host_regex('example.net'), true)
        })

        // GHSA-xf4w-8v5p-24pc class: a RCPT TO domain named after an inherited
        // Object.prototype member must not read as a configured local host
        for (const name of ['__proto__', 'constructor', 'valueOf', 'toString', 'hasOwnProperty', 'isPrototypeOf']) {
            it(`does not treat inherited member '${name}' as a local host`, () => {
                load(['example.com'])
                assert.equal(t.plugin.in_host_list(name), false)
            })
        }
    })

    describe('in_host_regex', () => {
        beforeEach(_set_up)

        const setRegex = (patterns) => {
            t.plugin.hl_re = t.plugin.compile_host_regex(patterns)
        }

        it('returns false when hl_re is not set', () => {
            assert.equal(t.plugin.in_host_regex('test.com'), false)
        })

        const cases = [
            { desc: 'miss', patterns: ['miss.com'], domain: 'test.com', expected: false },
            { desc: 'exact hit', patterns: ['test.com'], domain: 'test.com', expected: true },
            { desc: 're hit', patterns: ['.*est.com'], domain: 'test.com', expected: true },
        ]
        for (const { desc, patterns, domain, expected } of cases) {
            it(desc, () => {
                setRegex(patterns)
                assert.equal(t.plugin.in_host_regex(domain), expected)
            })
        }
    })

    describe('hook_mail', () => {
        beforeEach(_set_up)

        const setRegex = (patterns) => {
            t.plugin.hl_re = t.plugin.compile_host_regex(patterns)
        }

        const callMailHook = (addr) =>
            new Promise((resolve) => {
                t.plugin.hook_mail((rc, msg) => resolve({ rc, msg }), t.connection, [new Address(addr)])
            })

        it('null sender always passes when relaying', async () => {
            t.connection.relaying = true
            const { rc, msg } = await callMailHook('<>')
            assert.equal(rc, undefined)
            assert.equal(msg, undefined)
        })

        it('miss: records mail_from!local in results', async () => {
            t.plugin.host_list = { 'miss.com': true }
            const { rc, msg } = await callMailHook('<user@example.com>')
            assert.equal(rc, undefined)
            assert.equal(msg, undefined)
            assertResult(t.connection.transaction, 'rcpt_to.host_list_base', 'msg', /^mail_from!local$/)
        })

        for (const [desc, setup] of [
            [
                'hit',
                () => {
                    t.plugin.host_list = { 'example.com': true }
                },
            ],
            ['hit, regex, exact', () => setRegex(['example.com'])],
            ['hit, regex, pattern', () => setRegex(['.*mple.com'])],
        ]) {
            it(desc, async () => {
                setup()
                const { rc, msg } = await callMailHook('<user@example.com>')
                assert.equal(rc, undefined)
                assert.equal(msg, undefined)
                assertResult(t.connection.transaction, 'rcpt_to.host_list_base', 'pass', /^mail_from$/)
            })
        }
    })
})
