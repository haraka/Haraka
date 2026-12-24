import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { after, before, test } from 'node:test'
import { dnsServiceRef } from 'haraka/core'
import { queueStoreRef } from 'haraka/queue'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { dnsblQueryName } from '../../src/onboard/index.ts'

// The blocklist API composed by the real server (library mode) behind s-auth, with the DNS through the resolver seam.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-dnsbl-'))
const dns = zoneResolver({})
let server: Server
let base: string

async function token(username: string, password: string): Promise<string> {
  const res = await fetch(`${base}/auth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200, await res.clone().text())
  return ((await res.json()) as { access_token: string }).access_token
}

function client(bearer: string) {
  const call = async (method: string, p: string, body?: unknown) => {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const t = await res.text()
    return { status: res.status, headers: res.headers, body: t ? JSON.parse(t) : null }
  }
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, body?: unknown) => call('POST', p, body),
    put: (p: string, body?: unknown) => call('PUT', p, body),
    del: (p: string) => call('DELETE', p),
  }
}

let op: ReturnType<typeof client>
let boss: ReturnType<typeof client>

before(async () => {
  server = await createServer({
    config: {
      services: ['auth', 'onboard'],
      me: 'mail.example.test',
      http: { main: { host: '127.0.0.1', port: 0 } },
      queue: { main: { dir: path.join(tmp, 'queue'), fsync: false } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096 },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { operator: 'root@example.test', password: 'root-password-1' },
      },
      onboard: {
        main: { ipv4: '8.8.8.8, 10.0.0.1, 1.2.3.0/24', ipv6: '2a00:1450::1' },
        spf: { include: '_spf.google.com' },
        dkim: { dir: path.join(tmp, 'dkim') },
        doctor: { port25_probe: '', timeout: '1s' },
        publish: { dir: path.join(tmp, 'dns') },
        dnsbl: { lists: 'zen.spamhaus.org, bl.spamcop.net' },
      },
      outbound: { shaping: { enabled: true } },
      shaping: {
        version: 1,
        sources: { pooled: { address: '9.9.9.9' }, spare: { address: '9.9.9.10' } },
        pools: { default: ['pooled'] },
      },
    },
    services: [{ ref: dnsServiceRef, impl: dns }],
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  await server.listen()
  base = `http://127.0.0.1:${server.http?.port}`
  op = client(await token('root@example.test', 'root-password-1'))
  assert.equal((await op.put('/api/v1/directory/domains/example.test', {})).status, 200)
  // the mail is signed by me's nearest parent domain with a key
  assert.equal((await op.post('/api/v1/onboard/domains/example.test/dkim')).status, 201)
  assert.equal((await op.put('/api/v1/directory/tenants/acme', { name: 'Acme' })).status, 200)
  assert.equal((await op.put('/api/v1/directory/domains/acme.test', { tenant: 'acme' })).status, 200)
  const created = await op.post('/api/v1/directory/principals', {
    name: 'boss@acme.test',
    emails: ['boss@acme.test'],
    tenant: 'acme',
    roles: ['tenant-admin'],
    password: 'a-long-password',
  })
  assert.equal(created.status, 201)
  boss = client(await token('boss@acme.test', 'a-long-password'))
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

const queued = async () => {
  const queue = server.services.get(queueStoreRef)
  const { items } = await queue.list({}, { limit: 100 })
  return Promise.all(
    items.map(async (i) => ({
      rcpts: i.rcpts.map((r) => `${r.address.address} ${i.destination.class}`),
      from: i.mailFrom.address,
      body: await text(await queue.body(i.id)),
    })),
  )
}

test('the page: the configured single public addresses and pooled egress sources, never the SPF or a range', async () => {
  const res = await op.get('/api/v1/onboard/blocklists')
  assert.equal(res.status, 200)
  assert.equal(res.body.enabled, true)
  assert.equal(res.body.dqs, false)
  assert.deepEqual(res.body.addresses, ['8.8.8.8', '2a00:1450::1', '9.9.9.9'])
  assert.deepEqual(res.body.skipped, [
    { value: '10.0.0.1', reason: 'not public' },
    { value: '1.2.3.0/24', reason: 'range' },
  ])
  assert.deepEqual(
    res.body.lists.map((l: { zone: string }) => l.zone),
    ['zen.spamhaus.org', 'bl.spamcop.net'],
  )
  assert.deepEqual(res.body.results, [])
  assert.equal(res.body.checkedAt, null)
})

test('check now: a listing shows on the page and in the to-do count, and the operators get one mail', async () => {
  dns.set({
    [dnsblQueryName('8.8.8.8', 'zen.spamhaus.org')]: { A: ['127.0.0.2'] },
    [dnsblQueryName('9.9.9.9', 'bl.spamcop.net')]: { A: ['127.255.255.255'] },
  })
  const res = await op.post('/api/v1/onboard/blocklists/check')
  assert.equal(res.status, 200)
  const rows = res.body.results.map(
    (r: { address: string; list: string; status: string }) => `${r.address} ${r.list} ${r.status}`,
  )
  assert.deepEqual(rows, [
    '8.8.8.8 zen.spamhaus.org listed',
    '8.8.8.8 bl.spamcop.net clean',
    '2a00:1450::1 zen.spamhaus.org clean',
    '9.9.9.9 zen.spamhaus.org clean',
    '9.9.9.9 bl.spamcop.net unknown',
  ])
  const zen = res.body.results[0]
  assert.deepEqual(zen.answers, ['127.0.0.2'])
  assert.equal(zen.delist, 'https://check.spamhaus.org/')
  assert.deepEqual(zen.meaningTexts, [{ code: 'dnsbl.meaning.spamhaus-sbl', params: {} }])
  assert.deepEqual(res.body.results[1].meaningTexts, [])
  assert.deepEqual(res.body.results[4].uncheckedText, {
    code: 'dnsbl.unchecked.refused',
    params: { answer: '127.255.255.255' },
  })
  assert.equal(zen.uncheckedText, null)
  assert.equal(zen.mutedUntil, null)
  assert.match(zen.listedSince, /^\d{4}-\d\d-\d\dT/)
  // nothing but the sending addresses was asked about: no SPF, no range, no private address, no spare source
  assert.deepEqual(
    dns.queries.filter((q) => !/\.(zen\.spamhaus\.org|bl\.spamcop\.net)$/.test(q)),
    [],
  )
  assert.equal(dns.queries.length, 5)
  assert.equal((await op.get('/api/v1/todo')).body.blocklists, 1)
  const mail = await queued()
  assert.equal(mail.length, 1)
  assert.deepEqual(mail[0]?.rcpts, ['root@example.test local'])
  assert.equal(mail[0]?.from, '')
  assert.match(mail[0]?.body ?? '', /^DKIM-Signature:.*\bd=example\.test;/)
  assert.match(mail[0]?.body ?? '', /^Subject: \[mail\.example\.test\] 8\.8\.8\.8 is listed on zen\.spamhaus\.org\r$/m)
  const again = await op.post('/api/v1/onboard/blocklists/check')
  assert.equal(again.status, 429)
  assert.equal(again.body.type, 'rate-limited')
  assert.ok(Number(again.headers.get('retry-after')) > 0)
})

test('a mute takes the listing off the to-do count, and shows with its end; unmute brings it back', async () => {
  const bad = await op.put('/api/v1/onboard/blocklists/mutes', {
    address: '8.8.8.8',
    list: 'zen.spamhaus.org',
    days: 3,
  })
  assert.equal(bad.status, 400)
  const unknown = await op.put('/api/v1/onboard/blocklists/mutes', {
    address: '7.7.7.7',
    list: 'zen.spamhaus.org',
    days: 1,
  })
  assert.equal(unknown.status, 404)
  const res = await op.put('/api/v1/onboard/blocklists/mutes', {
    address: '8.8.8.8',
    list: 'zen.spamhaus.org',
    days: 7,
  })
  assert.equal(res.status, 200)
  const until = Date.parse(res.body.results[0].mutedUntil)
  assert.ok(Math.abs(until - (Date.now() + 7 * 86_400_000)) < 60_000)
  assert.equal(res.body.results[0].status, 'listed')
  assert.equal((await op.get('/api/v1/todo')).body.blocklists, 0)
  assert.equal((await op.del('/api/v1/onboard/blocklists/mutes/8.8.8.8/zen.spamhaus.org')).status, 204)
  assert.equal((await op.del('/api/v1/onboard/blocklists/mutes/8.8.8.8/zen.spamhaus.org')).status, 404)
  assert.equal((await op.get('/api/v1/todo')).body.blocklists, 1)
})

test("the blocklists are the operator's: a tenant admin gets 403 and counts none", async () => {
  assert.equal((await boss.get('/api/v1/onboard/blocklists')).status, 403)
  assert.equal((await boss.post('/api/v1/onboard/blocklists/check')).status, 403)
  assert.equal((await boss.put('/api/v1/onboard/blocklists/mutes', {})).status, 403)
  assert.equal((await boss.get('/api/v1/todo')).body.blocklists, 0)
})
