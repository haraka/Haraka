import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { decodeEncodedWords, mimeTree, parse } from '../mail-builder/support.ts'
import { ALICE, type Harness, harness, type Json, message, only, USING } from './support.ts'

const A = ALICE.accountId
const M = [...USING, 'urn:ietf:params:jmap:mdn']
const DISPLAYED = { actionMode: 'manual-action', sendingMode: 'mdn-sent-manually', type: 'displayed' }
const FRENCH = 'Réunion de planification de l’équipe : revue des échéanciers du premier trimestre'
const encoded = (text: string) => `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`

describe('MDN text and language', () => {
  let h: Harness
  let identity: string
  const ids: string[] = []
  const call = (calls: unknown[][]) => h.call(calls, { using: M })
  before(async () => {
    h = await harness()
    for (const n of [1, 2]) {
      await h.deliver(
        message({ subject: encoded(FRENCH), id: `fr${n}@example.org` }).replace(
          'MIME-Version: 1.0',
          'Disposition-Notification-To: Carol <carol@example.org>\nMIME-Version: 1.0',
        ),
      )
    }
    const q = only(
      await call([['Email/query', { accountId: A, sort: [{ property: 'receivedAt', isAscending: true }] }, 'q']]),
    )
    ids.push(...q.ids)
    identity = only(await call([['Identity/get', { accountId: A }, 'i']])).list[0].id
  })
  after(() => h.close())

  const send = async (emailId: string, mdn: Json = {}) => {
    const res = await call([
      [
        'MDN/send',
        {
          accountId: A,
          identityId: identity,
          send: { k: { forEmailId: emailId, disposition: DISPLAYED, ...mdn } },
          onSuccessUpdateEmail: { '#k': { 'keywords/$mdnsent': true } },
        },
        's',
      ],
    ])
    assert.equal(only(res, 'MDN/send').notSent, null)
    return Buffer.from(h.queue.items.at(-1)?.body as Uint8Array)
  }

  it('writes the default text in English, tagged as English, whatever language the original is in', async () => {
    const raw = await send(ids[0] as string)
    const head = parse(raw)
    assert.equal(decodeEncodedWords(head.header('Subject') as string), `Read: ${FRENCH}`)
    for (const line of head.lines) assert.ok(line.length <= 78, line)
    assert.ok(raw.subarray(0, raw.indexOf('\r\n\r\n')).every((b) => b < 0x80))
    const tree = await mimeTree(raw)
    const [text] = tree.root.children
    assert.deepEqual(text?.language, ['en'])
    assert.equal(
      (await tree.decoded(text as never)).toString(),
      `This is a receipt for the mail you sent to alice@example.com with subject "${FRENCH}".\r\nIt shows only that the message was displayed on the recipient's computer.`,
    )
  })

  it('keeps the text a client sent, in its own transfer encoding and without a language tag', async () => {
    const text = 'Votre message a été lu à 14 h 30.'
    const raw = await send(ids[1] as string, { subject: 'Accusé de lecture', textBody: text })
    const tree = await mimeTree(raw)
    const [part] = tree.root.children
    assert.equal(part?.language, null)
    assert.equal(part?.transferEncoding, 'quoted-printable')
    assert.equal((await tree.decoded(part as never)).toString(), text)
    assert.equal(decodeEncodedWords(parse(raw).header('Subject') as string), 'Accusé de lecture')
  })
})
