import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PrincipalId } from 'haraka/core'
import type { PrincipalResolver, SharingPrincipal } from '#store'
import type { MethodContext } from '../../src/jmap/dispatch.ts'
import { principalMethods } from '../../src/jmap/principals.ts'
import type { SharingContext } from '../../src/jmap/share.ts'

/** A directory of `size` people, paged by a numeric cursor, that counts the searches it is told to end. */
function directory(size: number) {
  const ended: string[] = []
  const person = (i: number): SharingPrincipal =>
    ({
      id: `p${i}` as PrincipalId,
      kind: 'individual',
      name: `user${i}`,
      tenant: null,
      account: null,
      emails: [],
      disabled: false,
    }) as unknown as SharingPrincipal
  const principals = {
    async search(q: { readonly limit: number; readonly after?: string }) {
      const from = Number(q.after ?? 0)
      const to = Math.min(from + q.limit, size)
      return {
        items: Array.from({ length: to - from }, (_, k) => person(from + k)),
        next: to < size ? String(to) : null,
      }
    },
    endSearch: (cursor: string) => void ended.push(cursor),
  } as unknown as PrincipalResolver
  const shared = {
    principals,
    shareWithAnyone: false,
    own: async () => ({ id: 'a1' }),
    actor: async () => ({ tenant: null }),
    accessible: async () => [],
  } as unknown as SharingContext
  const [, spec] = principalMethods(shared, null).find(([name]) => name === 'Principal/query') as [
    string,
    { handler: (args: Record<string, unknown>, ctx: MethodContext) => Promise<Record<string, unknown>> },
  ]
  const query = () => spec.handler({ accountId: 'a1', calculateTotal: true }, {} as MethodContext)
  return { ended, query }
}

test('Principal/query ends the directory search it stops at its cap', async () => {
  const big = directory(12_000)
  assert.equal((await big.query()).total, 10_001, 'everyone, then the 10,000 cap of the walk')
  assert.deepEqual(big.ended, ['10000'])
  const small = directory(1_200)
  assert.equal((await small.query()).total, 1_201)
  assert.deepEqual(small.ended, [], 'a search read to its end has nothing to end')
})
