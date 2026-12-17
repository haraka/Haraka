import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { describe, it } from 'node:test'
import { junkClassify } from 'haraka-suite/deliver'
import { type DeliveryAttempt, junkNote } from '#queue'
import { dkimKey, signMessage } from '#outbound'
import { sealMessage } from 'mailauth'
import {
  arcCheck,
  authResultsPolicy,
  authservId,
  dkimCheck,
  ownAuthservId,
  sessionAuthResults,
  dmarcCheck,
  junkPolicy,
  mailauthResolver,
  spfCheck,
} from '../../src/mailauth/index.ts'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { deliver, kit } from './support/kit.ts'

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ed = generateKeyPairSync('ed25519')
const pem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }) as string
const rsaTxt = `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`
const edTxt = `v=DKIM1; k=ed25519; p=${ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}`

const zone = {
  'example.test': { TXT: ['v=spf1 ip4:192.0.2.1 -all'], A: ['192.0.2.1'] },
  'news.example.test': { A: ['192.0.2.2'] },
  'exists.example.test': { A: ['192.0.2.3'] },
  's1._domainkey.example.test': { TXT: [rsaTxt] },
  'e1._domainkey.example.test': { TXT: [edTxt] },
  '_dmarc.example.test': { TXT: ['v=DMARC1; p=reject; sp=quarantine; np=reject'] },
  'q.test': { TXT: ['v=spf1 -all'] },
  '_dmarc.q.test': { TXT: ['v=DMARC1; p=quarantine'] },
  't.test': { TXT: ['v=spf1 -all'] },
  '_dmarc.t.test': { TXT: ['v=DMARC1; p=reject; t=y'] },
  'flaky.test': { TXT: ['v=spf1 -all'] },
  '_dmarc.flaky.test': { fail: { code: 'DNS_SERVFAIL' as const } },
  'none.test': { TXT: ['v=spf1 ?all'] },
  'arc.test': { A: ['192.0.2.9'] },
  'a1._domainkey.arc.test': { TXT: [rsaTxt] },
}

const message = (from: string, subject = 'hello') =>
  `From: <${from}>\r\nTo: <x@dest.test>\r\nSubject: ${subject}\r\nDate: Sun, 29 Nov 2026 03:00:00 +0000\r\nMessage-ID: <m@x>\r\n\r\nHello\r\n`
const signed = (raw: string, keys = [dkimKey('example.test', 's1', pem(rsa.privateKey))]) =>
  Buffer.concat([
    Buffer.from(
      signMessage(Buffer.from(raw), keys)
        .map((s) => `DKIM-Signature:${s}\r\n`)
        .join(''),
    ),
    Buffer.from(raw),
  ])

const all = [
  { definition: spfCheck },
  { definition: dkimCheck },
  { definition: arcCheck },
  { definition: dmarcCheck },
  { definition: junkPolicy, config: { main: { rules: ['dmarc.disposition=quarantine'], mailbox: 'Junk' } } },
  { definition: authResultsPolicy, config: { main: { authserv_id: 'mx.test', received_spf: true } } },
]

describe('SPF, DKIM and DMARC (RFC 7208, 6376, 9989) through the kernel', () => {
  it('an aligned, signed message from an SPF-listed host passes everything and gets Authentication-Results', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, {
      ip: '192.0.2.1',
      from: 'bob@example.test',
      raw: signed(message('alice@example.test')),
    })
    assert.equal(r.dataPost.decision, undefined)
    assert.equal(r.txn.results.get('spf')?.mfrom, 'pass')
    assert.equal(r.txn.results.get('dkim')?.result, 'pass')
    assert.deepEqual(r.txn.results.get('dkim')?.pass, ['example.test'])
    assert.equal(r.txn.results.get('dmarc')?.result, 'pass')
    assert.equal(r.txn.results.get('dmarc')?.disposition, 'none')
    assert.equal(r.txn.results.get('arc')?.result, 'none')
    const ar = r.body.headers.first('Authentication-Results') as string
    assert.match(ar, /^mx\.test;/)
    assert.match(ar, /dkim=pass[^;]*header\.i=@example\.test/)
    assert.match(ar, /spf=pass[^;]*smtp\.mailfrom=bob@example\.test/)
    assert.match(ar, /dmarc=pass[^;]*header\.from=example\.test/)
    assert.match(r.body.headers.first('Received-SPF') as string, /^pass/)
    assert.equal(r.txn.notes.get(junkNote), undefined)
  })

  it('rejects a spoof of a p=reject domain with 550 5.7.1, decided by the dmarc check', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@evil.test', raw: message('ceo@example.test') })
    assert.equal(r.txn.results.get('dmarc')?.result, 'fail')
    assert.equal(r.txn.results.get('dmarc')?.policy, 'reject')
    assert.deepEqual([r.dataPost.decision?.action, (r.dataPost.decision as { code?: number })?.code], ['reject', 550])
    assert.equal(r.dataPost.decidedBy?.plugin, 'dmarc')
    assert.equal(r.dataPost.decidedBy?.rule, 'disposition=reject')
  })

  it('an operator rule overrides the shipped default', async () => {
    const k = kit(zone, [
      { definition: spfCheck },
      { definition: dmarcCheck, rules: { 'disposition=reject': 'ignore' } },
    ])
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@evil.test', raw: message('ceo@example.test') })
    assert.equal(r.dataPost.decision, undefined)
  })

  it('p=quarantine files the message in Junk through the junk policy and the deliver_classify step', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@q.test', raw: message('a@q.test') })
    assert.equal(r.dataPost.decision, undefined)
    assert.deepEqual(r.txn.notes.get(junkNote), { reasons: ['dmarc.disposition=quarantine'], mailbox: 'Junk' })
    const notes = { junk: r.txn.notes.get(junkNote) } as never
    const ctx = { delivery: { item: { notes } } as unknown as DeliveryAttempt }
    const verdict = (junkClassify.hooks as { deliver_classify: (c: unknown) => unknown }).deliver_classify(ctx)
    assert.deepEqual(verdict, { action: 'quarantine', reason: 'dmarc.disposition=quarantine', mailbox: 'Junk' })
    assert.equal(
      (junkClassify.hooks as { deliver_classify: (c: unknown) => unknown }).deliver_classify({
        delivery: { item: { notes: {} } },
      }),
      undefined,
    )
  })

  it('t=y lowers reject to quarantine (RFC 9989 §4.7)', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@t.test', raw: message('a@t.test') })
    assert.equal(r.txn.results.get('dmarc')?.policy, 'quarantine')
    assert.equal(r.dataPost.decision, undefined)
    assert.ok(r.txn.notes.get(junkNote))
  })

  it('walks the DNS tree: sp= for an existing subdomain, np= for a non-existent one, relaxed DKIM alignment', async () => {
    const k = kit(zone, all)
    const sub = await deliver(k, { ip: '198.51.100.7', from: 'x@evil.test', raw: message('a@exists.example.test') })
    assert.deepEqual(
      [sub.txn.results.get('dmarc')?.policy, sub.txn.results.get('dmarc')?.domain],
      ['quarantine', 'example.test'],
    )
    const ghost = await deliver(k, { ip: '198.51.100.7', from: 'x@evil.test', raw: message('a@ghost.example.test') })
    assert.equal(ghost.txn.results.get('dmarc')?.policy, 'reject')
    assert.equal(ghost.dataPost.decision?.action, 'reject')
    const news = await deliver(k, {
      ip: '198.51.100.7',
      from: 'x@evil.test',
      raw: signed(message('a@news.example.test')),
    })
    assert.equal(news.txn.results.get('dmarc')?.result, 'pass')
  })

  it('tempfails a DMARC DNS failure, and reports none without a record', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@flaky.test', raw: message('a@flaky.test') })
    assert.equal(r.txn.results.get('dmarc')?.result, 'temperror')
    assert.equal(r.dataPost.decision?.action, 'tempfail')
    const none = await deliver(k, { ip: '198.51.100.7', from: 'x@none.test', raw: message('a@none.test') })
    assert.equal(none.txn.results.get('dmarc')?.result, 'none')
    assert.equal(none.txn.results.get('spf')?.mfrom, 'neutral')
  })

  it('reports permerror when the From header gives no author domain', async () => {
    const k = kit(zone, all)
    const raw = 'To: <x@dest.test>\r\nSubject: no from\r\n\r\nbody\r\n'
    const r = await deliver(k, { ip: '198.51.100.7', from: '', raw })
    assert.equal(r.txn.results.get('dmarc')?.result, 'permerror')
    assert.match(r.body.headers.first('Authentication-Results') as string, /dmarc=permerror/)
    assert.equal(r.txn.results.get('spf')?.domain, 'client.test')
  })

  it('verifies Ed25519 next to RSA (RFC 8463) and names a broken signature', async () => {
    const k = kit(zone, all)
    const keys = [dkimKey('example.test', 's1', pem(rsa.privateKey)), dkimKey('example.test', 'e1', pem(ed.privateKey))]
    const r = await deliver(k, {
      ip: '192.0.2.1',
      from: 'bob@example.test',
      raw: signed(message('a@example.test'), keys),
    })
    assert.deepEqual(r.txn.results.get('dkim')?.pass, ['example.test', 'example.test'])
    assert.equal(r.txn.results.get('dkim')?.signatures, 2)
    const tampered = signed(message('a@example.test')).toString().replace('Hello', 'Changed')
    const t = await deliver(k, { ip: '192.0.2.1', from: 'bob@example.test', raw: tampered })
    assert.equal(t.txn.results.get('dkim')?.result, 'neutral')
    assert.deepEqual(t.txn.results.get('dkim')?.fail, ['example.test'])
  })

  it('verifies an ARC chain and never seals', async () => {
    const sealed = await sealMessage(Buffer.from(message('a@other.test')), {
      signingDomain: 'arc.test',
      selector: 'a1',
      privateKey: pem(rsa.privateKey),
      authResults: 'mx.arc.test; spf=pass smtp.mailfrom=a@other.test',
      cv: 'none',
    })
    const k = kit(zone, all)
    const r = await deliver(k, {
      ip: '198.51.100.7',
      from: 'a@other.test',
      raw: Buffer.concat([sealed, Buffer.from(message('a@other.test'))]),
    })
    assert.deepEqual([r.txn.results.get('arc')?.result, r.txn.results.get('arc')?.instance], ['pass', 1])
    assert.match(r.body.headers.first('Authentication-Results') as string, /arc=pass/)
    assert.equal(r.body.headers.has('ARC-Seal'), true)
    assert.equal(r.body.headers.get('ARC-Seal').length, 1)
  })

  it('removes Authentication-Results that claim our authserv-id (RFC 8601 §5)', async () => {
    const k = kit(zone, all)
    const forged = `Authentication-Results: mx.test; dmarc=pass header.from=example.test\r\nAuthentication-Results: other.test; spf=none\r\n${message('a@none.test')}`
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@none.test', raw: forged })
    const ars = r.body.headers.get('Authentication-Results')
    assert.equal(ars.length, 2)
    assert.match(ars[0] as string, /^mx\.test;/)
    assert.doesNotMatch(ars[0] as string, /dmarc=pass/)
    assert.match(ars[1] as string, /^other\.test;/)
  })

  it('removes ours however the authserv-id is spelled: version, comments, case, quotes (RFC 8601 §2.2)', async () => {
    const k = kit(zone, all)
    const spellings = ['mx.test 1;', ' (forged) MX.TEST (x (y)) ;', '"mx.test";', 'mx.test\r\n\t1 ;']
    const forged = spellings.map((s) => `Authentication-Results: ${s} dmarc=pass header.from=example.test\r\n`).join('')
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@none.test', raw: `${forged}${message('a@none.test')}` })
    const ars = r.body.headers.get('Authentication-Results')
    assert.equal(ars.length, 1, JSON.stringify(ars))
    assert.doesNotMatch(ars[0] as string, /dmarc=pass/)
  })

  it('applies junk rules on any finding value, array elements included, and skips malformed rules', async () => {
    const rules = ['nonsense', 'dkim.pass=example.test']
    const k = kit(zone, [
      { definition: dkimCheck },
      { definition: junkPolicy, config: { main: { rules, mailbox: 'Spam' } } },
    ])
    const r = await deliver(k, { ip: '192.0.2.1', from: 'bob@example.test', raw: signed(message('a@example.test')) })
    assert.deepEqual(r.txn.notes.get(junkNote), { reasons: ['dkim.pass=example.test'], mailbox: 'Spam' })
  })

  it('uses the host name and postmaster@helo when nothing else is known', async () => {
    const k = kit(zone, [{ definition: spfCheck, config: { main: { strict: true, min_bits: 1024 } } }])
    const session = k.session({ ip: '192.0.2.1' })
    const txn = k.transaction(session)
    await k.kernel.decide('mail', txn, null as never, {})
    assert.equal(txn.results.get('spf')?.domain, '192.0.2.1')
  })

  it('writes `none` when no check ran', async () => {
    const k = kit(zone, [{ definition: authResultsPolicy, config: { main: { received_spf: false } } }])
    const r = await deliver(k, { ip: '198.51.100.7', from: 'x@none.test', raw: message('a@none.test') })
    assert.match(r.body.headers.first('Authentication-Results') as string, /; none$/)
  })
})

describe('the [skip] section: relaying and authenticated sessions', () => {
  it('skips every check on a relaying session and writes no Authentication-Results or Received-SPF field', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, {
      ip: '198.51.100.7',
      from: 'x@evil.test',
      raw: message('ceo@example.test'),
      relaying: true,
    })
    for (const check of ['spf', 'dkim', 'arc', 'dmarc']) {
      assert.deepEqual(r.txn.results.get(check)?.skip, ['when'], check)
      assert.equal(r.dataPost.findings.of(check), undefined, check)
    }
    assert.equal(r.dataPost.decision, undefined)
    assert.equal(r.body.headers.has('Authentication-Results'), false)
    assert.equal(r.body.headers.has('Received-SPF'), false)
    assert.equal(r.txn.notes.get(junkNote), undefined)
  })

  it('skips an authenticated session by [skip] auth even when it does not relay', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, {
      ip: '198.51.100.7',
      from: 'x@evil.test',
      raw: message('ceo@example.test'),
      user: 'bob',
    })
    assert.deepEqual(r.txn.results.get('dmarc')?.skip, ['when'])
    assert.equal(r.body.headers.has('Authentication-Results'), false)
    const off = kit(zone, [
      ...all.map((p) =>
        p.definition === dmarcCheck
          ? { ...p, config: { main: { strict: false, min_bits: 1024, me: 'mx.test' }, skip: { auth: false } } }
          : p,
      ),
    ])
    const ran = await deliver(off, {
      ip: '198.51.100.7',
      from: 'x@evil.test',
      raw: message('ceo@example.test'),
      user: 'bob',
    })
    assert.equal(ran.txn.results.get('dmarc')?.result, 'fail')
  })

  it('[skip] relaying=false keeps one check on: its findings exist, and auth_results still writes nothing', async () => {
    const k = kit(zone, [
      ...all.map((p) =>
        p.definition === spfCheck
          ? { ...p, config: { main: { strict: false, min_bits: 1024, me: 'mx.test' }, skip: { relaying: false } } }
          : p,
      ),
    ])
    const r = await deliver(k, {
      ip: '192.0.2.1',
      from: 'bob@example.test',
      raw: message('a@example.test'),
      relaying: true,
    })
    assert.equal(r.txn.results.get('spf')?.mfrom, 'pass')
    assert.deepEqual(r.txn.results.get('dkim')?.skip, ['when'])
    assert.equal(r.body.headers.has('Authentication-Results'), false)
    assert.equal(r.body.headers.has('Received-SPF'), false)
  })

  it('auth_results.ini [skip] relaying=false writes the fields again, with `none` when every check was skipped', async () => {
    const k = kit(zone, [
      ...all.map((p) =>
        p.definition === authResultsPolicy
          ? { ...p, config: { main: { authserv_id: 'mx.test', received_spf: true }, skip: { relaying: false } } }
          : p,
      ),
    ])
    const r = await deliver(k, {
      ip: '192.0.2.1',
      from: 'bob@example.test',
      raw: message('a@example.test'),
      relaying: true,
    })
    assert.equal(r.body.headers.first('Authentication-Results'), 'mx.test; none')
    assert.equal(r.body.headers.has('Received-SPF'), false)
  })

  it('skips SPF for a private client address, as v3 did: an internal server is not in any SPF record', async () => {
    const k = kit(zone, all)
    const r = await deliver(k, {
      ip: '10.1.2.3',
      from: 'bob@example.test',
      raw: message('a@example.test'),
      isPrivate: true,
    })
    assert.deepEqual(r.txn.results.get('spf')?.skip, ['when'])
    assert.equal(r.dataPost.findings.of('spf'), undefined)
    assert.doesNotMatch(r.body.headers.first('Authentication-Results') as string, /spf=/)
    assert.equal(r.body.headers.has('Received-SPF'), false)
  })

  it('a relaying session keeps the field the session wrote: no check ran to replace it', async () => {
    const k = kit(zone, all)
    const own = `Authentication-Results: mx.test; none\r\n${message('a@example.test')}`
    const r = await deliver(k, { ip: '192.0.2.1', from: 'bob@example.test', raw: own, relaying: true })
    assert.deepEqual(r.body.headers.get('Authentication-Results'), ['mx.test; none'])
  })

  it('an authenticated session whose checks run reports the login with them (RFC 8601 §2.7.4)', async () => {
    const k = kit(zone, [
      ...all.map((p) =>
        p.definition === authResultsPolicy
          ? { ...p, config: { main: { authserv_id: 'MX.test', received_spf: false }, skip: { auth: false } } }
          : p,
      ),
    ])
    const r = await deliver(k, {
      ip: '192.0.2.1',
      from: 'bob@example.test',
      raw: message('a@example.test'),
      user: 'bob smith',
    })
    assert.match(
      r.body.headers.first('Authentication-Results') as string,
      /^mx\.test;\s+auth=pass smtp\.auth="bob smith"/,
    )
  })
})

describe('the DNS adapter', () => {
  it('speaks Node dns error codes', async () => {
    const resolve = mailauthResolver(
      zoneResolver({
        'a.test': { TXT: ['x'], MX: [{ exchange: 'mx.a.test', priority: 1 }] },
        'b.test': { fail: { code: 'DNS_TIMEOUT' } },
        'c.test': { fail: { code: 'DNS_REFUSED' } },
        'd.test': { fail: { code: 'DNS_SERVFAIL' } },
      }),
    )
    assert.deepEqual(await resolve('a.test', 'TXT'), [['x']])
    assert.deepEqual(await resolve('a.test', 'MX'), [{ exchange: 'mx.a.test', priority: 1 }])
    for (const [name, type, code] of [
      ['a.test', 'A', 'ENODATA'],
      ['nx.test', 'A', 'ENOTFOUND'],
      ['b.test', 'A', 'ETIMEOUT'],
      ['c.test', 'A', 'EREFUSED'],
      ['d.test', 'A', 'ESERVFAIL'],
    ] as const) {
      await assert.rejects(resolve(name, type), (e: NodeJS.ErrnoException) => e.code === code)
    }
    const broken = mailauthResolver({ resolve: () => Promise.reject(new Error('boom')) })
    await assert.rejects(broken('x.test', 'A'), (e: NodeJS.ErrnoException) => e.code === 'ESERVFAIL')
  })
})

describe('this server’s own field', () => {
  it('names the login as a pvalue, quoted when it is not one, and `none` without one', () => {
    assert.equal(sessionAuthResults('mx.test', 'bob@example.test'), 'mx.test; auth=pass smtp.auth=bob@example.test')
    assert.equal(sessionAuthResults('mx.test', 'a "b"\\c'), 'mx.test; auth=pass smtp.auth="a \\"b\\"\\\\c"')
    assert.equal(sessionAuthResults('mx.test', null), 'mx.test; none')
    assert.equal(
      ownAuthservId(
        { main: { authserv_id: 'MX.Test', received_spf: true }, skip: { relaying: true, auth: true } },
        'me.test',
      ),
      'mx.test',
    )
    assert.equal(
      ownAuthservId(
        { main: { authserv_id: null, received_spf: true }, skip: { relaying: true, auth: true } },
        'Me.Test',
      ),
      'me.test',
    )
  })
})

describe('authservId (RFC 8601 §2.2)', () => {
  it('reads the first token past comments, CFWS and quotes', () => {
    assert.equal(authservId(' (a (b) \\) c) MX.Test (x) 1; spf=pass'), 'mx.test')
    assert.equal(authservId('"mx.test"; none'), 'mx.test')
    assert.equal(authservId('mx(c).test;'), 'mx')
    assert.equal(authservId('mx.test;spf=pass'), 'mx.test')
    assert.equal(authservId('\t\r\n'), '')
    assert.equal(authservId('(unclosed mx.test; spf=pass'), '')
    assert.equal(authservId('a)b; none'), 'a)b')
  })

  // quadratic before: one pass per nesting level, minutes for this 1 MB value (past the test timeout)
  it('reads a value of deeply nested comments in one pass', () => {
    const depth = 500_000
    assert.equal(authservId(`${'('.repeat(depth)}x${')'.repeat(depth)} mx.test; spf=pass`), 'mx.test')
  })
})

describe('mailauth security limits', () => {
  it('enforces min_bits on earlier ARC-Seal hops as well as the newest AMS', async () => {
    const rsa1024 = generateKeyPairSync('rsa', { modulusLength: 1024 })
    const rsa1024Txt = `v=DKIM1; k=rsa; p=${rsa1024.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`
    const raw = message('alice@example.test')
    // Hop 1 sealed with 1024-bit key; hop 2 sealed with 2048-bit key
    const seal1 = await sealMessage(Buffer.from(raw), {
      signingDomain: 'hop1.test',
      selector: 'a1024',
      privateKey: pem(rsa1024.privateKey),
      authResults: 'hop1.test; spf=pass',
      cv: 'none',
      i: 1,
    })
    const msg1 = Buffer.concat([seal1, Buffer.from(raw)])
    const seal2 = await sealMessage(msg1, {
      signingDomain: 'arc.test',
      selector: 'a1',
      privateKey: pem(rsa.privateKey),
      authResults: 'arc.test; arc=pass',
      cv: 'pass',
      i: 2,
    })
    const msg2 = Buffer.concat([seal2, msg1])
    const k = kit({ ...zone, 'a1024._domainkey.hop1.test': { TXT: [rsa1024Txt] } }, [
      { definition: arcCheck, config: { main: { strict: false, min_bits: 2048, me: 'mx.test' } } },
    ])
    const r = await deliver(k, { ip: '192.0.2.9', from: 'alice@example.test', raw: msg2 })
    assert.notEqual(
      r.dataPost.findings.of('arc')?.result,
      'pass',
      'ARC must reject earlier seals smaller than min_bits',
    )
  })

  it('rejects duplicate From headers under DMARC and weak <1024-bit RSA keys under DKIM', async () => {
    const weakRsa = generateKeyPairSync('rsa', { modulusLength: 512 })
    const weakTxt = `v=DKIM1; k=rsa; p=${weakRsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`
    const weakSigned = signed(message('alice@example.test'), [dkimKey('example.test', 'w1', pem(weakRsa.privateKey))])
    const k = kit({ ...zone, 'w1._domainkey.example.test': { TXT: [weakTxt] } }, all)
    const rWeak = await deliver(k, { ip: '192.0.2.1', from: 'alice@example.test', raw: weakSigned })
    assert.notEqual(rWeak.dataPost.findings.of('dkim')?.result, 'pass')

    const dupFrom =
      'From: <alice@example.test>\r\nFrom: <spoof@victim.test>\r\nTo: <x@dest.test>\r\nSubject: s\r\nDate: Sun, 29 Nov 2026 03:00:00 +0000\r\nMessage-ID: <m@x>\r\n\r\nHi\r\n'
    const rDup = await deliver(k, { ip: '192.0.2.1', from: 'alice@example.test', raw: signed(dupFrom) })
    assert.equal(rDup.dataPost.findings.of('dmarc')?.result, 'permerror')
  })

  it('enforces RFC 7208 SPF 10-lookup and 2-void-lookup limits', async () => {
    const loopZone: Record<string, { TXT?: string[]; A?: string[] }> = {
      'loop.test': { TXT: ['v=spf1 include:loop.test -all'] },
      'voids.test': { TXT: ['v=spf1 exists:v1.voids.test exists:v2.voids.test exists:v3.voids.test -all'] },
    }
    const k = kit(loopZone, [
      { definition: spfCheck, config: { main: { strict: true, min_bits: 1024, me: 'mx.test' } } },
    ])
    const rLoop = await deliver(k, { ip: '192.0.2.1', from: 'a@loop.test', raw: message('a@loop.test') })
    assert.equal((rLoop.mail as typeof rLoop.dataPost).findings.of('spf')?.mfrom, 'permerror')
    const rVoid = await deliver(k, { ip: '192.0.2.1', from: 'a@voids.test', raw: message('a@voids.test') })
    assert.equal((rVoid.mail as typeof rVoid.dataPost).findings.of('spf')?.mfrom, 'permerror')
  })
})
