import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness } from './support.ts'

const A = ALICE.accountId

/** Malformed standard arguments answer invalidArguments (RFC 8620 §3.6.2), never serverFail. */
describe('malformed arguments', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('answer invalidArguments', async () => {
    const using = [...h.jmap.capabilities]
    const calls: [string, Record<string, unknown>][] = [
      ['EmailSubmission/query', { accountId: A, sort: [null] }],
      ['Quota/query', { accountId: A, filter: { scope: 5 } }],
      ['Quota/query', { accountId: A, filter: { resourceType: 'octets' } }],
      ['Principal/query', { accountId: A, sort: [null] }],
      ['Mailbox/queryChanges', { accountId: A, sinceQueryState: '0', maxChanges: 'x' }],
    ]
    for (const [name, args] of calls) {
      const [res] = await h.call([[name, args, 'c']], { using })
      assert.deepEqual([res?.[0], res?.[1].type], ['error', 'invalidArguments'], `${name} ${JSON.stringify(args)}`)
    }
  })
})
