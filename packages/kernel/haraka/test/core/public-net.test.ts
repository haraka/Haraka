import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { HarakaError } from '../../src/core/errors.ts'
import {
  addressList,
  inAddressList,
  isPublicAddress,
  publicAgent,
  publicFetch,
  publicLookup,
  publicOnly,
  readLimitedText,
  unmapIpv4,
} from '../../src/core/public-net.ts'

const refused = (e: HarakaError) => e.code === 'NON_PUBLIC_ADDRESS'

describe('isPublicAddress', () => {
  it('accepts global unicast', () => {
    for (const ip of [
      '8.8.8.8',
      '1.1.1.1',
      '2606:4700::1111',
      '2a00:1450:4001::200e',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
    ])
      assert.equal(isPublicAddress(ip), true, ip)
  })

  it('refuses loopback, private, link-local, metadata, CGNAT, multicast, reserved and embedded private IPv4', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.1',
      '169.254.169.254',
      '100.100.100.200',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '198.18.0.1',
      '::',
      '::1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::ffff:0:127.0.0.1',
      '::ffff:0:169.254.169.254',
      '::ffff:0:10.0.0.1',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::1',
      '2002:7f00:1::',
      '2001:db8::1',
      'fd00:ec2::254',
      'fe80::1',
      'fe80::1%eth0.1',
      'fe80::1%en0-1',
      '::ffff:127.0.0.1%lo0.1',
      'ff02::1',
      'localhost',
      'example.com',
      '',
    ])
      assert.equal(isPublicAddress(ip), false, ip)
  })

  it('an allow list opens chosen ranges', () => {
    const allow = addressList(['127.0.0.0/8', 'fd00::1'])
    assert.equal(isPublicAddress('127.0.0.1', allow), true)
    assert.equal(isPublicAddress('::ffff:127.0.0.1', allow), true)
    assert.equal(isPublicAddress('fd00::1', allow), true)
    assert.equal(isPublicAddress('fd00::2', allow), false)
    assert.throws(() => addressList(['nope/8']), /not a CIDR/)
  })
})

describe('publicLookup', () => {
  it('fails a name that resolves only to non-public addresses', async () => {
    const err = await new Promise((resolve) => publicLookup()('localhost', {}, (e) => resolve(e)))
    assert.ok(refused(err as HarakaError))
  })

  it('answers one address, or all, when allowed', async () => {
    const lookup = publicLookup(addressList(['127.0.0.0/8', '::1']))
    // a literal: how often /etc/hosts lists `localhost` differs between hosts
    const one = await new Promise((resolve) => lookup('127.0.0.1', { family: 4 }, (e, a, f) => resolve([e, a, f])))
    assert.deepEqual(one, [null, '127.0.0.1', 4])
    const all = await new Promise((resolve) => lookup('127.0.0.1', { family: 4, all: true }, (_e, a) => resolve(a)))
    assert.deepEqual(all, [{ address: '127.0.0.1', family: 4 }])
  })

  it('publicOnly keeps the public addresses and refuses none', () => {
    assert.deepEqual(publicOnly('h', [{ address: '10.0.0.1' }, { address: '8.8.8.8' }]), [{ address: '8.8.8.8' }])
    assert.throws(() => publicOnly('h', []), /unresolved/)
  })

  it('passes resolver errors on', async () => {
    const err = await new Promise((resolve) => publicLookup()('nonexistent.invalid', {}, (e) => resolve(e)))
    assert.equal((err as NodeJS.ErrnoException).code, 'ENOTFOUND')
  })
})

describe('publicFetch', () => {
  let server: http.Server
  let base: string
  const seen: string[] = []
  before(async () => {
    server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`)
      if (req.url === '/redirect') return res.writeHead(302, { location: 'http://127.0.0.1/inner' }).end()
      if (req.url === '/empty') return res.writeHead(204).end()
      let body = ''
      req.on('data', (c) => {
        body += c
      })
      req.on('end', () => res.writeHead(200, { 'x-echo': req.headers['x-test'] ?? '' }).end(`${req.method}:${body}`))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  after(() => server.close())
  const loopback = { allow: addressList(['127.0.0.0/8', '::1']) }

  it('refuses address literals and names of non-public hosts before sending anything', async () => {
    const port = (server.address() as AddressInfo).port
    const before = seen.length
    for (const url of [
      `${base}/a`,
      `http://localhost:${port}/a`,
      `http://[::ffff:127.0.0.1]:${port}/a`,
      `http://2130706433:${port}/a`,
      'http://169.254.169.254/latest/meta-data/',
    ])
      await assert.rejects(publicFetch(url), refused, url)
    await assert.rejects(publicFetch('file:///etc/passwd'), refused)
    assert.equal(seen.length, before)
  })

  it('sends method, headers and body to an allowed host and streams the answer', async () => {
    const res = await publicFetch(
      `${base}/post`,
      { method: 'POST', headers: { 'x-test': 'yes' }, body: 'hi' },
      loopback,
    )
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-echo'), 'yes')
    assert.equal(await res.text(), 'POST:hi')
  })

  it('returns redirects without following them, and empty answers without a body', async () => {
    const res = await publicFetch(`${base}/redirect`, {}, loopback)
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), 'http://127.0.0.1/inner')
    assert.equal(seen.includes('GET /inner'), false)
    const empty = await publicFetch(`http://localhost:${(server.address() as AddressInfo).port}/empty`, {}, loopback)
    assert.equal(empty.status, 204)
    assert.equal(empty.body, null)
  })

  it('a publicAgent reuses one connection, and opens none to a name of a non-public host', async () => {
    const connections: string[] = []
    const count = (socket: { remotePort?: number }) => connections.push(String(socket.remotePort))
    server.on('connection', count)
    const agent = publicAgent(base, loopback.allow)
    const guarded = publicAgent(base)
    try {
      for (const body of ['a', 'b']) {
        const res = await publicFetch(`${base}/post`, { method: 'POST', body }, { ...loopback, agent })
        assert.equal(await res.text(), `POST:${body}`)
      }
      const port = (server.address() as AddressInfo).port
      await assert.rejects(publicFetch(`http://localhost:${port}/a`, {}, { agent: guarded }), refused)
      assert.equal(connections.length, 1)
      assert.equal(publicAgent('https://example.com/') instanceof https.Agent, true)
    } finally {
      server.off('connection', count)
      agent.destroy()
      guarded.destroy()
    }
  })

  it('aborts with the signal', async () => {
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(publicFetch(`${base}/x`, { signal: ac.signal }, loopback), { name: 'AbortError' })
  })

  it('readLimitedText reads up to maxBytes and rejects larger streams without buffering them', async () => {
    assert.equal(await readLimitedText(new Response('hello'), 10), 'hello')
    assert.equal(await readLimitedText(new Response(null, { status: 204 }), 10), '')
    await assert.rejects(
      readLimitedText(new Response('0123456789!'), 10),
      (err: unknown) => err instanceof HarakaError && err.code === 'RESPONSE_TOO_LARGE',
    )
    const ac = new AbortController()
    ac.abort()
    await assert.rejects(readLimitedText(new Response('hello'), 10, ac.signal), { name: 'AbortError' })
  })
})

describe('unmapIpv4 and inAddressList', () => {
  it('unmaps IPv4-mapped IPv6 in dotted and hex form, any case, and leaves the rest', () => {
    for (const ip of ['::ffff:192.0.2.1', '::FFFF:192.0.2.1', '::ffff:c000:201', '0:0:0:0:0:ffff:c000:201'])
      assert.equal(unmapIpv4(ip), '192.0.2.1', ip)
    for (const ip of ['192.0.2.1', '::1', '2001:db8::1', '64:ff9b::c000:201', 'fe80::1%eth0', 'nope', ''])
      assert.equal(unmapIpv4(ip), ip, ip)
  })

  it('matches either spelling against IPv4 and IPv6 rules, and never text that is not an address', () => {
    const list = addressList(['10.0.0.0/8', '2001:db8::/32', 'fe80::/10', '192.0.2.7'])
    for (const ip of [
      '10.1.2.3',
      '::ffff:10.1.2.3',
      '::ffff:a01:203',
      '2001:db8::5',
      'fe80::1%eth0.1',
      'fe80::1%en0-1',
      '192.0.2.7',
    ])
      assert.equal(inAddressList(list, ip), true, ip)
    for (const ip of ['192.0.2.8', '2001:db9::1', 'nope', '']) assert.equal(inAddressList(list, ip), false, ip)
  })
})
