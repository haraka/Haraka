import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { directoryServiceRef } from '#auth'
import { filesServiceRef } from '#files'
import { groupwareServiceRef } from '#groupware'
import { type AccountStore, StoreError, storeServiceRef } from '#store'
import type { AccountId, PrincipalId, TenantId } from 'haraka/core'
import { card } from '../../../../conformance/store/groupware-fixture.ts'
import { GW_ORIGIN } from '../../../../conformance/store/groupware-kit.ts'
import { boxId, input, message } from '../../../../conformance/store/kit.ts'
import { OPERATOR, type Suite, startSuite } from './admin-ui/support/server.ts'

// The quota pool through the real server: the directory's STORAGE limit is shared by mail and files, a file upload
// is judged against both, mail is judged against mail alone.
const SYSTEM = { protocol: 'system', principal: null, session: null } as const
const DELIVER = { protocol: 'deliver', session: null } as const
const LIMIT = 4000

let suite: Suite
let account: AccountId
let id: PrincipalId

before(async () => {
  suite = await startSuite()
  const admin = suite.server.services.get(directoryServiceRef).admin
  const p = await admin?.upsertPrincipal({
    kind: 'individual',
    name: 'pool@admin.test',
    tenant: null as TenantId | null,
    account: 'pool' as AccountId,
    emails: ['pool@admin.test'],
    disabled: false,
    quota: { storage: LIMIT, messages: null, mailboxes: null },
  })
  id = p?.id as PrincipalId
  account = p?.account as AccountId
})
after(async () => {
  await suite?.close()
})

const mailOf = async () => {
  const store = suite.server.services.get(storeServiceRef)
  await store.ensureAccount(account)
  return store.open(account)
}
const mailBytes = async (mail: AccountStore) => (await mail.quota())[0]?.resources.get('STORAGE')?.usage as number
const deliver = async (mail: AccountStore, n: number, bytes: number) => {
  const inbox = await boxId(mail, 'INBOX')
  const text = message(n, {}, 'x'.repeat(bytes))
  return mail.append(inbox, [await input(mail, text)], DELIVER)
}
const overQuota = (err: unknown) => err instanceof StoreError && err.code === 'STORE_OVER_QUOTA'
const filesOverQuota = (err: unknown) => (err as { code?: string }).code === 'FILES_OVER_QUOTA'

describe('one quota pool for mail and files', () => {
  it('refuses a file that would take mail and files over the limit, and shows the pool in usage', async () => {
    const mail = await mailOf()
    await deliver(mail, 1, 500)
    const used = await mailBytes(mail)
    const files = await suite.server.services.get(filesServiceRef).open(account)
    const root = await files.root()
    const room = LIMIT - used
    await files.put({ parent: root.id, name: 'big.bin' }, new Blob([new Uint8Array(room - 100)]).stream(), {
      origin: SYSTEM,
    })
    await assert.rejects(
      files.put({ parent: root.id, name: 'more.bin' }, new Blob([new Uint8Array(200)]).stream(), { origin: SYSTEM }),
      filesOverQuota,
    )
    const quota = await files.quota()
    assert.deepEqual(
      [quota.used, quota.limit, quota.available, quota.files.bytes],
      [LIMIT - 100, LIMIT, 100, room - 100],
    )
    await mail.close()
  })

  it('delivers mail while files fill the pool, and refuses mail only when mail alone is over the limit', async () => {
    const mail = await mailOf()
    const before = await mailBytes(mail)
    const files = await suite.server.services.get(filesServiceRef).open(account)
    assert.equal((await files.quota()).available, 100)
    await deliver(mail, 2, 400)
    const after = await mailBytes(mail)
    assert.ok(after > before)
    assert.ok((await files.quota()).used > LIMIT, 'the pool is over its limit, which only stops file uploads')
    assert.equal((await files.quota()).available, 0)
    await assert.rejects(deliver(mail, 3, LIMIT), overQuota)
    assert.equal(await mailBytes(mail), after)
    await mail.close()
  })

  it('limits calendars and contacts to what mail and files leave', async () => {
    const groupware = await suite.server.services.get(groupwareServiceRef).open(account)
    const book = await groupware.collectionByName('addressbook', 'default')
    const c = card({ fn: 'Pool', uid: 'pool-1' })
    const put = () =>
      groupware.put(book?.id as never, 'pool.vcf', c.bytes, c.parsed, {
        precondition: { type: 'none' },
        contentType: 'text/vcard; charset=utf-8',
        origin: GW_ORIGIN,
      })
    // mail alone is under the limit; mail and files together are over it
    await assert.rejects(put(), (err: unknown) => (err as { code?: string }).code === 'GW_OVER_QUOTA')
  })

  it('counts Trash as usage until the file is destroyed', async () => {
    const files = await suite.server.services.get(filesServiceRef).open(account)
    const root = await files.root()
    const big = await files.child(root.id, 'big.bin')
    const tiny = (name: string) => files.put({ parent: root.id, name }, new Blob(['tiny']).stream(), { origin: SYSTEM })
    await assert.rejects(tiny('a.txt'), filesOverQuota)
    await files.trash([big?.id as never], { onExists: 'fail', origin: SYSTEM, atomic: false })
    await assert.rejects(tiny('a.txt'), filesOverQuota)
    await files.destroy([big?.id as never], false, { onExists: 'fail', origin: SYSTEM, atomic: false })
    assert.equal((await tiny('a.txt')).created, true)
    const groupware = await suite.server.services.get(groupwareServiceRef).open(account)
    const book = await groupware.collectionByName('addressbook', 'default')
    const c = card({ fn: 'Pool', uid: 'pool-1' })
    await groupware.put(book?.id as never, 'pool.vcf', c.bytes, c.parsed, {
      precondition: { type: 'none' },
      contentType: 'text/vcard; charset=utf-8',
      origin: GW_ORIGIN,
    })
  })

  it('is the number the usage endpoint reports as used', async () => {
    const signIn = await fetch(`${suite.url}/auth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(OPERATOR),
    })
    const token = ((await signIn.json()) as { access_token: string }).access_token
    const res = await fetch(`${suite.url}/api/v1/store/usage/${id}`, { headers: { authorization: `Bearer ${token}` } })
    const usage = (await res.json()) as { used: number; limit: number }
    assert.equal(usage.limit, LIMIT)
    assert.ok(usage.used > 0)
  })
})
