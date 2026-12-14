import assert from 'node:assert/strict'
import { test } from 'node:test'
import { endpoint } from '../src/create-server.ts'

test('the listening line brackets an IPv6 host', () => {
  assert.equal(endpoint('::', 25), '[::]:25')
  assert.equal(endpoint('0.0.0.0', 25), '0.0.0.0:25')
})
