import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkMail, type Snapshot, type SnapshotMessage } from '../checker-mail.ts'
import { History } from '../history.ts'

/** A history on a fake clock: 10 ms per operation. */
function recorder() {
  let t = 0
  const h = new History(() => (t += 10))
  return {
    h,
    send(id: string, outcome: 'ok' | 'fail' | 'info') {
      h.complete(h.invoke('w1', 'send', { id }), outcome, { id })
    },
    nemesis(f: string) {
      h.event('nemesis', f)
    },
    read(f: 'snapshot' | 'final-read', snap: Snapshot) {
      h.complete(h.invoke('reader', f), 'ok', snap)
    },
  }
}

const msg = (uid: number, id: string | null = `m${uid}`, intact: boolean | null = true): SnapshotMessage => ({
  uid,
  id,
  intact,
})
const snap = (messages: SnapshotMessage[], over: Partial<Snapshot> = {}): Snapshot => ({
  uidValidity: 1000,
  uidNext: Math.max(0, ...messages.map((m) => m.uid)) + 1,
  highestModseq: 10,
  messages,
  ...over,
})

test('a clean run is valid', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.send('m2', 'ok')
  r.read('final-read', snap([msg(1), msg(2)]))
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'valid')
  assert.deepEqual([res.attempted, res.acknowledged, res.read], [2, 2, 2])
  assert.deepEqual(res.lost, [])
})

test('an acknowledged message missing from the final read is lost, and the run is invalid', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.nemesis('kill9')
  r.send('m2', 'ok')
  r.read('final-read', snap([msg(1)]))
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'invalid')
  assert.equal(res.lost.length, 1)
  assert.equal(res.lost[0]?.id, 'm2')
  assert.equal(res.lost[0]?.after?.f, 'kill9')
})

test('a lost message with no earlier fault names none', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.read('final-read', snap([]))
  assert.equal(checkMail(r.h.ops).lost[0]?.after, null)
})

test('an unknown outcome may be present or absent; present ones are recovered', () => {
  const r = recorder()
  r.send('m1', 'info')
  r.send('m2', 'info')
  r.read('final-read', snap([msg(1)]))
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'valid')
  assert.deepEqual(res.recovered, ['m1'])
  assert.equal(res.indeterminate, 2)
})

test('an invoke that never completed counts as unknown', () => {
  const r = recorder()
  r.h.invoke('w1', 'send', { id: 'm1' })
  r.read('final-read', snap([msg(1)]))
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'valid')
  assert.deepEqual(res.recovered, ['m1'])
})

test('mail nobody sent, and mail that was rejected, must not appear', () => {
  const r = recorder()
  r.send('m1', 'fail')
  r.read('final-read', snap([msg(1), msg(2, 'ghost'), msg(3, null)]))
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'invalid')
  assert.deepEqual(res.rejectedButPresent, ['m1'])
  assert.deepEqual(res.unexpected, ['ghost', 'uid-3'])
})

test('a damaged body is reported', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.read('final-read', snap([msg(1, 'm1', false)]))
  const res = checkMail(r.h.ops)
  assert.deepEqual(res.corrupted, ['m1'])
  assert.equal(res.verdict, 'invalid')
})

test('duplicates are valid unless the check is strict', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.read('final-read', snap([msg(1, 'm1'), msg(2, 'm1')]))
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'valid-with-duplicates')
  assert.deepEqual(res.duplicated, { m1: 2 })
  assert.equal(checkMail(r.h.ops, { strictDuplicates: true }).verdict, 'invalid')
})

test('a run without a final read is invalid', () => {
  const r = recorder()
  r.send('m1', 'ok')
  const res = checkMail(r.h.ops)
  assert.equal(res.verdict, 'invalid')
  assert.equal(res.finalReadFound, false)
  assert.equal(res.lost.length, 0)
})

test('a message a read saw and a later read does not is vanished', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.read('snapshot', snap([msg(1)]))
  r.read('final-read', snap([], { uidNext: 2 }))
  const res = checkMail(r.h.ops)
  assert.deepEqual(res.vanished, ['m1'])
  assert.equal(res.verdict, 'invalid')
})

test('a message that changes UID between reads is reported once', () => {
  const r = recorder()
  r.send('m1', 'ok')
  r.read('snapshot', snap([msg(1, 'm1')]))
  r.read('snapshot', snap([msg(5, 'm1')]))
  r.read('final-read', snap([msg(5, 'm1')]))
  assert.deepEqual(checkMail(r.h.ops).uidChanged, [{ id: 'm1', before: 1, after: 5 }])
})

test('UIDVALIDITY must not change; UIDNEXT and HIGHESTMODSEQ must not go down', () => {
  const r = recorder()
  r.read('snapshot', snap([msg(1)], { uidNext: 9, highestModseq: 50 }))
  r.read('snapshot', snap([msg(1)], { uidNext: 5, highestModseq: 40 }))
  r.read('final-read', snap([msg(1)], { uidValidity: 2000, uidNext: 2, highestModseq: 1 }))
  const res = checkMail(r.h.ops)
  assert.equal(res.uidValidityChanged, true)
  assert.equal(res.counterRegressions.length, 2, res.counterRegressions.join('\n'))
})

test('UIDNEXT must exceed every listed UID, and UIDs must increase along the listing', () => {
  const r = recorder()
  r.read('final-read', snap([msg(3), msg(2)], { uidNext: 3 }))
  const res = checkMail(r.h.ops)
  assert.equal(res.counterRegressions.length, 1)
  assert.equal(res.uidOrderViolations.length, 1)
})

test('HIGHESTMODSEQ going down across a UIDVALIDITY change is not a regression of its own', () => {
  const r = recorder()
  r.read('snapshot', snap([], { uidNext: 1, highestModseq: 50 }))
  r.read('final-read', snap([], { uidValidity: 2000, uidNext: 1, highestModseq: 1 }))
  const res = checkMail(r.h.ops)
  assert.deepEqual(res.counterRegressions, [])
  assert.equal(res.uidValidityChanged, true)
})
