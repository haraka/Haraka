import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { decodeWords } from '@haraka/message-index'
import { type NotifyAction, notifyMessage, vacationReply, type VacationAction } from '../src/index.ts'
import { ACME, ENVELOPE, message } from './support.ts'

const opts = {
  owner: 'roadrunner@acme.example.com',
  own: ['roadrunner@acme.example.com'],
  me: 'mx.acme.test',
  now: 1_766_590_205_000,
}
const NONE = message('From: a@b.test', '', 'x')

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

const field = (m: { bytes: Uint8Array }, name: string) => {
  const head = Buffer.from(m.bytes).toString('latin1').split('\r\n\r\n')[0] as string
  const value = new RegExp(`^${name}: (.*(?:\\r\\n .*)*)$`, 'm').exec(head)?.[1] as string
  return decodeWords(value.replaceAll('\r\n ', ''))
}

describe('the default texts the caller passes', () => {
  it('replaces the Subject of a response to a message without one', () => {
    const french = { ...opts, automatedReply: 'Réponse automatique' }
    assert.equal(field(vacationReply(vacation(), NONE, ENVELOPE, french), 'Subject'), 'Réponse automatique')
    assert.equal(field(vacationReply(vacation(), NONE, ENVELOPE, opts), 'Subject'), 'Automated reply')
  })

  it('keeps the RFC 5230 prefix, and a Subject the script wrote', () => {
    const french = { ...opts, automatedReply: 'Réponse automatique' }
    assert.equal(field(vacationReply(vacation(), ACME, ENVELOPE, french), 'Subject'), 'Auto: I have a present for you')
    assert.equal(field(vacationReply(vacation({ subject: 'Absent' }), NONE, ENVELOPE, french), 'Subject'), 'Absent')
  })

  it('replaces the Subject and the body of a notification the script and the message give none', () => {
    const french = { ...opts, newMail: 'Nouveau message' }
    const out = notifyMessage(notify(), NONE, ENVELOPE, french)
    assert.equal(field(out, 'Subject'), 'Nouveau message')
    assert.ok(Buffer.from(out.bytes).toString('latin1').endsWith('\r\n\r\nNouveau message'))
    assert.equal(field(notifyMessage(notify(), NONE, ENVELOPE, opts), 'Subject'), 'New mail')
  })

  it('prefers the script’s and the message’s own Subject to the default', () => {
    const french = { ...opts, newMail: 'Nouveau message' }
    assert.equal(field(notifyMessage(notify({ message: 'Alerte' }), NONE, ENVELOPE, french), 'Subject'), 'Alerte')
    assert.equal(field(notifyMessage(notify(), ACME, ENVELOPE, french), 'Subject'), 'I have a present for you')
  })

  it('writes an accented default as 7-bit encoded words', () => {
    const out = vacationReply(vacation(), NONE, ENVELOPE, { ...opts, automatedReply: 'Réponse automatique' })
    assert.ok(out.bytes.every((b) => b < 0x7f))
    assert.match(Buffer.from(out.bytes).toString(), /\r\nSubject: =\?UTF-8\?/)
  })
})
