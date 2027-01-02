import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkMail } from '../checker-mail.ts'
import { parseDuration } from '../duration.ts'
import { History } from '../history.ts'
import { summarize } from '../summary.ts'

test('durations: units, fractions, bare seconds', () => {
  assert.equal(parseDuration('500ms'), 500)
  assert.equal(parseDuration('60s'), 60_000)
  assert.equal(parseDuration('2m'), 120_000)
  assert.equal(parseDuration('1.5h'), 5_400_000)
  assert.equal(parseDuration('30'), 30_000)
  assert.throws(() => parseDuration('soon'), /not a duration/)
})

test('a summary lists every violation with examples, and truncates a long list', () => {
  const h = new History()
  for (let i = 0; i < 12; i++) h.complete(h.invoke('w1', 'send', { id: `m${i}` }), 'ok', { id: `m${i}` })
  h.event('nemesis', 'kill9')
  assert.match(summarize(checkMail(h.ops)), /no final read/)
  h.complete(h.invoke('reader', 'final-read'), 'ok', { uidValidity: 1, uidNext: 1, highestModseq: 1, messages: [] })
  const text = summarize(checkMail(h.ops))
  assert.match(text, /verdict: invalid/)
  assert.match(text, /LOST acknowledged messages \(12\): m0, .*, \.\.\./)
})

test('a summary of a broken read names each kind of damage', () => {
  const h = new History()
  h.complete(h.invoke('w1', 'send', { id: 'a' }), 'ok', { id: 'a' })
  h.complete(h.invoke('w1', 'send', { id: 'r' }), 'fail', { id: 'r' })
  h.event('nemesis', 'pause')
  const snap = (over: object, messages: object[]) =>
    h.complete(h.invoke('reader', 'snapshot'), 'ok', {
      uidValidity: 1,
      uidNext: 9,
      highestModseq: 9,
      messages,
      ...over,
    })
  snap({}, [{ uid: 1, id: 'a', intact: true }])
  h.complete(h.invoke('reader', 'final-read'), 'ok', {
    uidValidity: 2,
    uidNext: 2,
    highestModseq: 1,
    messages: [
      { uid: 3, id: 'a', intact: false },
      { uid: 2, id: 'a', intact: true },
      { uid: 4, id: 'r', intact: true },
      { uid: 5, id: 'zz', intact: true },
    ],
  })
  const text = summarize(checkMail(h.ops))
  for (const part of [
    'unexpected messages (1): zz',
    'rejected but delivered (1): r',
    'duplicated (1): a x2',
    'corrupted bodies (1): a',
    'UID changed (1): a 1->3',
    'counter regressions',
    'UID order violations in reads (1)',
    'UIDVALIDITY changed',
  ])
    assert.ok(text.includes(part), `${part}\n${text}`)
  assert.match(summarize(checkMail(h.ops)), /verdict: invalid/)
})

test('a lost message after a fault says which', () => {
  const h = new History()
  h.event('nemesis', 'kill9')
  h.complete(h.invoke('w1', 'send', { id: 'a' }), 'ok', { id: 'a' })
  h.complete(h.invoke('reader', 'final-read'), 'ok', { uidValidity: 1, uidNext: 1, highestModseq: 1, messages: [] })
  assert.match(summarize(checkMail(h.ops)), /a \(\d+ ms after kill9\)/)
})
