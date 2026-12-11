import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { RequestError } from '../../src/jmap/index.ts'
import { ALICE, BOB, harness, USING } from './support.ts'

describe('JmapServer.call (in-process requests)', () => {
  it('runs method calls as the principal, sharing state with HTTP', async () => {
    const h = await harness()
    try {
      const res = await h.jmap.call(ALICE, {
        using: USING,
        methodCalls: [['Mailbox/get', { accountId: ALICE.accountId, properties: ['role'] }, '0']],
      })
      const [name, args] = res.methodResponses[0] as unknown as [
        string,
        { list: { role: string | null }[]; state: string },
      ]
      assert.equal(name, 'Mailbox/get')
      assert.ok(args.list.some((m) => m.role === 'inbox'))
      const [viaHttp] = await h.call([['Mailbox/get', { accountId: ALICE.accountId, ids: [] }, '0']])
      assert.equal(((viaHttp as unknown[])[1] as { state: string }).state, args.state)
      assert.equal(typeof res.sessionState, 'string')
    } finally {
      await h.close()
    }
  })

  it('applies the same access checks and request validation', async () => {
    const h = await harness()
    try {
      const res = await h.jmap.call(BOB, {
        using: USING,
        methodCalls: [['Mailbox/get', { accountId: ALICE.accountId }, '0']],
      })
      assert.equal(((res.methodResponses[0] as readonly unknown[])[1] as { type: string }).type, 'accountNotFound')
      await assert.rejects(h.jmap.call(ALICE, { using: ['urn:x'], methodCalls: [] }), RequestError)
      await assert.rejects(h.jmap.call(ALICE, { nope: true }), RequestError)
    } finally {
      await h.close()
    }
  })

  it('counts against maxConcurrentRequests', async () => {
    const h = await harness({ server: { limits: { maxConcurrentRequests: 1 } } })
    try {
      const slow = h.jmap.call(ALICE, {
        using: USING,
        methodCalls: [['Mailbox/get', { accountId: ALICE.accountId }, '0']],
      })
      await assert.rejects(
        h.jmap.call(ALICE, { using: USING, methodCalls: [] }),
        (e: unknown) => e instanceof RequestError && e.type === 'limit',
      )
      await slow
    } finally {
      await h.close()
    }
  })
})
