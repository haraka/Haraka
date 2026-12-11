import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sha256Hex, signV4, uriEncode } from '../../src/blob-s3/sigv4.ts'

interface Suite {
  accessKeyId: string
  secretAccessKey: string
  region: string
  service: string
  date: string
}
const vectors = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'sigv4-vectors.json'), 'utf8'))
const credentials = (s: Suite) => ({ ...s, sessionToken: undefined })

/** parses the test suite's .req files: request line, `Name:value` headers, blank line, body */
function parseReq(text: string) {
  const [head = '', body = ''] = text.split('\n\n')
  const [requestLine = '', ...lines] = head.split('\n')
  const [method = '', target = ''] = requestLine.split(' ')
  const headers: Record<string, string> = {}
  let host = ''
  for (const line of lines) {
    const colon = line.indexOf(':')
    const name = line.slice(0, colon)
    const value = line.slice(colon + 1)
    if (name.toLowerCase() === 'host') host = value
    else if (name.toLowerCase() !== 'x-amz-date') headers[name] = value
  }
  return { method, url: new URL(`https://${host}${target}`), headers, body }
}

describe('SigV4 against the AWS test suite', () => {
  const suite = vectors.generic
  for (const c of suite.cases) {
    it(c.name, () => {
      const req = parseReq(c.req)
      const result = signV4(
        {
          method: req.method,
          url: req.url,
          headers: req.headers,
          payloadHash: sha256Hex(req.body),
          date: new Date(suite.date),
        },
        credentials(suite),
      )
      assert.equal(result.canonicalRequest, c.creq)
      assert.equal(result.stringToSign, c.sts)
      assert.equal(result.headers.authorization, c.authz)
    })
  }
})

describe('SigV4 against the Amazon S3 documentation examples', () => {
  const suite = vectors.s3
  for (const c of suite.cases) {
    it(c.name, () => {
      if (c.body) assert.equal(sha256Hex(c.body), c.payloadHash)
      const result = signV4(
        {
          method: c.method,
          url: new URL(c.url),
          headers: c.headers,
          payloadHash: c.payloadHash,
          date: new Date(suite.date),
        },
        credentials(suite),
      )
      if (c.creq) assert.equal(result.canonicalRequest, c.creq)
      assert.equal(result.signature, c.signature)
    })
  }
})

describe('SigV4 details', () => {
  it('signs a session token and sorts repeated query keys by value', () => {
    const result = signV4(
      {
        method: 'GET',
        url: new URL('https://h.example/a%20b/?b=2&a=2&a=1'),
        payloadHash: 'UNSIGNED-PAYLOAD',
        date: new Date(0),
      },
      { accessKeyId: 'AK', secretAccessKey: 'SK', sessionToken: 'tok', region: 'r', service: 's3' },
    )
    assert.equal(result.headers['x-amz-security-token'], 'tok')
    assert.match(result.canonicalRequest, /^GET\n\/a%20b\/\na=1&a=2&b=2\n/)
    assert.match(result.headers.authorization as string, /SignedHeaders=host;x-amz-date;x-amz-security-token,/)
  })

  it('encodes everything but the RFC 3986 unreserved set', () => {
    assert.equal(uriEncode("a-_.~Z9 !'()*/ä"), 'a-_.~Z9%20%21%27%28%29%2A%2F%C3%A4')
  })
})
