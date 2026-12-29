import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { AccountId } from 'haraka/core'
import { accountLanguages } from '../../src/jmap/language.ts'
import { WEBMAIL_CAPABILITY } from '../../src/jmap/webmail.ts'
import { waitFor } from '@haraka/testing'
import { ALICE, BOB, type Harness, harness, only, USING } from './support.ts'

describe('the language of an account, read and written as its owner', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  const owners = [ALICE, BOB]
  const languages = () =>
    accountLanguages(h.jmap, async (account) => owners.find((o) => o.accountId === account) ?? null)
  const using = [...USING, WEBMAIL_CAPABILITY]

  it('reads automatic until a language is saved, and the webmail sees what is saved', async () => {
    const a = languages()
    assert.equal(await a.read(ALICE.accountId), '')
    await a.write(ALICE.accountId, 'fr-CA')
    assert.equal(await a.read(ALICE.accountId), 'fr-CA')
    const got = only(
      await h.call([['WebmailSettings/get', { accountId: ALICE.accountId, properties: ['language'] }, 'g']], { using }),
    )
    assert.equal(got.list[0].language, 'fr-CA')
    assert.equal(await a.read(BOB.accountId), '', 'another account is not touched')
    await a.write(ALICE.accountId, '')
    assert.equal(await a.read(ALICE.accountId), '')
  })

  it('changes the state of WebmailSettings, which is what moves every open device', async () => {
    const before = only(await h.call([['WebmailSettings/get', { accountId: ALICE.accountId }, 'g']], { using })).state
    await languages().write(ALICE.accountId, 'en')
    const after = only(await h.call([['WebmailSettings/get', { accountId: ALICE.accountId }, 'g']], { using })).state
    assert.notEqual(after, before)
    await languages().write(ALICE.accountId, '')
  })

  it('refuses a language the server has no catalog for, and an account nobody owns', async () => {
    await assert.rejects(languages().write(ALICE.accountId, 'de' as never), /language/)
    await assert.rejects(languages().write('acc-nobody' as AccountId, 'en'), /no account/)
    assert.equal(await languages().read('acc-nobody' as AccountId), '')
  })
})

describe('the language of an account while its owner has every request slot in use', () => {
  let h: Harness
  before(async () => {
    h = await harness({ server: { limits: { maxConcurrentRequests: 1 } } })
  })
  after(() => h.close())

  it('is read and written outside the limit: the server asks for itself', async () => {
    const body = JSON.stringify({ using: USING, methodCalls: [['Core/echo', {}, 'c']] })
    const post = (init: Partial<RequestInit>) =>
      h.fetch('/jmap/api', { method: 'POST', headers: { 'content-type': 'application/json' }, ...init })
    let release = () => {}
    const slow = post({
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(body))
          release = () => c.close()
        },
      }),
      duplex: 'half',
    } as RequestInit)
    await waitFor(async () => {
      const res = await post({ body })
      await res.body?.cancel()
      return res.status === 400
    }, 'the slow request to hold the only slot')
    const a = accountLanguages(h.jmap, async () => ALICE)
    await a.write(ALICE.accountId, 'fr-CA')
    assert.equal(await a.read(ALICE.accountId), 'fr-CA')
    release()
    assert.equal((await slow).status, 200)
  })
})
