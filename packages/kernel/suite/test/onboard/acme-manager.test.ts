import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  type AcmeManager,
  type AcmeManagerOptions,
  createAcmeManager,
  chunkNames,
  createHttp01Responder,
  loadAccountKey,
  normaliseNames,
  writeAtomic,
} from '../../src/onboard/acme/index.ts'
import { bounded, waitFor } from '@haraka/testing'
import { ready as tldReady } from '@haraka/tld'
import { type AcmeEnv, acmeEnv, settled } from './support/acme-env.ts'

const DAY = 86_400_000
let env: AcmeEnv
const managers: AcmeManager[] = []

beforeEach(async () => {
  env = await acmeEnv()
})
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.stop()))
  await env.close()
})

const manager = (o: Partial<AcmeManagerOptions> = {}): AcmeManager => {
  const m = createAcmeManager({
    directoryUrl: env.acme.directoryUrl,
    dir: env.dir,
    log: env.log,
    pollIntervalMs: 5,
    ...o,
  })
  env.mounts.splice(0, env.mounts.length, m.responder)
  managers.push(m)
  return m
}

const settledOrder = (m: AcmeManager, o: { id: string }) => settled(() => m.getOrder(o.id))

describe('AcmeManager', () => {
  it('issues, stores atomically with 0600 keys, serves the certStore, and fires watch', async () => {
    const m = manager({ email: 'ops@example.com' })
    await m.start()
    const changed: (readonly string[])[] = []
    m.certStore.watch?.((names) => changed.push(names))
    const started = (await m.order(['Mail.Example.com.', 'example.com', 'mail.example.com']))[0]
    assert.equal(started.status, 'pending')
    assert.deepEqual(started.names, ['mail.example.com', 'example.com'])
    assert.match(started.createdAt, /^\d{4}-\d\d-\d\dT/)
    const done = await settledOrder(m, started)
    assert.equal(done.status, 'valid', done.error)
    assert.deepEqual(changed, [['mail.example.com', 'example.com']])

    const base = path.join(env.dir, 'mail.example.com')
    assert.equal(statSync(path.join(base, 'key.pem')).mode & 0o777, 0o600)
    assert.equal(statSync(path.join(env.dir, 'account.jwk')).mode & 0o777, 0o600)
    const record = JSON.parse(readFileSync(path.join(base, 'order.json'), 'utf8'))
    assert.equal(record.id, started.id)
    assert.match(record.orderUrl, /\/order\/\d+$/)

    const creds = await m.certStore.lookup('EXAMPLE.com.')
    assert.ok(creds)
    const leaf = new X509Certificate(creds.cert as string)
    assert.ok(leaf.verify(env.acme.ca.certificate.publicKey))
    assert.ok(leaf.checkPrivateKey(await import('node:crypto').then((c) => c.createPrivateKey(creds.key as string))))
    assert.deepEqual(creds.names, ['mail.example.com', 'example.com'])
    assert.equal(creds.notAfter, Date.parse(leaf.validTo))
    assert.equal(await m.certStore.lookup('other.example'), null)
    assert.equal(await m.certStore.lookup(null), null)
    const listed = (await m.certStore.list?.()) ?? []
    assert.deepEqual(
      listed.map((c) => [c.names, c.notAfter === creds.notAfter]),
      [[creds.names, true]],
    )

    const [cert] = await m.certificates()
    assert.deepEqual(cert, {
      names: ['mail.example.com', 'example.com'],
      notAfter: new Date(creds.notAfter).toISOString(),
      issuer: 'CN=Fake ACME Test CA',
      source: 'acme',
    })
    assert.deepEqual(
      m.orders().map((o) => o.status),
      ['valid'],
    )
    assert.equal(m.getOrder('nope'), null)
    assert.equal(env.acme.accounts, 1)
    for (const line of env.lines.filter((l) => l.includes('[acme]'))) assert.match(line, /^\[\w+\] \[admin\] \[acme\] /)
    assert.ok(env.lines.some((l) => /\[admin\] \[acme\] order .* issued mail\.example\.com,example\.com/.test(l)))
  })

  it('splits more names than one certificate holds into orders that keep each domain together, served by SNI', async () => {
    const m = manager()
    await m.start()
    const of = (domain: string, n: number) => Array.from({ length: n }, (_, i) => `n${i}.${domain}`)
    const names = [...of('big.example', 120), ...of('mid.example', 100), ...of('small.example', 30)]
    const started = await m.order(names)
    // big has more names than one certificate holds: 100, then its 20 beside nothing that fits before mid
    assert.deepEqual(
      started.map((o) => o.names.length),
      [100, 20, 100, 30],
    )
    const done = await Promise.all(started.map((o) => settledOrder(m, o)))
    for (const o of done) assert.equal(o.status, 'valid', o.error)
    assert.equal(m.orders().length, 4)
    assert.equal((await m.certificates()).length, 4)
    for (const id of ['n0.big.example', 'n100.big.example', 'n0.mid.example', 'n0.small.example'])
      assert.ok(statSync(path.join(env.dir, id, 'cert.pem')), id)
    // the cert store answers each name with the certificate that holds it
    for (const name of names) assert.ok((await m.certStore.lookup(name))?.names.includes(name), name)
    const mid = await m.certStore.lookup('n0.mid.example')
    assert.ok(mid)
    assert.equal(mid.names.length, 100)
    assert.ok(mid.names.every((n) => n.endsWith('.mid.example')))
    assert.equal(await m.certStore.lookup('n0.none.example'), null)
  })

  it('a restart loads certificates, orders and the account key from the directory', async () => {
    const first = manager()
    await first.start()
    const o = await settledOrder(first, (await first.order(['restart.example']))[0])
    await first.stop()
    mkdirSync(path.join(env.dir, 'broken.example'))
    writeFileSync(path.join(env.dir, 'broken.example', 'key.pem'), 'x')
    writeFileSync(path.join(env.dir, 'broken.example', 'cert.pem'), 'not a certificate')
    mkdirSync(path.join(env.dir, 'empty.example'))

    const second = manager()
    await second.start()
    assert.deepEqual(second.getOrder(o.id), { ...o })
    assert.ok(await second.certStore.lookup('restart.example'))
    assert.ok(env.lines.some((l) => /skipping stored certificate broken\.example/.test(l)))
    assert.ok(env.lines.some((l) => /skipping stored certificate empty\.example: ENOENT/.test(l)))
    await settledOrder(second, (await second.order(['second.example']))[0])
    assert.equal(env.acme.accounts, 1)
  })

  it('renews a certificate inside renewBeforeDays at start and via renewDue, and watch fires again', async () => {
    env.acme.validityMs = 10 * DAY
    const m = manager({ renewBeforeDays: 30 })
    await m.start()
    const first = await settledOrder(m, (await m.order(['renew.example']))[0])
    const before = (await m.certStore.lookup('renew.example'))?.notAfter as number

    env.acme.validityMs = 90 * DAY
    const fired = new Promise<readonly string[]>((resolve) => m.certStore.watch?.(resolve))
    const [renewal] = await m.renewDue()
    assert.ok(renewal)
    assert.notEqual(renewal.id, first.id)
    assert.equal((await m.renewDue())[0]?.id, renewal.id, 'a running renewal is not ordered twice')
    assert.deepEqual(await bounded(fired, 'the certStore watch'), ['renew.example'])
    assert.equal((await settledOrder(m, renewal)).status, 'valid')
    const after = (await m.certStore.lookup('renew.example'))?.notAfter as number
    assert.ok(after - before > 70 * DAY)
    assert.deepEqual(await m.renewDue(), [])
    await m.stop()

    env.acme.validityMs = 5 * DAY
    const due = manager({ renewBeforeDays: 30, now: () => Date.now() + 80 * DAY })
    const renewed = new Promise<readonly string[]>((resolve) => due.certStore.watch?.(resolve))
    await due.start()
    assert.deepEqual(await bounded(renewed, 'the renewal at start'), ['renew.example'])
    assert.ok(env.lines.some((l) => /\[acme\] renewing renew\.example/.test(l)))
  })

  it('records failures on the order: invalid challenge, rejected identifier, rate limit, abort, stop', async () => {
    const m = manager()
    await m.start()
    env.mounts.splice(0, 1, createHttp01Responder())
    const bad = await settledOrder(m, (await m.order(['nochallenge.example']))[0])
    assert.equal(bad.status, 'invalid')
    assert.match(bad.error as string, /incorrectResponse.*HTTP 404/)
    env.mounts.splice(0, 1, m.responder)

    env.acme.faults.rejectIdentifier = () => true
    assert.match((await settledOrder(m, (await m.order(['no.example']))[0])).error as string, /rejectedIdentifier/)
    env.acme.faults.rejectIdentifier = () => false

    env.acme.faults.failures.push({ route: 'newOrder', status: 429, type: 'rateLimited', retryAfter: '60' })
    assert.match((await settledOrder(m, (await m.order(['rl.example']))[0])).error as string, /rateLimited/)

    env.acme.faults.hang.add('finalize')
    const aborted = await settledOrder(m, (await m.order(['abort.example'], AbortSignal.timeout(200)))[0])
    assert.equal(aborted.status, 'invalid')
    assert.match(aborted.error as string, /timeout/)

    const hung = (await m.order(['stop.example']))[0]
    await m.stop()
    assert.match(m.getOrder(hung.id)?.error as string, /acme manager stopped/)
    assert.ok(env.lines.some((l) => /\[WARN\] \[admin\] \[acme\] order .* failed/.test(l)))
    assert.deepEqual(await m.certificates(), [])
  })

  it('keeps only the newest settled order of each set of names', async () => {
    const m = manager()
    await m.start()
    env.acme.faults.rejectIdentifier = () => true
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push((await settledOrder(m, (await m.order(['again.example']))[0])).id)
    env.acme.faults.rejectIdentifier = () => false
    assert.deepEqual(
      m.orders().map((o) => o.id),
      [ids[2]],
    )
    assert.equal(m.getOrder(ids[0] as string), null)
  })

  it('a watch with an aborted signal is never called; aborting later removes it', async () => {
    const m = manager()
    await m.start()
    const calls: string[] = []
    m.certStore.watch?.(() => calls.push('aborted'), AbortSignal.abort())
    const later = new AbortController()
    m.certStore.watch?.(() => calls.push('later'), later.signal)
    later.abort()
    m.certStore.watch?.(() => calls.push('live'))
    await settledOrder(m, (await m.order(['watch.example']))[0])
    assert.deepEqual(calls, ['live'])
  })

  it('a throwing watch listener neither fails the order nor stops the other listeners', async () => {
    const m = manager()
    await m.start()
    const calls: string[] = []
    m.certStore.watch?.(() => {
      throw new Error('listener bug')
    })
    m.certStore.watch?.(() => calls.push('second'))
    const done = await settledOrder(m, (await m.order(['throwing.example']))[0])
    assert.equal(done.status, 'valid', done.error)
    assert.deepEqual(calls, ['second'])
    assert.ok(await m.certStore.lookup('throwing.example'))
  })

  it('reports a certificate lacking a requested name and an unusable account key', async () => {
    const m = manager()
    await m.start()
    const sneaky = createAcmeManager({
      directoryUrl: env.acme.directoryUrl,
      dir: env.dir,
      log: env.log,
      pollIntervalMs: 5,
      fetch: async (input, init) => {
        const res = await fetch(input, init)
        if (!String(input).includes('/cert/')) return res
        const pem = await res.text()
        const ca = env.acme.ca
        const { generateCertKey } = await import('../../src/onboard/acme/index.ts')
        const other = ca.issue(generateCertKey(), ['elsewhere.example'], Date.now(), Date.now() + DAY)
        return new Response(other + pem.slice(pem.lastIndexOf('-----BEGIN')), { headers: res.headers })
      },
    })
    managers.push(sneaky)
    env.mounts.splice(0, 1, sneaky.responder)
    const o = await settledOrder(sneaky, (await sneaky.order(['lacks.example']))[0])
    assert.match(o.error as string, /lacks lacks\.example/)

    writeFileSync(path.join(env.dir, 'account.jwk'), '{"kty":"oct","k":"AA"}')
    const broken = manager({ dir: env.dir })
    const failed = await settledOrder(broken, (await broken.order(['key.example']))[0])
    assert.equal(failed.status, 'invalid')
    assert.ok(failed.error)
  })

  it('logs and survives a failing periodic renewal check', async () => {
    let clock = Date.now()
    const m = manager({ renewIntervalMs: 10, now: () => clock })
    await m.start()
    await settledOrder(m, (await m.order(['tick.example']))[0])
    // Past the largest valid Date: every certificate is due and order() cannot stamp createdAt.
    clock = 9e15
    await waitFor(
      () => env.lines.some((l) => /\[ERROR\] \[admin\] \[acme\] renewal check failed: Invalid time value/.test(l)),
      'the failed renewal check in the log',
    )
  })
})

describe('acme names and storage', () => {
  it('normalises names and refuses wildcards, junk and empty lists', () => {
    assert.deepEqual(normaliseNames([' A.Example. ', 'a.example', 'b-c.example']), ['a.example', 'b-c.example'])
    assert.deepEqual(normaliseNames(['mail.example.xn--zckzah', 'Mail.BÜCHER.example']), [
      'mail.example.xn--zckzah',
      'mail.xn--bcher-kva.example',
    ])
    for (const bad of ['*.example', 'a..b', '-a.example', 'a-.example', 'a_b.example', `${'a'.repeat(64)}.example`])
      assert.throws(() => normaliseNames([bad]), /not a DNS name/, bad)
    assert.throws(() => normaliseNames([`${'a.'.repeat(127)}aa`]), /not a DNS name/)
    assert.throws(() => normaliseNames([]), /at least one name/)
  })

  it('order() rejects bad names with a TypeError', async () => {
    const m = manager()
    await assert.rejects(m.order(['*.example']), TypeError)
  })

  it('chunkNames keeps a domain together and never exceeds the certificate limit', async () => {
    await tldReady
    const of = (domain: string, n: number) => Array.from({ length: n }, (_, i) => `n${i}.${domain}`)
    assert.deepEqual(chunkNames(['a.example', 'b.example', 'c.other']), [['a.example', 'b.example', 'c.other']])
    assert.deepEqual(chunkNames([]), [])
    assert.deepEqual(
      chunkNames(of('one.example', 250)).map((c) => c.length),
      [100, 100, 50],
    )
    assert.deepEqual(
      chunkNames([...of('a.example', 60), ...of('b.example', 60), 'c.example']).map((c) => c.length),
      [60, 61],
    )
    assert.deepEqual(
      chunkNames(of('a.example', 100), 10).map((c) => c.length),
      [10, 10, 10, 10, 10, 10, 10, 10, 10, 10],
    )
    // a name's domain is its public suffix (co.uk, or the last label when none is listed) plus one label
    assert.deepEqual(chunkNames(['a.example.co.uk', 'b.other.co.uk', 'c.example.co.uk'], 2), [
      ['a.example.co.uk', 'c.example.co.uk'],
      ['b.other.co.uk'],
    ])
    assert.deepEqual(chunkNames(['mail.a.example', 'b.example', 'www.a.example'], 2), [
      ['mail.a.example', 'www.a.example'],
      ['b.example'],
    ])
  })

  it('writeAtomic leaves no temp file behind when the rename fails', async () => {
    const target = path.join(env.dir, 'is-a-dir')
    mkdirSync(path.join(target, 'child'), { recursive: true })
    await assert.rejects(writeAtomic(target, 'x'))
    const { readdirSync } = await import('node:fs')
    assert.deepEqual(
      readdirSync(env.dir).filter((f) => f.endsWith('.tmp')),
      [],
    )
  })

  it('loadCertificates: SAN-less certificates, unreadable order.json, a file where the directory should be', async () => {
    const { createTestCa } = await import('../../../../../conformance/admin/acme/ca.ts')
    const { describeCertificate, loadCertificates } = await import('../../src/onboard/acme/index.ts')
    const ca = createTestCa('No SAN')
    assert.deepEqual(describeCertificate('x', '', ca.pem, null).names, [])
    const base = path.join(env.dir, 'odd.example')
    mkdirSync(path.join(base, 'order.json'), { recursive: true })
    writeFileSync(path.join(base, 'key.pem'), 'k')
    writeFileSync(path.join(base, 'cert.pem'), ca.pem)
    const skipped: string[] = []
    assert.deepEqual(
      await loadCertificates(env.dir, (id, err) => skipped.push(`${id}:${(err as NodeJS.ErrnoException).code}`)),
      [],
    )
    assert.deepEqual(skipped, ['odd.example:EISDIR'])
    assert.deepEqual(await loadCertificates(path.join(env.dir, 'missing'), () => {}), [])
    await assert.rejects(
      loadCertificates(path.join(base, 'key.pem'), () => {}),
      { code: 'ENOTDIR' },
    )
  })

  it('loadAccountKey creates once and then reuses; a corrupt file is an error', async () => {
    const a = await loadAccountKey(env.dir)
    const b = await loadAccountKey(env.dir)
    assert.equal(a.created, true)
    assert.equal(b.created, false)
    assert.equal(a.key.thumbprint, b.key.thumbprint)
    await writeAtomic(path.join(env.dir, 'x', 'account.jwk'), 'not json', 0o600)
    await assert.rejects(loadAccountKey(path.join(env.dir, 'x')), SyntaxError)
  })
})

describe('HTTP-01 responder mount', () => {
  it('serves published tokens as text/plain over a real listener; 404 otherwise, 405 for POST', async () => {
    const r = createHttp01Responder()
    env.mounts.splice(0, env.mounts.length, r)
    assert.equal(r.prefix, '/.well-known/acme-challenge/')
    assert.equal(r.auth, 'none')
    // RFC 8555 §8.3: the CA fetches over plain http, so the http.ini [redirect] listener must serve it
    assert.equal(r.plain, true)
    r.publish('tok_en-1', 'tok_en-1.thumb')
    const url = (t: string) => `http://127.0.0.1:${env.http.port}/.well-known/acme-challenge/${t}`
    const ok = await fetch(url('tok_en-1'))
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('content-type'), 'text/plain')
    assert.equal(await ok.text(), 'tok_en-1.thumb')
    const head = await fetch(url('tok_en-1'), { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal((await fetch(url('missing'))).status, 404)
    assert.equal((await fetch(url('bad%20token'))).status, 404)
    assert.equal((await fetch(url(''))).status, 404)
    assert.equal((await fetch(url('tok_en-1'), { method: 'POST' })).status, 405)
    r.unpublish('tok_en-1')
    assert.equal((await fetch(url('tok_en-1'))).status, 404)
    assert.equal(r.pending, 0)
    const outside = await r.handle(new Request('http://x/elsewhere/tok_en-1'), undefined)
    assert.equal(outside.status, 404)
  })
})
