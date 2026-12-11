import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { Command, ParseError } from '../../src/imap/ast.ts'
import { toJson } from './support/json.ts'
import { isError, parseText } from './support/parse.ts'

const ok = (text: string): Command => {
  const r = parseText(text, { state: 'authenticated' })
  assert.ok(!isError(r), `${text}: ${(r as ParseError).reason}`)
  return toJson(r) as Command
}
const bad = (text: string, reason: RegExp) => {
  const r = parseText(text, { state: 'authenticated' })
  assert.ok(isError(r), `${text} parsed`)
  assert.match(r.reason, reason)
}

describe('parser: Later tier', () => {
  test('NOTIFY (RFC 5465)', () => {
    assert.deepEqual(ok('a NOTIFY NONE'), { tag: 'a', name: 'NOTIFY', spec: 'NONE' })
    const set = ok(
      'a NOTIFY SET STATUS (selected (MessageNew (UID FLAGS) MessageExpunge)) (subtree (A B) NONE) (mailboxes C (MailboxName))',
    ) as Extract<Command, { name: 'NOTIFY' }>
    const spec = set.spec as Exclude<typeof set.spec, 'NONE'>
    assert.equal(spec.status, true)
    assert.deepEqual(spec.groups[0]?.events, ['MessageNew', 'MessageExpunge'])
    assert.deepEqual(spec.groups[0]?.fetch, [{ item: 'UID' }, { item: 'FLAGS' }])
    assert.equal(spec.groups[1]?.events, 'NONE')
    assert.equal(spec.groups[1]?.mailboxes.filter, 'subtree')
    assert.equal(spec.groups[2]?.mailboxes.filter, 'mailboxes')
    const bare = ok(
      'a NOTIFY SET (personal MessageNew FlagChange) (inboxes (SubscriptionChange ServerMetadataChange))',
    ) as Extract<Command, { name: 'NOTIFY' }>
    assert.deepEqual((bare.spec as unknown as { groups: { events: unknown }[] }).groups[0]?.events, [
      'MessageNew',
      'FlagChange',
    ])
    ok('a NOTIFY SET (subscribed NONE) (selected-delayed (FlagChange AnnotationChange MailboxMetadataChange))')
    bad('a NOTIFY SET (subtree-one A (MessageNew))', /subtree-one is a MULTISEARCH filter/)
    bad('a NOTIFY SET (nowhere (MessageNew))', /Unknown mailbox filter/)
    bad('a NOTIFY SET (personal (Bogus))', /Unknown event/)
    bad('a NOTIFY SET STAT (personal NONE)', /Expected STATUS/)
    bad('a NOTIFY MAYBE', /Expected SET or NONE/)
  })

  test('MULTISEARCH ESEARCH (RFC 7377)', () => {
    const one = ok('a ESEARCH IN (mailboxes "f1" subtree "f2" subtree-one (x y)) RETURN (COUNT) unseen') as Extract<
      Command,
      { name: 'ESEARCH' }
    >
    assert.deepEqual(
      one.sources.map((s) => s.filter),
      ['mailboxes', 'subtree', 'subtree-one'],
    )
    assert.deepEqual(one.return, [{ option: 'COUNT' }])
    const plain = ok('a ESEARCH CHARSET UTF-8 SUBJECT x') as Extract<Command, { name: 'ESEARCH' }>
    assert.deepEqual(plain.sources, [{ filter: 'selected' }])
    assert.equal(plain.charset, 'UTF-8')
    bad('a ESEARCH INBOXES', /Unknown search key INBOXES/)
    ok('a ESEARCH in (personal) all')
  })

  test('URLAUTH (RFC 4467)', () => {
    assert.deepEqual(ok('a RESETKEY'), { tag: 'a', name: 'RESETKEY', mailbox: null, mechanisms: [] })
    const reset = ok('a RESETKEY INBOX INTERNAL x-other') as Extract<Command, { name: 'RESETKEY' }>
    assert.deepEqual(reset.mechanisms, ['INTERNAL', 'X-OTHER'])
    const gen = ok(
      'a GENURLAUTH "imap://u@h/INBOX/;uid=1;urlauth=anonymous" INTERNAL "imap://u@h/x;urlauth=authuser" internal',
    ) as Extract<Command, { name: 'GENURLAUTH' }>
    assert.deepEqual(gen.urls, [
      { url: 'imap://u@h/INBOX/;uid=1;urlauth=anonymous', mechanism: 'INTERNAL' },
      { url: 'imap://u@h/x;urlauth=authuser', mechanism: 'INTERNAL' },
    ])
    bad('a GENURLAUTH "u" in+ternal', /Invalid URLAUTH mechanism/)
    const fetch = ok('a URLFETCH "imap://a" imap://b') as Extract<Command, { name: 'URLFETCH' }>
    assert.deepEqual(fetch.urls, ['imap://a', 'imap://b'])
  })
})
