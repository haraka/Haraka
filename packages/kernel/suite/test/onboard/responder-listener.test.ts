import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { listenForChallenges } from '../../src/onboard/index.ts'

function get(port: number, p: string): Promise<{ status: number; location?: string; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p, headers: { host: 'mail.example.test' } }, (res) => {
        let body = ''
        res.on('data', (c) => {
          body += c
        })
        res.on('end', () =>
          resolve({
            status: res.statusCode as number,
            body,
            ...(res.headers.location ? { location: res.headers.location } : {}),
          }),
        )
      })
      .on('error', reject)
  })
}

test('the port-80 listener serves challenges, redirects the rest to HTTPS and contains handler failures', async () => {
  const listener = await listenForChallenges('127.0.0.1:0', {
    prefix: '/.well-known/acme-challenge',
    auth: 'none',
    handle: async (request) => {
      if (request.url.endsWith('/boom')) throw new Error('responder bug')
      return new Response('token.thumbprint', { headers: { 'content-type': 'text/plain' } })
    },
  })
  try {
    assert.deepEqual(await get(listener.port, '/.well-known/acme-challenge/abc'), {
      status: 200,
      body: 'token.thumbprint',
    })
    const other = await get(listener.port, '/webmail/?x=1')
    assert.equal(other.status, 301)
    assert.equal(other.location, 'https://mail.example.test/webmail/?x=1')
    const protoRel = await get(listener.port, '//evil.example/phish')
    assert.equal(protoRel.status, 301)
    assert.equal(protoRel.location, 'https://mail.example.test/evil.example/phish')
    assert.equal((await get(listener.port, 'http://evil.example/phish')).status, 400)
    assert.equal((await get(listener.port, '/.well-known/acme-challenge/boom')).status, 500)
  } finally {
    await listener.close()
  }
  await assert.rejects(
    listenForChallenges('nonsense', { prefix: '/x', auth: 'none', handle: async () => new Response() }),
    /expected host:port/,
  )
  const ipv6 = await listenForChallenges('[::1]:0', { prefix: '/x', auth: 'none', handle: async () => new Response() })
  await ipv6.close()
})
