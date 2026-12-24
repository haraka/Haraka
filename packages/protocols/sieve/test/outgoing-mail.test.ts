import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeWords, parseAddresses } from '@haraka/message-index'
import { encodeAddressValue } from '../src/mime-encode.ts'
import { notifyMessage, type NotifyAction, vacationReply, type VacationAction } from '../src/index.ts'
import { ACME, ENVELOPE, message } from './support.ts'

const opts = {
  owner: 'roadrunner@acme.example.com',
  own: ['roadrunner@acme.example.com'],
  me: 'mx.acme.test',
  now: 1_766_590_205_000,
}
const text = (m: { bytes: Uint8Array }) =>
  Buffer.from(m.bytes)
    .toString()
    .replace(/(Message-ID: <)[0-9a-f]{24}@/, '$1RANDOM@')

const sevenBit = (bytes: Uint8Array) =>
  bytes.every((b) => b < 0x7f && (b >= 0x20 || b === 0x09 || b === 0x0a || b === 0x0d))

const vacation = (o: Partial<VacationAction> = {}): VacationAction => ({
  action: 'vacation',
  reason: 'I am away.',
  seconds: null,
  subject: null,
  from: null,
  addresses: [],
  mime: false,
  handle: 'h',
  ...o,
})
const notify = (o: Partial<NotifyAction> = {}): NotifyAction => ({
  action: 'notify',
  method: 'mailto:phone@example.com',
  from: null,
  importance: '2',
  options: [],
  message: null,
  ...o,
})

describe('the English mail Sieve writes', () => {
  it('vacation reply with the default Subject', () => {
    assert.equal(
      text(vacationReply(vacation(), ACME, ENVELOPE, opts)),
      [
        'From: roadrunner@acme.example.com',
        'To: <coyote@desert.example.org>',
        'Subject: Auto: I have a present for you',
        'Date: Wed, 24 Dec 2025 15:30:05 +0000',
        'Message-ID: <RANDOM@mx.acme.test>',
        'In-Reply-To: <present@desert.example.org>',
        'References: <present@desert.example.org>',
        'Auto-Submitted: auto-replied (vacation)',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 7bit',
        '',
        'I am away.',
      ].join('\r\n'),
    )
  })

  it('vacation reply to a message without a Subject, and a notification', () => {
    assert.match(
      text(vacationReply(vacation(), message('From: a@b.test', '', 'x'), ENVELOPE, opts)),
      /\r\nSubject: Automated reply\r\n/,
    )
    assert.equal(
      text(notifyMessage(notify(), ACME, ENVELOPE, opts)),
      [
        'From: roadrunner@acme.example.com',
        'To: phone@example.com',
        'Subject: I have a present for you',
        'Date: Wed, 24 Dec 2025 15:30:05 +0000',
        'Message-ID: <RANDOM@mx.acme.test>',
        'References: <present@desert.example.org>',
        'Auto-Submitted: auto-notified',
        'MIME-Version: 1.0',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: 7bit',
        '',
        'I have a present for you',
      ].join('\r\n'),
    )
    assert.match(
      text(notifyMessage(notify(), message('From: a@b.test', '', 'x'), ENVELOPE, opts)),
      /\r\nSubject: New mail\r\n/,
    )
  })
})

describe('French text in the mail Sieve writes', () => {
  const FRENCH = 'Je suis absent jusqu’au 5 janvier : votre message sera lu à mon retour, merci de votre patience'
  const head = (m: { bytes: Uint8Array }) => Buffer.from(m.bytes).toString('latin1').split('\r\n\r\n')[0] as string
  const unfolded = (s: string) => s.replaceAll('\r\n ', '')

  it('writes a long Subject as folded encoded words that decode back', () => {
    for (const out of [
      vacationReply(vacation({ subject: FRENCH }), ACME, ENVELOPE, opts),
      notifyMessage(notify({ message: FRENCH }), ACME, ENVELOPE, opts),
    ]) {
      const h = head(out)
      assert.ok(sevenBit(Buffer.from(h, 'latin1')), 'headers are 7-bit')
      for (const word of h.match(/=\?[^?]+\?[BQ]\?[^?]*\?=/g) ?? []) assert.ok(word.length <= 75, word)
      const subject = /^Subject: (.*(?:\r\n .*)*)$/m.exec(h)?.[1] as string
      assert.equal(decodeWords(unfolded(subject)), FRENCH)
    }
  })

  it('keeps the address of a From with an accented name outside the encoded word', () => {
    const own = { ...opts, own: ['roadrunner@acme.example.com'] }
    for (const out of [
      vacationReply(vacation({ from: 'Élodie <roadrunner@acme.example.com>' }), ACME, ENVELOPE, own),
      notifyMessage(notify({ from: 'Élodie <roadrunner@acme.example.com>' }), ACME, ENVELOPE, own),
    ]) {
      const from = unfolded(/^From: (.*(?:\r\n .*)*)$/m.exec(head(out))?.[1] as string)
      const [a] = parseAddresses(from)
      assert.equal(`${a?.mailbox}@${a?.host}`, 'roadrunner@acme.example.com')
      assert.equal(decodeWords(a?.name ?? ''), 'Élodie')
    }
  })

  it('writes an accented body as 7-bit quoted-printable and a language when asked', () => {
    const out = vacationReply(vacation({ reason: `${FRENCH}\n${'x'.repeat(1200)}` }), ACME, ENVELOPE, {
      ...opts,
      language: 'fr-CA',
    })
    const text = Buffer.from(out.bytes).toString('latin1')
    assert.ok(sevenBit(out.bytes), 'the whole message is 7-bit')
    assert.match(text, /\r\nContent-Language: fr-CA\r\n/)
    assert.match(text, /\r\nContent-Transfer-Encoding: quoted-printable\r\n/)
    assert.doesNotMatch(vacationReply(vacation(), ACME, ENVELOPE, opts).bytes.toString(), /Content-Language/)
    const note = Buffer.from(
      notifyMessage(notify({ message: FRENCH }), ACME, ENVELOPE, { ...opts, language: 'fr-CA' }).bytes,
    ).toString()
    assert.match(note, /\r\nContent-Language: fr-CA\r\n/)
  })

  it('keeps a line break in a Subject inside the Subject', () => {
    const out = vacationReply(vacation({ subject: 'a\r\nBcc: evil@example.test' }), ACME, ENVELOPE, opts)
    assert.doesNotMatch(head(out), /^Bcc:/m)
  })

  it('refuses a language that is not a tag', () => {
    assert.throws(
      () => vacationReply(vacation(), ACME, ENVELOPE, { ...opts, language: 'fr\r\nBcc: evil@example.test' }),
      RangeError,
    )
  })

  it('encodes an address header with accented names, and a value that is no mailbox list whole', () => {
    assert.equal(encodeAddressValue('Plain <a@example.test>'), 'Plain <a@example.test>')
    const mixed = encodeAddressValue('"Doe, J." <a@example.test>, Élodie <b@example.test>')
    assert.match(mixed, /^"Doe, J\." <a@example\.test>, =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <b@example\.test>$/)
    assert.equal(encodeAddressValue('é: ;'), '=?UTF-8?B?w6k6IDs=?=')
    assert.ok(sevenBit(Buffer.from(encodeAddressValue('"é\r\nBcc: x"@example.test'))))
  })
})
