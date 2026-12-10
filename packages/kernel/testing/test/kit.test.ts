import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, it } from 'node:test'

import * as constants from '@haraka/constants'

const require = createRequire(import.meta.url)
const fixtures = require('@haraka/v3-test-fixtures')
const { DENYSOFT, CONT, OK } = constants as unknown as Record<string, number>

const plugin = (methods: Record<string, unknown>) => ({ name: 'kit-plugin', ...methods })

describe('runner mode (HARAKA_TEST_KIT=runner)', () => {
  beforeEach(() => {
    process.env.HARAKA_TEST_KIT = 'runner'
  })
  afterEach(() => {
    delete process.env.HARAKA_TEST_KIT
    delete process.env.HARAKA_TEST_ON_ERROR
  })

  it('reports the plugin own next() arguments unchanged', async () => {
    const conn = fixtures.connection.createConnection()
    const p = plugin({ hook_mail: (next: (rc?: number, msg?: string) => void) => next() })
    assert.deepEqual(await fixtures.callHook(p, 'hook_mail', conn, ['a']), { rc: undefined, msg: undefined })
    const q = plugin({ hook_mail: (next: (rc?: number, msg?: string) => void) => next(OK, 'fine') })
    assert.deepEqual(await fixtures.callHook(q, 'hook_mail', conn, ['a']), { rc: OK, msg: 'fine' })
  })

  it('a throw follows on_error: DENYSOFT under tempfail, CONT under continue', async () => {
    const conn = fixtures.connection.createConnection()
    const p = plugin({
      hook_rcpt: () => {
        throw new Error('boom')
      },
    })
    assert.equal((await fixtures.callHook(p, 'hook_rcpt', conn, ['a'])).rc, DENYSOFT)
    process.env.HARAKA_TEST_ON_ERROR = 'continue'
    assert.equal((await fixtures.callHook(p, 'hook_rcpt', conn, ['a'])).rc, CONT)
  })

  it('keeps a hook name the suite set, and falls back to a direct call without a connection', async () => {
    const conn = fixtures.connection.createConnection()
    conn.hook = 'connect'
    let seen = ''
    const p = plugin({
      any: (next: () => void, c: { hook: string }) => {
        seen = c.hook
        next()
      },
    })
    await fixtures.callHook(p, 'any', conn)
    assert.equal(seen, 'connect')
    const bare = plugin({
      hook_x: () => {
        throw new Error('direct')
      },
    })
    await assert.rejects(fixtures.callHook(bare, 'hook_x', {}), /direct/)
    await assert.rejects(fixtures.callHook(bare, 'hook_x', conn, 'a', 'b'), /direct/)
  })

  it('a dropped chain (client gone) reports nothing', async () => {
    const conn = fixtures.connection.createConnection()
    conn.state = constants.connection.state.DISCONNECTING
    const p = plugin({ hook_mail: (next: (rc: number) => void) => next(OK as number) })
    assert.deepEqual(await fixtures.callHook(p, 'hook_mail', conn, ['a']), { rc: undefined, msg: undefined })
  })
})
