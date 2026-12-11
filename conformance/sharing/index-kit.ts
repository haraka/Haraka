import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, PrincipalId, TenantId } from 'haraka/core'
import type { ShareIndexDriver } from 'haraka-suite/store'

const A = 'alice' as AccountId
const B = 'bob' as AccountId
const BOB = 'p-bob' as PrincipalId
const TEAM = 'p-team' as PrincipalId
const T1 = 't1' as TenantId
const T2 = 't2' as TenantId

/** The `ShareIndexDriver` contract (docs/reference/sharing.md §3): every index driver passes it unchanged. */
export function shareIndexTests(
  name: string,
  open: () => Promise<{ index: ShareIndexDriver; destroy(): Promise<void> }>,
) {
  describe(`${name}: share index`, () => {
    it("replaces an object's rows, finds them by grantee, and scopes anyone to its tenant", async () => {
      const { index, destroy } = await open()
      try {
        await index.replace(A, 'mailbox', '1', [
          { grantee: BOB, tenant: T1, rights: 'lr' },
          { grantee: 'anyone', tenant: T1, rights: 'l' },
        ])
        await index.replace(A, 'calendar', 'C1', [{ grantee: TEAM, tenant: T1, rights: 'lrs0' }])
        await index.replace(B, 'account', '', [{ grantee: 'anyone', tenant: T2, rights: 'l' }])
        const mine = await index.find([BOB, TEAM, 'anyone'], T1)
        assert.deepEqual(
          mine.map((r) => [r.account, r.kind, r.object, r.grantee, r.rights]).toSorted(),
          [
            [A, 'calendar', 'C1', TEAM, 'lrs0'],
            [A, 'mailbox', '1', 'anyone', 'l'],
            [A, 'mailbox', '1', BOB, 'lr'],
          ].toSorted(),
        )
        assert.deepEqual(
          (await index.find(['anyone'], T2)).map((r) => r.account),
          [B],
        )
        assert.deepEqual(await index.find(['anyone'], null), [])
        await index.replace(A, 'mailbox', '1', [{ grantee: BOB, tenant: T1, rights: 'lrs' }])
        await index.replace(A, 'mailbox', '1', [{ grantee: BOB, tenant: T1, rights: 'lrs' }])
        assert.deepEqual(
          (await index.entriesOf(A)).map((r) => [r.kind, r.object, r.grantee, r.rights, r.tenant]).toSorted(),
          [
            ['calendar', 'C1', TEAM, 'lrs0', T1],
            ['mailbox', '1', BOB, 'lrs', T1],
          ].toSorted(),
        )
        await index.removeGrantee(TEAM)
        assert.deepEqual(
          (await index.entriesOf(A)).map((r) => r.grantee),
          [BOB],
        )
        await index.removeAccount(A)
        assert.deepEqual(await index.entriesOf(A), [])
        assert.equal((await index.entriesOf(B)).length, 1)
      } finally {
        await destroy()
      }
    })

    it('counts subscriptions per principal and account', async () => {
      const { index, destroy } = await open()
      try {
        await index.setSubscribed(BOB, A, 2)
        await index.setSubscribed(BOB, B, 1)
        await index.setSubscribed(BOB, B, 3)
        assert.deepEqual((await index.subscribedAccounts(BOB)).toSorted(), [A, B])
        await index.setSubscribed(BOB, A, 0)
        assert.deepEqual(await index.subscribedAccounts(BOB), [B])
        await index.removeAccount(B)
        assert.deepEqual(await index.subscribedAccounts(BOB), [])
        await index.setSubscribed(BOB, A, 1)
        await index.removeGrantee(BOB)
        assert.deepEqual(await index.subscribedAccounts(BOB), [])
      } finally {
        await destroy()
      }
    })
  })
}
