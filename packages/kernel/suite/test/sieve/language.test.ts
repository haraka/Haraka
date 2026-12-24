import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import type { Locale } from 'haraka/i18n'
import { type SieveInput, toAddress } from '#deliver'
import { decodeWords, messageIndexer } from '@haraka/message-index'
import { createSieveRunner, metadataScriptStore } from '#sieve'
import type { OutgoingMessage } from '@haraka/sieve'
import { logger, memoryStore } from '../deliver/support/harness.ts'

const ALICE = 'alice' as AccountId
const { log: LOG } = logger()
const NOSUBJECT = 'From: sender@remote.example\r\nTo: alice@example.com\r\n\r\nbody\r\n'
const SUBJECT = 'From: sender@remote.example\r\nTo: alice@example.com\r\nSubject: hi\r\n\r\nbody\r\n'

function input(text: string): SieveInput {
  const bytes = new TextEncoder().encode(text)
  const b = messageIndexer.builder()
  b.push(bytes)
  return {
    account: ALICE,
    log: LOG,
    envelope: { from: toAddress('sender@remote.example'), to: toAddress('alice@example.com') },
    index: b.end({ blob: 'x' as never, internalDate: 0 }),
    body: () =>
      new ReadableStream({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      }),
    findings: {},
  }
}

function runner(language?: (account: AccountId) => Promise<Locale>) {
  const store = memoryStore()
  const sent: OutgoingMessage[] = []
  const r = createSieveRunner({
    scripts: metadataScriptStore(store),
    store,
    me: 'mx.example.com',
    send: async (m) => void sent.push(m),
    ...(language && { language }),
  })
  return { r, store, sent }
}

const text = (m: OutgoingMessage) => Buffer.from(m.bytes).toString('latin1')
const subjectOf = (m: OutgoingMessage) =>
  decodeWords(/^Subject: (.*(?:\r\n .*)*)\r\n/m.exec(text(m))?.[1]?.replaceAll('\r\n ', '') as string)

const SCRIPT = 'require ["vacation", "enotify"]; vacation "Je suis absent."; notify "mailto:phone@example.com";'

describe('the defaults Sieve writes in the owner’s language', () => {
  it('uses the owner’s language for the vacation and notify Subjects, and tags the text', async () => {
    const asked: AccountId[] = []
    const { r, sent } = runner(async (account) => {
      asked.push(account)
      return 'fr-CA'
    })
    await r.evaluate(SCRIPT, input(NOSUBJECT))
    assert.deepEqual(asked, [ALICE])
    assert.deepEqual(sent.map(subjectOf), ['Réponse automatique', 'Nouveau message'])
    for (const m of sent) assert.match(text(m), /\r\nContent-Language: fr-CA\r\n/)
    assert.ok(sent.every((m) => m.bytes.every((b) => b < 0x7f)))
  })

  it('keeps the RFC 5230 “Auto: ” prefix in French', async () => {
    const { r, sent } = runner(async () => 'fr-CA')
    await r.evaluate('require "vacation"; vacation "Je suis absent.";', input(SUBJECT))
    assert.deepEqual(sent.map(subjectOf), ['Auto: hi'])
  })

  it('writes English when the owner’s language is English or unknown', async () => {
    for (const language of [async () => 'en' as const, undefined]) {
      const { r, sent } = runner(language)
      await r.evaluate(SCRIPT, input(NOSUBJECT))
      assert.deepEqual(sent.map(subjectOf), ['Automated reply', 'New mail'])
    }
  })

  it('uses the language of the JMAP VacationResponse’s owner', async () => {
    const { r, sent, store } = runner(async () => 'fr-CA')
    await store.ensureAccount(ALICE)
    const s = await store.open(ALICE)
    await s.setMetadata(null, [
      {
        name: '/private/vendor/haraka/jmap/vacationresponse/singleton',
        value: new TextEncoder().encode(JSON.stringify({ isEnabled: true, textBody: 'Absent.' })),
      },
    ])
    await s.close()
    const script = await r.script(ALICE)
    assert.ok(script)
    await r.run(script, input(NOSUBJECT))
    assert.deepEqual(sent.map(subjectOf), ['Réponse automatique'])
  })

  it('asks for the language only when something is written', async () => {
    const { r, sent } = runner(async () => {
      throw new Error('no language needed')
    })
    await r.evaluate('keep;', input(NOSUBJECT))
    assert.deepEqual(sent, [])
  })
})
