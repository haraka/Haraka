import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { QueueId } from '#core'
import {
  CorruptFileError,
  decodeNative,
  decodeV3,
  encodeNative,
  formatNative,
  formatTmp,
  parseName,
  tmpPid,
  v3Address,
} from '../../src/queue/qfile.ts'

const v3 = { queueTime: 1, nextAttempt: 2, attempts: 0, pid: 3, uniq: 'u', counter: 4, host: 'h' }

test('native names round-trip; malformed ones are not queue files', () => {
  const name = {
    fmt: 4 as const,
    id: 'ABC-1.2' as QueueId,
    rev: 3,
    state: 'L' as const,
    nextAttempt: 10,
    attempts: 1,
    expires: 99,
    token: 'tok',
  }
  assert.deepEqual(parseName(formatNative(name)), { kind: 'native', name })
  assert.equal(parseName(formatNative({ ...name, fmt: 3 }))?.kind, 'native')
  for (const bad of [
    'q4_5_id_1_R_1_0_0_-',
    'q4_4_bad/id_1_R_1_0_0_-',
    'q4_4_id_1_X_1_0_0_-',
    'q4_4_id_x_R_1_0_0_-',
    'q4_4_id_1_R_1_0_0_t!k',
    'q4_4_id_1_R_1_0_0',
    'README',
    '1_2_3_4_5_6',
    'a_b_c_d_e_f_g',
    '1_2_3_4_u!_6_h',
    '1_2_3_x.host',
  ]) {
    assert.equal(parseName(bad), null, bad)
  }
})

test('v3 names: the 7-field form and the pre-2017 4-field form', () => {
  assert.deepEqual(parseName('1772445600000_1772445600001_2_4242_Fresh1_7_mx\\1371.example'), {
    kind: 'v3',
    id: 'v3.1772445600000.4242.Fresh1.7',
    name: {
      queueTime: 1772445600000,
      nextAttempt: 1772445600001,
      attempts: 2,
      pid: 4242,
      uniq: 'Fresh1',
      counter: 7,
      host: 'mx\\1371.example',
    },
  })
  const old = parseName('1484878079415_0_12345_8888.mta1.example.com')
  assert.equal(old?.kind, 'v3')
  assert.deepEqual(old?.kind === 'v3' && old.name, {
    queueTime: 1484878079415,
    nextAttempt: 1484878079415,
    attempts: 0,
    pid: 12345,
    uniq: '8888',
    counter: 0,
    host: 'mta1.example.com',
  })
})

test('temp file names carry the writer pid', () => {
  assert.equal(tmpPid(formatTmp(77, 'host_n', 1)), 77)
  assert.equal(tmpPid('__tmp__.1_2_0_55_u_1_h'), 55)
  assert.equal(tmpPid('__tmp__.whatever'), null)
})

test('v3 addresses: serialised objects and strings', () => {
  const a = v3Address({ original: '<Bob@Example.COM>', original_host: 'Example.COM', host: 'example.com', user: 'Bob' })
  assert.deepEqual(
    [a.address, a.user, a.host, a.original, a.isNull(), a.format()],
    ['Bob@example.com', 'Bob', 'example.com', 'Bob@Example.COM', false, '<Bob@example.com>'],
  )
  const nul = v3Address({ original: '<>', user: null, host: null })
  assert.equal(nul.isNull(), true)
  assert.equal(nul.format(), '<>')
  assert.equal(v3Address({ user: 'postmaster' }).address, 'postmaster')
  assert.equal(v3Address(null).address, '')
  assert.equal(v3Address('<x@Y.org>').address, 'x@y.org')
  assert.equal(v3Address('postmaster').host, null)
  assert.equal(v3Address('').isNull(), true)
})

test('v3 todo: malformed todos are corrupt', () => {
  const id = 'v3.1' as QueueId
  assert.throws(() => decodeV3('\n{"domain":"x"', 0, id, v3), CorruptFileError)
  assert.throws(() => decodeV3('{"rcpt_to":[]}', 0, id, v3), CorruptFileError)
  assert.throws(() => decodeV3('{"domain":"x","rcpt_to":{}}', 0, id, v3), CorruptFileError)
  const item = decodeV3('{"domain":"X.org","rcpt_to":["a@x.org"],"mail_from":"<>"}', 5, id, { ...v3, attempts: 1 })
  assert.equal(item.traceId, id)
  assert.equal(item.queuedAt, 1)
  assert.deepEqual(item.notes, {})
  assert.equal(item.rcpts[0]?.status, 'deferred')
  assert.equal(item.tlsPolicy, null)
})

test('native header: version is checked', () => {
  assert.throws(() => decodeNative('{"v":2}', 0), CorruptFileError)
  const item = decodeV3('{"domain":"x.org","rcpt_to":["a@x.org"],"mail_from":"b@x.org"}', 5, 'v3.1' as QueueId, v3)
  const back = decodeNative(encodeNative(item), 9)
  assert.equal(back.size, 9)
  assert.equal(back.mailFrom.format(), '<b@x.org>')
  assert.equal(back.rcpts[0]?.address.address, 'a@x.org')
})

test('native header: one that is JSON but not a queue item is corrupt, not an I/O error', () => {
  const item = JSON.parse(
    encodeNative(decodeV3('{"domain":"x.org","rcpt_to":["a@x.org"]}', 5, 'v3.1' as QueueId, v3)),
  ) as Record<string, unknown>
  const without = (k: string) => JSON.stringify({ ...item, [k]: undefined })
  for (const bad of [
    without('rcpts'),
    without('mailFrom'),
    without('destination'),
    JSON.stringify({ ...item, rcpts: [null] }),
    JSON.stringify({ ...item, rcpts: [{ status: 'pending' }] }),
    JSON.stringify({ ...item, destination: { class: 'remote' } }),
    '[1]',
    'null',
  ])
    assert.throws(() => decodeNative(bad, 0), CorruptFileError, bad)
})
