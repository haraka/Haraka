import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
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
