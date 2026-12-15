import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fromJsonb, toJsonb } from '#store/sql'

describe('jsonb string escape', () => {
  it('round-trips a NUL and a lone surrogate', () => {
    const value = { body: 'a\0b', mark: '\uE000x', lone: '\uD800' }
    assert.deepEqual(fromJsonb(toJsonb(value)), value)
  })

  // a message body keeps up to 1 MiB of decoded text, any of which may be NUL
  it('round-trips an escaped string longer than a call takes arguments', () => {
    const body = `${'a'.repeat(1_000_000)}\0`
    assert.equal((fromJsonb(toJsonb({ body })) as { body: string }).body, body)
  })
})
