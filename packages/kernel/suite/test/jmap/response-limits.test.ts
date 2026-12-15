import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, message, only } from './support.ts'

const A = ALICE.accountId

describe('response size: repeated ids and the maxSizeRequest budget', () => {
  let h: Harness
  let blobs: string[]
  let emails: string[]
  before(async () => {
    h = await harness({ server: { limits: { maxSizeRequest: 100_000 } } })
    blobs = []
    for (const fill of [97, 98]) {
      const res = await h.fetch(`/jmap/upload/${A}/`, { method: 'POST', body: new Uint8Array(60_000).fill(fill) })
      blobs.push(((await res.json()) as Json).blobId)
    }
    for (const c of ['a', 'b']) await h.deliver(message({ subject: `big ${c}`, body: c.repeat(60_000) }))
    emails = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'big' } }, 'q']])).ids
  })
  after(() => h.close())

  it('lists a repeated id once (RFC 8620 §5.1)', async () => {
    const [blob, email] = await h.call([
      ['Blob/get', { accountId: A, ids: [blobs[0], blobs[0], blobs[0]], properties: ['size'] }, 'b'],
      ['Email/get', { accountId: A, ids: [emails[0], emails[0], 'nope', 'nope'], properties: ['subject'] }, 'e'],
    ])
    assert.deepEqual(blob?.[1].list, [{ id: blobs[0], size: 60_000 }])
    assert.equal(email?.[1].list.length, 1)
    assert.deepEqual(email?.[1].notFound, ['nope'])
  })

  it('refuses blob and body content over maxSizeRequest with requestTooLarge', async () => {
    const [blob, body] = await h.call([
      ['Blob/get', { accountId: A, ids: blobs, properties: ['data:asBase64'] }, 'b'],
      ['Email/get', { accountId: A, ids: emails, properties: ['bodyValues'], fetchAllBodyValues: true }, 'e'],
    ])
    assert.deepEqual([blob?.[0], blob?.[1].type], ['error', 'requestTooLarge'])
    assert.deepEqual([body?.[0], body?.[1].type], ['error', 'requestTooLarge'])
    const cut = only(
      await h.call([
        [
          'Email/get',
          { accountId: A, ids: emails, properties: ['bodyValues'], fetchAllBodyValues: true, maxBodyValueBytes: 100 },
          'e',
        ],
      ]),
    )
    for (const e of cut.list as Json[]) {
      const [value] = Object.values(e.bodyValues) as Json[]
      assert.equal(value.value.length, 100)
      assert.equal(value.isTruncated, true)
    }
  })
})
