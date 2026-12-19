import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, describe, it } from 'node:test'
import { type DirectoryBackend, directoryServiceRef } from 'haraka-suite/auth'
import type { AccountId, PrincipalId } from '#core'
import { memoryDirectory } from '../../suite/test/deliver/support/directory.ts'
import { selfSignedCertificate } from '../../suite/src/onboard/acme/x509.ts'
import { localDomainOf, ownHosts } from '../src/own-hosts.ts'
import { type Started, start } from './support.ts'

const memory = memoryDirectory({
  principals: [{ name: 'alice', emails: ['alice@local.test'], account: 'acct-alice' as AccountId }],
  domains: [{ name: 'tenant.test' }, { name: 'relay.test', kind: 'relay' }],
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
        services: ['store', 'jmap'],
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

  it('follows the request on config/me, a static site host, a certificate’s name and a local mail domain', async () => {
    assert.equal(await apiUrl('mx.test'), 'http://mx.test/jmap/api')
    assert.equal(await apiUrl('MX.test:8080'), 'http://mx.test:8080/jmap/api')
    assert.equal(await apiUrl('site.test'), 'http://site.test/jmap/api')
    assert.equal(await apiUrl('mail.cert.test'), 'http://mail.cert.test/jmap/api')
    assert.equal(await apiUrl('webmail.wild.test'), 'http://webmail.wild.test/jmap/api')
    assert.equal(await apiUrl('tenant.test'), 'http://tenant.test/jmap/api')
  })

  it('gives public_url to a Host the server does not serve (no host-header poisoning)', async () => {
    assert.equal(await apiUrl('evil.test'), `${PUBLIC}/jmap/api`)
    assert.equal(await apiUrl('a.b.wild.test'), `${PUBLIC}/jmap/api`)
    assert.equal(await apiUrl('127.0.0.1'), `${PUBLIC}/jmap/api`)
    assert.equal(await apiUrl('sub.tenant.test'), `${PUBLIC}/jmap/api`)
    assert.equal(await apiUrl('relay.test'), `${PUBLIC}/jmap/api`)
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

  it('asks the domain table for a host nothing else names, once per host for a while; a failing lookup is not own', async () => {
    let now = 1_000_000
    const asked: string[] = []
    const local = ownHosts({
      me: 'mx.test',
      mountHosts: () => [],
      certStore: { lookup: async () => null },
      localDomain: async (host) => {
        asked.push(host)
        if (host === 'down.test') throw new Error('directory unavailable')
        return host === 'tenant.test'
      },
      now: () => now,
    })
    assert.equal(await local('tenant.test'), true)
    assert.equal(await local('tenant.test'), true)
    assert.equal(await local('mx.test'), true)
    assert.deepEqual(asked, ['tenant.test'])
    assert.equal(await local('sub.tenant.test'), false)
    assert.equal(await local('down.test'), false)
    assert.deepEqual(asked, ['tenant.test', 'sub.tenant.test', 'down.test'])
    now += 60_000
    assert.equal(await local('tenant.test'), true)
    assert.deepEqual(asked, ['tenant.test', 'sub.tenant.test', 'down.test', 'tenant.test'])
    // the remembered answers are capped: 10,000 other hosts push the earlier ones out
    for (let i = 0; i < 10_000; i++) await local(`host${i}.test`)
    const before = asked.length
    assert.equal(await local('tenant.test'), true)
    assert.equal(asked.length, before + 1)
  })
})

describe('localDomainOf', () => {
  it('names the host itself or its longest local parent, once per name for a while; no local parent is null', async () => {
    let now = 1_000_000
    const asked: string[] = []
    const local = new Set(['sergeant.test', 'eu.sergeant.test', 'down.test'])
    const of = localDomainOf(
      async (name) => {
        asked.push(name)
        if (name === 'down.test') throw new Error('directory unavailable')
        return local.has(name)
      },
      () => now,
    )
    assert.equal(await of('sergeant.test'), 'sergeant.test')
    assert.equal(await of('mx.sergeant.test'), 'sergeant.test')
    assert.equal(await of('a.b.eu.sergeant.test'), 'eu.sergeant.test')
    assert.equal(await of('MX.Sergeant.Test.'), 'sergeant.test')
    assert.equal(await of('notsergeant.test'), null)
    assert.equal(await of('sergeant.test.evil.example'), null)
    assert.equal(await of('127.0.0.1'), null)
    assert.equal(await of('x.down.test'), null)
    assert.equal(asked.filter((n) => n === 'sergeant.test').length, 1)
    now += 60_000
    assert.equal(await of('sergeant.test'), 'sergeant.test')
    assert.equal(asked.filter((n) => n === 'sergeant.test').length, 2)
  })
})
