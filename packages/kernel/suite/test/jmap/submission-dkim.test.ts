import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import { dkimKey, memoryKeyStore } from 'haraka/outbound'
import { ALICE, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const key = dkimKey('example.com', 'k1', rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string)
const TXT = `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`
const resolver = async (name: string, type: string) => {
  if (type !== 'TXT' || name !== 'k1._domainkey.example.com')
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return [[TXT]]
}
const verified = async (raw: Uint8Array) =>
  (await dkimVerify(Buffer.from(raw), { resolver })).results.map((r) => `${r.signingDomain}:${r.status.result}`)

/** Mail a user writes in the webmail or an MCP client leaves signed for its From domain, as an SMTP submission does. */
describe('DKIM on JMAP submissions and MDNs', () => {
  let h: Harness
  let drafts: string
  let identity: string
  before(async () => {
    h = await harness({ server: { dkimKeys: () => memoryKeyStore([key]) } })
    const boxes = only(await h.call([['Mailbox/get', { accountId: A }, 'm']])).list as Json[]
    drafts = boxes.find((b) => b.role === 'drafts').id
    identity = only(await h.call([['Identity/get', { accountId: A }, 'i']])).list[0].id
  })
  after(() => h.close())

  async function submit(from: string, envelope?: Json): Promise<Uint8Array> {
    const before = h.queue.items.length
    const [, sub] = await h.call([
      [
        'Email/set',
        {
          accountId: A,
          create: {
            d: {
              mailboxIds: { [drafts]: true },
              from: [{ email: from }],
              to: [{ email: 'dave@remote.example' }],
              subject: 'signed',
              textBody: [{ partId: 't' }],
              bodyValues: { t: { value: 'hello' } },
            },
          },
        },
        'e',
      ],
      ['EmailSubmission/set', { accountId: A, create: { s: { identityId: identity, emailId: '#d', envelope } } }, 's'],
    ])
    assert.ok(sub[1].created?.s, JSON.stringify(sub))
    assert.equal(h.queue.items.length, before + 1)
    return h.queue.items.at(-1)?.body as Uint8Array
  }

  it('signs a submission for its From domain, on top of our Authentication-Results, and it verifies', async () => {
    const raw = await submit('alice@example.com')
    assert.deepEqual(await verified(raw), ['example.com:pass'])
    assert.match(Buffer.from(raw).toString(), /^DKIM-Signature: [^\r]*\r\n(?:[ \t][^\r]*\r\n)*Authentication-Results: /)
  })

  it('leaves a From domain without a key unsigned, and says so at debug', async () => {
    const raw = await submit('me@alias.example.com')
    assert.doesNotMatch(Buffer.from(raw).toString(), /^DKIM-Signature:/im)
    assert.ok(h.logs.some((l) => l.includes('no DKIM signature added for alias.example.com: no key')))
  })

  it('signs a delayed send (Undo Send) when it is queued', async () => {
    const raw = await submit('alice@example.com', {
      mailFrom: { email: 'alice@example.com', parameters: { HOLDFOR: '60' } },
      rcptTo: [{ email: 'dave@remote.example', parameters: null }],
    })
    assert.equal(h.queue.items.at(-1)?.req.holdUntil !== undefined, true)
    assert.deepEqual(await verified(raw), ['example.com:pass'])
  })

  it('signs an MDN for the identity it is sent from', async () => {
    await h.deliver(
      'From: Carol <carol@example.org>\r\nTo: alice@example.com\r\nSubject: read me\r\nMessage-ID: <rm@example.org>\r\nDisposition-Notification-To: carol@example.org\r\n\r\nhi\r\n',
    )
    const q = only(await h.call([['Email/query', { accountId: A, filter: { subject: 'read me' } }, 'q']]))
    const [res] = await h.call(
      [
        [
          'MDN/send',
          {
            accountId: A,
            identityId: identity,
            send: {
              k: {
                forEmailId: q.ids[0],
                disposition: { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: 'displayed' },
              },
            },
            onSuccessUpdateEmail: { '#k': { 'keywords/$mdnsent': true } },
          },
          'm',
        ],
      ],
      { using: [...USING, 'urn:ietf:params:jmap:mdn'] },
    )
    assert.ok(res[1].sent?.k, JSON.stringify(res))
    assert.equal(h.queue.items.at(-1)?.req.mailFrom.address, '')
    assert.deepEqual(await verified(h.queue.items.at(-1)?.body as Uint8Array), ['example.com:pass'])
  })
})
