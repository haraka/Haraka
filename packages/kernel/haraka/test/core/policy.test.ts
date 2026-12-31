import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { accept, compileRule, discard, disconnect, quarantine, reject, tempfail } from '#core'
import { compileRules, matchRule } from '../../src/core/kernel/policy.ts'

describe('compileRule', () => {
  it('parses verb, code, enhanced code and text', () => {
    assert.deepEqual(compileRule('spf', 'mfrom=fail', 'reject'), reject(550, '5.7.1', 'spf: mfrom=fail'))
    assert.deepEqual(compileRule('spf', 'k=v', 'reject 554 5.7.23 SPF failed'), reject(554, '5.7.23', 'SPF failed'))
    assert.deepEqual(compileRule('spf', 'k=v', 'tempfail'), tempfail(451, '4.7.1', 'spf: k=v'))
    assert.deepEqual(compileRule('spf', 'k=v', 'tempfail 450 4.7.24'), tempfail(450, '4.7.24', 'spf: k=v'))
    assert.deepEqual(compileRule('spf', 'k=v', 'accept'), accept())
    assert.deepEqual(compileRule('spf', 'k=v', 'accept 250 2.0.0 fine'), accept('fine'))
    assert.deepEqual(compileRule('spf', 'k=v', 'disconnect'), disconnect())
    assert.deepEqual(compileRule('spf', 'k=v', 'disconnect 421 4.7.0 bye'), disconnect(421, '4.7.0', 'bye'))
    assert.deepEqual(compileRule('spf', 'k=v', 'disconnect 554'), disconnect(554, undefined, 'spf: k=v'))
    assert.deepEqual(compileRule('spf', 'k=v', 'discard'), discard('spf: k=v'))
    assert.deepEqual(compileRule('spf', 'k=v', 'quarantine'), quarantine('spf: k=v'))
    assert.equal(compileRule('spf', 'k=v', ' ignore '), null)
  })

  it('refuses unknown verbs and codes that do not fit', () => {
    for (const bad of [
      'nope',
      'reject 450',
      'tempfail 550',
      'reject 5x0',
      'reject 700',
      'reject 550 4.7.1',
      'reject 550 x',
    ]) {
      assert.throws(() => compileRule('spf', 'k=v', bad), { code: 'POLICY_RULE_INVALID' })
    }
  })
})

describe('matchRule', () => {
  const rules = compileRules('rspamd', {
    'action=reject': 'reject',
    'symbols=R_DKIM_ALLOW': 'quarantine',
    'tags=a': 'ignore',
  })

  it('matches a scalar and any element of a list', () => {
    assert.equal(matchRule(rules, { action: 'reject' })?.key, 'action=reject')
    assert.equal(matchRule(rules, { tags: ['b', 'a'] })?.key, 'tags=a')
    assert.equal(matchRule(rules, { action: 'no_action', tags: ['b'] }), undefined)
  })

  it('matches each key of a map finding, never its values', () => {
    const symbols = { R_DKIM_ALLOW: { name: 'R_DKIM_ALLOW', score: -0.2 }, BAYES_SPAM: { name: 'x', score: 5 } }
    const hit = matchRule(rules, { score: 5, symbols })
    assert.equal(hit?.key, 'symbols=R_DKIM_ALLOW')
    assert.deepEqual(hit?.rule, quarantine('rspamd: symbols=R_DKIM_ALLOW'))
    assert.equal(matchRule(rules, { symbols: { BAYES_SPAM: symbols.BAYES_SPAM } }), undefined)
    assert.equal(matchRule(rules, { symbols: { other: { name: 'R_DKIM_ALLOW' } } }), undefined)
    assert.equal(matchRule(rules, { symbols: {} }), undefined)
  })
})
