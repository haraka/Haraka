import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hostTitle, publicBase } from '../../src/core/public-url.ts'

const own = async (host: string) => host === 'mail.b.test'
const request = (url: string) => new Request(url)

describe('publicBase', () => {
  it('follows the request on one of the own names, else public_url', async () => {
    assert.equal(
      await publicBase(request('https://mail.b.test:8443/x'), 'https://a.test/', own),
      'https://mail.b.test:8443',
    )
    assert.equal(await publicBase(request('https://evil.test/x'), 'https://a.test/', own), 'https://a.test')
    assert.equal(await publicBase(request('https://mail.b.test/x'), 'https://a.test'), 'https://a.test')
  })

  it('follows every request without a public_url', async () => {
    assert.equal(await publicBase(request('http://evil.test/x'), undefined, own), 'http://evil.test')
    assert.equal(await publicBase(request('http://evil.test/x'), ''), 'http://evil.test')
  })
})

describe('hostTitle', () => {
  it('names the page after an own host, with the kind asked for', async () => {
    assert.equal(await hostTitle(request('https://mail.b.test:8443/x'), own, 'Acme Mail'), 'mail.b.test mail')
    assert.equal(await hostTitle(request('https://MAIL.B.TEST/x'), own, 'Acme Admin', 'admin'), 'mail.b.test admin')
  })

  it('falls back to the configured title on any other Host, and without own names', async () => {
    assert.equal(await hostTitle(request('https://evil.test/x'), own, 'Acme Mail'), 'Acme Mail')
    assert.equal(await hostTitle(request('https://mail.b.test/x'), undefined, 'Acme Mail'), 'Acme Mail')
  })
})
