import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, describe, it } from 'node:test'
import { type DirectoryBackend, directoryServiceRef } from '@haraka/auth'
import type { AccountId, PrincipalId } from '@haraka/core'
import { memoryDirectory } from '../../../services/deliver/test/support/directory.ts'
import { selfSignedCertificate } from '../../../services/onboard/src/acme/x509.ts'
import { ownHosts } from '../src/own-hosts.ts'
import { type Started, start } from './support.ts'

const memory = memoryDirectory({
  principals: [{ name: 'alice', emails: ['alice@local.test'], account: 'acct-alice' as AccountId }],
})
const directory: DirectoryBackend = {
  ...memory,
  principalByAccount: async (account) => (account === 'acct-alice' ? memory.principal('alice' as PrincipalId) : null),
  verifyPassword: async (_id, password) =>
    ({ ok: password === 'secret' }) as Awaited<ReturnType<DirectoryBackend['verifyPassword']>>,
}
const AUTH = `Basic ${Buffer.from('alice@local.test:secret').toString('base64')}`
const PUBLIC = 'https://mail.public.test'

describe('JMAP session URLs on each of the server’s own host names', () => {
  let s: Started
  before(async () => {
    const tls = selfSignedCertificate(['mx.test', 'mail.cert.test', '*.wild.test'])
    s = await start(
      {
        services: ['store', '@haraka/jmap'],
        store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
        jmap: { main: { allow_insecure: true, public_url: PUBLIC } },
        tls: { main: { key: tls.key, cert: tls.cert } },
        http: { main: { port: 0 }, static: { root: '.', hosts: 'site.test' } },
      },
      { services: [{ ref: directoryServiceRef, impl: directory }] },
    )
  })
  after(() => s?.stop())

  const apiUrl = (host: string) =>
    new Promise<string>((resolve, reject) => {
      http
        .get(
          {
            host: '127.0.0.1',
            port: s.http,
            path: '/jmap/session',
            headers: { host, authorization: AUTH },
            agent: false,
          },
          (res) => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', (d: string) => {
              body += d
            })
            res.on('end', () => {
              if (res.statusCode !== 200) reject(new Error(`${res.statusCode} ${body}`))
              else resolve((JSON.parse(body) as { apiUrl: string }).apiUrl)
            })
          },
        )
        .on('error', reject)
    })

  it('follows the request on config/me, a static site host and the certificate’s names', async () => {
    assert.equal(await apiUrl('mx.test'), 'http://mx.test/jmap/api')
    assert.equal(await apiUrl('MX.test:8080'), 'http://mx.test:8080/jmap/api')
    assert.equal(await apiUrl('site.test'), 'http://site.test/jmap/api')
    assert.equal(await apiUrl('mail.cert.test'), 'http://mail.cert.test/jmap/api')
    assert.equal(await apiUrl('webmail.wild.test'), 'http://webmail.wild.test/jmap/api')
  })

  it('gives public_url to a Host the server does not serve (no host-header poisoning)', async () => {
    assert.equal(await apiUrl('evil.test'), `${PUBLIC}/jmap/api`)
    assert.equal(await apiUrl('a.b.wild.test'), `${PUBLIC}/jmap/api`)
    assert.equal(await apiUrl('127.0.0.1'), `${PUBLIC}/jmap/api`)
  })
})

describe('ownHosts', () => {
  const creds = (cert: string) => ({ key: '', cert, names: [], notAfter: 0 })
  it('needs a certificate that names the host; an unparseable one names none', async () => {
    const none = ownHosts({ me: 'MX.test', mountHosts: () => [], certStore: { lookup: async () => null } })
    assert.equal(await none('mx.test'), true)
    assert.equal(await none('other.test'), false)
    const broken = creds('not a certificate')
    const bad = ownHosts({ me: 'mx.test', mountHosts: () => [], certStore: { lookup: async () => broken } })
    assert.equal(await bad('other.test'), false)
    assert.equal(await bad('other.test'), false)
  })
})
