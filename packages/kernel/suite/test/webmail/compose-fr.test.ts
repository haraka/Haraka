import assert from 'node:assert/strict'
import { afterEach, before, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { forwardDraft, replyDraft, replySubject, forwardSubject, draftFromEmail } from '../../src/webmail/compose.ts'
import { compose } from '../../src/webmail/compose.i18n.ts'
import type { Email, Identity } from '../../src/webmail/jmap/types.ts'

const NB = '\u00a0'
const me: Identity = {
  id: 'I1',
  name: 'Alice',
  email: 'alice@example.com',
  replyTo: null,
  bcc: null,
  textSignature: '',
  htmlSignature: '',
  mayDelete: false,
}
const email = (over: Partial<Email> = {}): Email => ({
  id: 'E1',
  blobId: 'B1',
  threadId: 'T1',
  mailboxIds: { M: true },
  keywords: {},
  size: 10,
  receivedAt: '2026-11-28T09:05:00Z',
  sentAt: '2026-11-28T09:05:00Z',
  messageId: ['m1@x'],
  inReplyTo: null,
  references: null,
  from: [{ name: 'Bob', email: 'bob@x.net' }],
  to: [{ name: 'Alice', email: 'alice@example.com' }],
  cc: [{ name: null, email: 'dave@x.net' }],
  replyTo: null,
  subject: 'Plans',
  hasAttachment: true,
  preview: '',
  textBody: [{ partId: '1', blobId: null, size: 0, name: null, type: 'text/plain' }],
  htmlBody: [],
  attachments: [{ partId: '4', blobId: 'A2', size: 6, name: null, type: 'image/png', disposition: 'attachment' }],
  bodyValues: { '1': { value: 'Line one\n' } },
  ...over,
})

const fr = { identities: [me], timeZone: 'UTC', locale: 'fr-CA' }
const en = { identities: [me], timeZone: 'UTC', locale: 'en-GB' }

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-compose']), [])
})
afterEach(() => setLocale('en'))

describe('the text the webmail writes into a reply or a forward', () => {
  test('a French reply names the date and the sender in one French sentence', () => {
    const d = replyDraft(email(), false, fr)
    assert.equal(d.body, `\n\nLe samedi 28 novembre 2026 à 9 h 05, Bob <bob@x.net> a écrit${NB}:\n> Line one`)
    assert.equal(d.subject, 'Re: Plans')
  })

  test('a reply without a sender says quelqu’un', () => {
    assert.match(replyDraft(email({ from: null }), false, fr).body, /^\n\nLe .*, quelqu’un a écrit/)
  })

  test('the forward banner is French and the header names stay English', () => {
    const d = forwardDraft(email(), fr)
    assert.equal(
      d.body,
      '\n\n---------- Message transféré ----------\nFrom: Bob <bob@x.net>\nDate: samedi 28 novembre 2026 à 9 h 05\n' +
        'Subject: Plans\nTo: Alice <alice@example.com>\nCc: dave@x.net\n\nLine one\n',
    )
    assert.equal(d.subject, 'Fwd: Plans')
  })

  test('an unnamed attachment takes the sender’s language', () => {
    assert.equal(forwardDraft(email(), fr).attachments[0]?.name, 'pièce jointe')
    assert.equal(forwardDraft(email(), en).attachments[0]?.name, 'attachment')
  })

  test('without a locale in the options the language on screen writes the text', () => {
    setLocale('fr-CA')
    assert.match(replyDraft(email(), false, { identities: [me], timeZone: 'UTC' }).body, /a écrit/)
    assert.match(forwardDraft(email(), { identities: [me] }).body, /Message transféré/)
    assert.equal(draftFromEmail(email()).attachments[0]?.name, 'pièce jointe')
  })

  test('the options win over the language on screen', () => {
    setLocale('fr-CA')
    assert.match(replyDraft(email(), false, en).body, /wrote:/)
  })

  test('the pseudo-locale of the screen reaches the draft, a plain English tag does not', () => {
    setLocale('en-XA')
    assert.doesNotMatch(replyDraft(email(), false, { identities: [me] }).body, /wrote:/)
    assert.match(replyDraft(email(), false, { identities: [me], locale: 'en-XA' }).body, /^\n\n\[/)
    assert.match(replyDraft(email(), false, en).body, /wrote:/)
  })

  test('the catalog has one reply sentence, so the date can move', () => {
    assert.equal(compose.in('fr-CA').t('reply.intro', { date: 'D', sender: 'S' }), `Le D, S a écrit${NB}:`)
  })
})

describe('reply and forward prefixes', () => {
  test('Re: and Fwd: stay ASCII whatever the language', () => {
    setLocale('fr-CA')
    assert.equal(replySubject('Plans'), 'Re: Plans')
    assert.equal(forwardSubject('Plans'), 'Fwd: Plans')
  })

  test('a subject that already has a reply prefix is kept, in French clients’ forms too', () => {
    for (const s of [
      'TR : Plans',
      `RE${NB}: Plans`,
      'Réf : Plans',
      'RÉF : Plans',
      'tr: Plans',
      'Re: Plans',
      'AW: Plans',
    ])
      assert.equal(replySubject(s), s)
    assert.equal(replySubject('Retour: Plans'), 'Re: Retour: Plans')
    assert.equal(replySubject('Trip: Plans'), 'Re: Trip: Plans')
    assert.equal(replySubject('Ref: Contract'), 'Re: Ref: Contract')
  })

  test('a subject that already has a forward prefix is kept', () => {
    for (const s of ['TR : Plans', `TR${NB}: Plans`, 'Fwd: Plans', 'FW: Plans', 'WG: Plans'])
      assert.equal(forwardSubject(s), s)
    assert.equal(forwardSubject('Trip: Plans'), 'Fwd: Trip: Plans')
  })
})
