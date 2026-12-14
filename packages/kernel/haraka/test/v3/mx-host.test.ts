import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mxHost } from '../../src/v3/hmail.ts'

test('an MX with auth_user and no auth_pass is refused, not tried with an empty password', () => {
  for (const auth_pass of [undefined, '']) {
    assert.throws(
      () => mxHost({ exchange: 'up.test', auth_user: 'alice', auth_pass }, 'example.com'),
      /auth_user .*no auth_pass/,
    )
  }
  assert.deepEqual(mxHost({ exchange: 'up.test', auth_user: 'alice', auth_pass: 'p' }, 'example.com').auth, {
    user: 'alice',
    pass: 'p',
  })
})
