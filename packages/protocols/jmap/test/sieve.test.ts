import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { ALICE, type Harness, harness, type Json, only, USING } from './support.ts'

const A = ALICE.accountId
const S = [...USING, 'urn:ietf:params:jmap:sieve']

/** JMAP Sieve (RFC 9661) mounted from @haraka/sieve, over HTTP with real uploads and downloads. */
describe('JMAP Sieve scripts', () => {
  let h: Harness
  before(async () => {
    h = await harness()
  })
  after(() => h.close())

  it('advertises the capability for the account', async () => {
    const s = (await (await h.fetch('/jmap/session')).json()) as Json
    assert.ok(s.capabilities['urn:ietf:params:jmap:sieve'])
    const acc = s.accounts[A].accountCapabilities['urn:ietf:params:jmap:sieve']
    assert.ok(acc.sieveExtensions.includes('fileinto'))
    assert.equal(s.primaryAccounts['urn:ietf:params:jmap:sieve'], A)
  })

  it('uploads, validates, creates, activates and downloads a script', async () => {
    const text = 'require "fileinto";\r\nif header :contains "subject" "lists" { fileinto "Lists"; }\r\n'
    const up = (await (
      await h.fetch(`/jmap/upload/${A}/`, {
        method: 'POST',
        body: text,
        headers: { 'content-type': 'application/sieve' },
      })
    ).json()) as Json
    const [v, set, get] = await h.call(
      [
        ['SieveScript/validate', { accountId: A, blobId: up.blobId }, 'v'],
        [
          'SieveScript/set',
          { accountId: A, create: { f: { name: 'filters', blobId: up.blobId } }, onSuccessActivateScript: '#f' },
          's',
        ],
        ['SieveScript/get', { accountId: A, ids: null }, 'g'],
      ],
      { using: S },
    )
    assert.equal(v[0], 'SieveScript/validate')
    assert.equal(v[1].error, null)
    assert.equal(set[1].created.f.isActive, true)
    const script = get[1].list[0]
    assert.equal(script.name, 'filters')
    const res = await h.fetch(`/jmap/download/${A}/${script.blobId}/filters.sieve?accept=application/sieve`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), text)
    const bad = only(
      await h.call([['SieveScript/set', { accountId: A, create: { b: { name: 'broken', blobId: 'nope' } } }, 's']], {
        using: S,
      }),
    )
    assert.ok(bad.notCreated.b)
  })
})
