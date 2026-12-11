import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { publicBase } from '../../src/core/public-url.ts'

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
