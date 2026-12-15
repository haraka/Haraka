import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, only } from './support.ts'

const A = ALICE.accountId

/** RFC 8621 §1.3.1 maxSizeAttachmentsPerEmail (advertised as maxSizeUpload) and the same bound for ContactCard media. */
describe('attachment size limits', () => {
  let h: Harness
  let blobId: string
  let using: string[]
  before(async () => {
    h = await harness({ server: { limits: { maxSizeUpload: 1000 } } })
    using = [...h.jmap.capabilities]
    const res = await h.fetch(`/jmap/upload/${A}/`, {
      method: 'POST',
      body: new Uint8Array(600),
      headers: { 'content-type': 'image/png' },
    })
    blobId = ((await res.json()) as Json).blobId
  })
  after(() => h.close())

  it('refuses an Email whose attachments together are over maxSizeAttachmentsPerEmail', async () => {
    const session = (await (await h.fetch('/jmap/session')).json()) as Json
    assert.equal(session.accounts[A].accountCapabilities['urn:ietf:params:jmap:mail'].maxSizeAttachmentsPerEmail, 1000)
    const drafts = only(await h.call([['Mailbox/query', { accountId: A, filter: { role: 'drafts' } }, 'm']])).ids[0]
    const email = (n: number) => ({
      mailboxIds: { [drafts]: true },
      subject: 'with attachments',
      textBody: [{ partId: 't' }],
      bodyValues: { t: { value: 'see attached' } },
      attachments: Array.from({ length: n }, () => ({ blobId, type: 'application/octet-stream' })),
    })
    const r = only(await h.call([['Email/set', { accountId: A, create: { one: email(1), two: email(2) } }, 's']]))
    assert.ok(r.created.one.id)
    assert.equal(r.notCreated.two.type, 'tooLarge')
  })

  it('refuses a ContactCard whose media together are over the same limit', async () => {
    const books = only(await h.call([['AddressBook/get', { accountId: A }, 'b']], { using })).list as Json[]
    const book = books.find((b) => b.isDefault).id
    const card = (n: number) => ({
      addressBookIds: { [book]: true },
      media: Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, { kind: 'photo', blobId }])),
    })
    const r = only(
      await h.call([['ContactCard/set', { accountId: A, create: { one: card(1), two: card(2) } }, 's']], { using }),
    )
    assert.ok(r.created.one.id)
    assert.equal(r.notCreated.two.type, 'tooLarge')
  })
})
