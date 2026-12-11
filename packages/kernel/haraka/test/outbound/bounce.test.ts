import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { BOUNCE_CATEGORIES, type Reply } from '#core'
import {
  type BounceRule,
  classifyReply,
  compileBouncePack,
  parseReplyText,
  ShapingError,
  shippedBounceRules,
  validateBouncePack,
} from '../../src/outbound/index.ts'

const reply = (code: number, enhanced: string | undefined, ...lines: string[]): Reply =>
  ({ code, ...(enhanced && { enhanced }), lines }) as Reply

const pack = (rules: unknown[], name = 't') => compileBouncePack({ version: 1, pack: name, rules }, 'file.yaml').rules

describe('bounce rule packs: format', () => {
  const issue = (doc: unknown) => {
    try {
      validateBouncePack(doc, 'local.yaml')
    } catch (err) {
      assert.ok(err instanceof ShapingError)
      return err.message
    }
    return null
  }

  it('takes a versioned pack and leaves an empty file empty', () => {
    assert.equal(issue({ version: 1, pack: 'mine', rules: [{ category: 'spam', match: 'junk' }] }), null)
    assert.equal(issue(null), null)
    assert.deepEqual(compileBouncePack(undefined, 'bounce_rules.yaml'), { name: 'bounce_rules.yaml', rules: [] })
  })

  it('names what is wrong, with its path', () => {
    assert.equal(issue({ rules: [] }), 'version: expected 1')
    assert.equal(issue({ version: 1, rulez: [] }), 'rulez: unknown key')
    assert.equal(issue({ version: 1, pack: 'Bad Name' }), 'pack: bad name')
    assert.equal(
      issue({ version: 1, rules: [{ match: 'x' }] }),
      `rules.0.category: expected one of ${Object.keys(BOUNCE_CATEGORIES).join(', ')}`,
    )
    assert.equal(issue({ version: 1, rules: [{ category: 'spam' }] }), 'rules.0: expected code, enhanced or match')
    assert.equal(issue({ version: 1, rules: [{ category: 'spam', text: 'x' }] }), 'rules.0.text: unknown key')
    assert.match(
      issue({ version: 1, rules: [{ category: 'spam', match: ['ok', '(a'] }] }) ?? '',
      /^rules\.0\.match\.1: /,
    )
    assert.equal(
      issue({ version: 1, rules: [{ category: 'spam', code: 42 }] }),
      'rules.0.code.0: expected a reply code (550) or class (5)',
    )
    assert.equal(
      issue({ version: 1, rules: [{ category: 'spam', enhanced: '5.1' }] }),
      'rules.0.enhanced.0: expected a status code (5.1.1), x for the class (x.1.1) or * for the detail (5.1.*)',
    )
  })

  it('compiles rule ids from the pack name, else the file name', () => {
    const named = compileBouncePack({ version: 1, pack: 'mine', rules: [{ category: 'spam', match: 'a' }] }, 'f')
    const unnamed = compileBouncePack({ version: 1, rules: [{ category: 'spam', match: 'a' }] }, 'bounce_rules.yaml')
    assert.deepEqual([named.rules[0]?.id, unnamed.rules[0]?.id], ['mine/0', 'bounce_rules.yaml/0'])
  })
})

describe('classifyReply', () => {
  const rules: readonly BounceRule[] = pack([
    { category: 'rate_limit', code: 421, enhanced: '4.7.28' },
    { category: 'mailbox_full', enhanced: 'x.2.2' },
    { category: 'invalid_recipient', enhanced: '5.1.*' },
    { category: 'spam', match: ['(?i)spam', 'junk'] },
    { category: 'reputation', code: 5, match: '^5\\d\\d 5\\.7\\.6\\d\\d ' },
    { category: 'transient', code: 4 },
  ])
  const cat = (r: Reply) => classifyReply(rules, r).category

  it('needs every condition a rule gives', () => {
    assert.equal(cat(reply(421, '4.7.28', 'slow down')), 'rate_limit')
    assert.equal(cat(reply(451, '4.7.28', 'slow down')), 'transient')
  })

  it('reads x as either class and * as any detail', () => {
    assert.equal(cat(reply(452, '4.2.2', 'full')), 'mailbox_full')
    assert.equal(cat(reply(552, '5.2.2', 'full')), 'mailbox_full')
    assert.equal(cat(reply(550, '5.1.10', 'null MX')), 'invalid_recipient')
    assert.equal(cat(reply(550, '5.2.1', 'disabled')), 'other')
  })

  it('matches regexes against "<code> <enhanced> <text>", lines joined', () => {
    assert.equal(cat(reply(550, '5.7.1', 'looks like', 'SPAM to us')), 'spam')
    assert.equal(cat(reply(550, '5.7.606', 'Access denied, banned sending IP')), 'reputation')
    assert.equal(cat(reply(550, '5.7.6', 'algorithm')), 'other')
  })

  it('names the rule that matched; none: transient for 4xx, other else', () => {
    assert.deepEqual(classifyReply(rules, reply(550, '5.2.2', 'x')), { category: 'mailbox_full', rule: 't/1' })
    assert.deepEqual(classifyReply([], reply(451, undefined, 'x')), { category: 'transient', rule: null })
    assert.deepEqual(classifyReply([], reply(550, undefined, 'x')), { category: 'other', rule: null })
  })

  it('reads the enhanced code from the text of a peer that did not offer ENHANCEDSTATUSCODES', () => {
    assert.equal(cat(reply(550, undefined, '5.1.1 no such user')), 'invalid_recipient')
    // a status of another class than the reply is not one (RFC 3463 §2)
    assert.equal(cat(reply(550, undefined, '4.2.2 full')), 'other')
  })

  it('keeps its memory of recent replies bounded, and answers the same after forgetting', () => {
    for (let i = 0; i < 1500; i++) assert.equal(cat(reply(552, '5.2.2', `box ${i} full`)), 'mailbox_full')
    assert.equal(cat(reply(552, '5.2.2', 'box 0 full')), 'mailbox_full')
    assert.equal(cat(reply(550, undefined)), 'other')
  })

  it('reads only the start of a long reply, so a 64 KB reply costs no more than a short one', () => {
    const late = pack([{ category: 'virus', match: 'EICAR' }])
    const long = (i: number) => reply(550, '5.7.1', `${i} ${'x'.repeat(64 * 1024)} EICAR`)
    assert.equal(classifyReply(late, reply(550, '5.7.1', 'found EICAR')).category, 'virus')
    assert.equal(classifyReply(late, long(0)).category, 'other')
    const shipped = shippedBounceRules()
    const start = performance.now()
    for (let i = 0; i < 20; i++) classifyReply(shipped, long(i))
    assert.ok(performance.now() - start < 2000)
  })
})

describe('parseReplyText', () => {
  it('reads one line, or a multi-line reply as sent', () => {
    assert.deepEqual(parseReplyText('550 5.1.1 no such user'), reply(550, '5.1.1', 'no such user'))
    assert.deepEqual(
      parseReplyText('550-5.1.1 The email account that you tried to reach does not exist.\r\n550 5.1.1 Learn more'),
      reply(550, '5.1.1', 'The email account that you tried to reach does not exist.', 'Learn more'),
    )
  })

  it('reads a DSN Diagnostic-Code', () => {
    assert.deepEqual(parseReplyText('Diagnostic-Code: smtp; 452 4.2.2 over quota'), reply(452, '4.2.2', 'over quota'))
    assert.deepEqual(
      parseReplyText('smtp;550 Requested action not taken'),
      reply(550, undefined, 'Requested action not taken'),
    )
  })

  it('keeps text without a reply code as text', () => {
    assert.deepEqual(parseReplyText('  mailbox full  '), reply(0, undefined, 'mailbox full'))
    assert.deepEqual(parseReplyText('421 '), reply(421, undefined, ''))
  })
})
