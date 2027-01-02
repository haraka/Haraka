import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildMessage, inspect } from '../message.ts'
import { Rng } from '../rng.ts'

test('a built message names its id and verifies', () => {
  const raw = buildMessage('run-w1-7', 'alice@jep.test', 3000, new Rng(1))
  assert.deepEqual(inspect(raw), { id: 'run-w1-7', intact: true })
  assert.ok(raw.length > 3000 && raw.endsWith('\r\n'))
})

test('the same seed builds the same bytes', () => {
  assert.equal(buildMessage('a', 'x@y.test', 500, new Rng(2)), buildMessage('a', 'x@y.test', 500, new Rng(2)))
})

test('a changed body fails the hash', () => {
  const raw = buildMessage('a', 'x@y.test', 500, new Rng(3))
  const bad = `${raw.slice(0, -10)}XXXXXXXX\r\n`
  assert.deepEqual(inspect(bad), { id: 'a', intact: false })
})

test('headers alone give the id and no verdict on the body', () => {
  const raw = buildMessage('a', 'x@y.test', 500, new Rng(4))
  assert.deepEqual(inspect(raw.slice(0, raw.indexOf('\r\n\r\n'))), { id: 'a', intact: null })
})

test('mail that is not ours has no id', () => {
  assert.deepEqual(inspect('Message-ID: <x@other.test>\r\n\r\nhi\r\n'), { id: null, intact: null })
})

test('an empty body still builds and verifies', () => {
  assert.deepEqual(inspect(buildMessage('a', 'x@y.test', 0, new Rng(6))), { id: 'a', intact: true })
})
