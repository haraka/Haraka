import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { ALICE, BOB, harness, type Harness } from './support.ts'

/** RFC 8620 §5.1, §5.3, §5.4, RFC 8621 §4.8–4.9: oversized standard arguments, for every method that takes them. */
function oversized(name: string, n: number): Record<string, unknown> | null {
  const ids = Array.from({ length: n }, (_, i) => `x${i}`)
  const map = Object.fromEntries(ids.map((i) => [i, {}]))
  const accountId = ALICE.accountId
  const verb = name.slice(name.indexOf('/') + 1)
  if (verb === 'get') return { accountId, ids }
  if (verb === 'set') return { accountId, destroy: ids }
  if (verb === 'copy') return { fromAccountId: BOB.accountId, accountId, create: map }
  if (verb === 'parse') return { accountId, blobIds: ids }
  if (verb === 'lookup') return { accountId, typeNames: [], ids }
  if (name === 'Email/import') return { accountId, emails: map }
  return null
}

describe('object limits for every method (maxObjectsInGet, maxObjectsInSet)', () => {
  let h: Harness
  after(() => h?.close())

  it('refuses one object over the limit with requestTooLarge, before the method runs', async () => {
    h = await harness()
    const using = [...h.jmap.capabilities]
    const checked: string[] = []
    for (const name of [...h.jmap.methods.keys()].sort()) {
      const args = oversized(name, 501)
      if (args === null) continue
      const [res] = await h.call([[name, args, 'c']], { using })
      assert.deepEqual([name, res[0], res[1].type], [name, 'error', 'requestTooLarge'])
      checked.push(name)
    }
    for (const name of [
      'SieveScript/get',
      'SieveScript/set',
      'PushSubscription/get',
      'Email/copy',
      'Email/import',
      'Blob/lookup',
    ])
      assert.ok(checked.includes(name), name)
  })
})
