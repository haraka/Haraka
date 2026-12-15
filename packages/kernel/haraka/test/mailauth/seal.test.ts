import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { describe, it } from 'node:test'
import type { DnsResolver } from '#core'
import type { QueueItem } from '#queue'
import { dkimKey, memoryKeyStore, signMessage } from '#outbound'
import { authenticate } from 'mailauth'
import { zoneResolver, type Zone } from '../../../../../conformance/outbound/fake-dns.ts'
import { logger, makeItem } from '../../../suite/test/deliver/support/harness.ts'
import { createArcSealer } from '../../src/mailauth/index.ts'

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const author = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }) as string
const txt = (pair: { publicKey: KeyObject }) =>
  `v=DKIM1; k=rsa; p=${pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`

const zone: Zone = {
  'author.test': { TXT: ['v=spf1 ip4:192.0.2.1 -all'] },
  's1._domainkey.author.test': { TXT: [txt(author)] },
  '_dmarc.author.test': { TXT: ['v=DMARC1; p=reject'] },
  'arc._domainkey.forward.test': { TXT: [txt(rsa)] },
  'forward.test': { TXT: ['v=spf1 ip4:198.51.100.7 -all'] },
  'arc2._domainkey.second.test': { TXT: [txt(rsa)] },
}

// A message as the author's server sent it: DKIM-signed by author.test.
const authorMessage = () => {
  const raw = [
    'From: Boss <boss@author.test>',
    'To: support@forward.test',
    'Subject: Invoice',
    'Date: Tue, 10 Nov 2026 10:00:00 +0000',
    'Message-ID: <invoice-1@author.test>',
    '',
    'Please find the invoice attached.',
    '',
  ].join('\r\n')
  return `${signMessage(Buffer.from(raw), [dkimKey('author.test', 's1', pem(author.privateKey))])
    .map((s) => `DKIM-Signature:${s}\r\n`)
    .join('')}${raw}`
}

const body = (text: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(Buffer.from(text))
      c.close()
    },
  })

const hop = (domain: string, keys = memoryKeyStore([dkimKey(domain, 'arc', pem(rsa.privateKey))])) => {
  const dns = zoneResolver(zone)
  const { log, lines } = logger()
  const seal = createArcSealer({
    domain,
    keys: (d, signal) => keys.keys(d, signal),
    dns,
    me: `mx.${domain}`,
    log,
    timeoutMs: 500,
  })
  return { seal, dns, lines, log }
}

/** The item delivery forwards: the sender as it arrived; `ip` is the host the message came from (null: it originated here). */
const forwarded = (from: string, ip: string | null = '192.0.2.1'): QueueItem => {
  const item = makeItem(['far@remote.test'], { from })
  return { ...item, origin: { ...item.origin, remoteIp: ip } }
}

// How the next receiver sees the message.
const verifyArc = (text: string, resolver: DnsResolver = zoneResolver(zone)) =>
  authenticate(text, {
    ip: '192.0.2.25',
    helo: 'mx.receiver.test',
    sender: 'bounces@forward.test',
    mta: 'mx.receiver.test',
    resolver: async (name, type) => {
      const answer = await resolver.resolve(name, type as Parameters<DnsResolver['resolve']>[1])
      if (answer.nxdomain || answer.records.length === 0)
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
      return (type === 'TXT' ? answer.records.map((r) => [r]) : answer.records) as string[][]
    },
    disableBimi: true,
  })

describe('createArcSealer (the port of haraka-plugin-arc)', () => {
  it("seals with the domain's key: the ARC set on top, i=1 cv=none, recording SPF, DKIM and DMARC", async () => {
    const { seal, lines } = hop('forward.test')
    const raw = authorMessage()
    const block = await seal({ item: forwarded('boss@author.test'), body: body(raw) })
    assert.ok(block)
    assert.deepEqual(
      block
        .split('\r\n')
        .filter((l) => l && !/^[ \t]/.test(l))
        .map((l) => l.slice(0, l.indexOf(':'))),
      ['ARC-Seal', 'ARC-Message-Signature', 'ARC-Authentication-Results'],
    )
    assert.match(block, /^ARC-Seal: i=1; a=rsa-sha256; t=\d+; cv=none; d=forward\.test; s=arc;/)
    assert.ok(block.endsWith('\r\n'))
    assert.ok(
      lines.some((l) => /sealed i=1 cv=none d=forward\.test \(spf=pass dkim=pass dmarc=pass arc=none\)/.test(l)),
    )

    const { arc } = await verifyArc(`${block}${raw}`)
    assert.ok(arc)
    assert.equal(arc.status.result, 'pass')
    assert.equal(arc.i, 1)
    assert.ok(arc.signature)
    assert.equal(arc.signature.signingDomain, 'forward.test')
    const seen = arc.authenticationResults
    assert.ok(seen)
    assert.equal(seen.mta, 'mx.forward.test')
    assert.equal(seen.spf.result, 'pass')
    assert.equal(seen.spf.smtp.mailfrom, 'boss@author.test')
    assert.equal(seen.dkim[0]?.result, 'pass')
    assert.equal(seen.dmarc.result, 'pass')
    // the seal is real: a changed body breaks it
    const tampered = await verifyArc(`${block}${raw.replace('the invoice', 'the new invoice')}`)
    assert.equal((tampered.arc || undefined)?.status.result, 'fail')
  })

  it('with the message as received, records its checks and seals the changed message (a mailing list)', async () => {
    const { seal } = hop('forward.test')
    const raw = authorMessage()
    const changed = raw
      .replace('Subject: Invoice', 'Subject: [team] Invoice')
      .replace('From: Boss <boss@author.test>', 'From: Boss via Team <team@forward.test>')
    const sealChanged = await seal.changed({ item: forwarded('boss@author.test'), received: body(raw) })
    assert.ok(sealChanged)
    const block = await sealChanged(body(changed))
    assert.match(block as string, /^ARC-Seal: i=1; a=rsa-sha256; t=\d+; cv=none; d=forward\.test; s=arc;/)
    const { arc } = await verifyArc(`${block}${changed}`)
    assert.ok(arc)
    assert.equal(arc.status.result, 'pass')
    const seen = arc.authenticationResults
    assert.equal(seen?.dkim[0]?.result, 'pass')
    assert.equal(seen?.dmarc.result, 'pass')
    // each copy is signed as it goes out
    const other = changed.replace('[team]', '[crew]')
    const second = await sealChanged(body(other))
    assert.equal((await verifyArc(`${second}${other}`)).arc ? 'checked' : 'none', 'checked')
    assert.equal(((await verifyArc(`${second}${other}`)).arc || undefined)?.status.result, 'pass')
    assert.equal(((await verifyArc(`${block}${other}`)).arc || undefined)?.status.result, 'fail')
  })

  it('a changed message without a key, or whose checks time out, is not sealed', async () => {
    const noKey = hop('forward.test', memoryKeyStore([]))
    assert.equal(
      await noKey.seal.changed({ item: forwarded('boss@author.test'), received: body(authorMessage()) }),
      null,
    )
    const { log, lines } = logger()
    const slow = createArcSealer({
      domain: 'forward.test',
      keys: async () => [{ selector: 'arc', privateKey: pem(rsa.privateKey) }],
      dns: { resolve: () => new Promise(() => {}) } as unknown as DnsResolver,
      me: 'mx.forward.test',
      log,
      timeoutMs: 20,
    })
    assert.equal(await slow.changed({ item: forwarded('boss@author.test'), received: body(authorMessage()) }), null)
    assert.ok(lines.some((l) => /not sealed/.test(l)))
  })

  it('a second hop seals over the existing set: i=2 cv=pass', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const first = hop('forward.test')
    const raw = authorMessage()
    const set = (await first.seal({ item: forwarded('boss@author.test'), body: body(raw) })) as string
    // the next hop runs in a later second
    t.mock.timers.tick(1000)
    const sealed = `${set}${raw}`
    const second = hop('second.test', memoryKeyStore([dkimKey('second.test', 'arc2', pem(rsa.privateKey))]))
    const block = await second.seal({ item: forwarded('bounces@forward.test', '198.51.100.7'), body: body(sealed) })
    assert.match(block as string, /^ARC-Seal: i=2; a=rsa-sha256; t=\d+; cv=pass; d=second\.test;/)
    assert.ok(
      second.lines.some((l) => /sealed i=2 cv=pass d=second\.test \(spf=pass dkim=pass dmarc=pass arc=pass\)/.test(l)),
    )
    const { arc } = await verifyArc(`${block}${sealed}`)
    assert.ok(arc)
    assert.equal(arc.status.result, 'pass')
    assert.equal(arc.i, 2)
    assert.ok(arc.signature)
    assert.equal(arc.signature.signingDomain, 'second.test')
  })

  it('a broken chain is sealed once with cv=fail, then never again', async () => {
    const first = hop('forward.test')
    const raw = authorMessage()
    const sealedOnce = `${(await first.seal({ item: forwarded('boss@author.test'), body: body(raw) })) as string}${raw}`
    const second = hop('second.test', memoryKeyStore([dkimKey('second.test', 'arc2', pem(rsa.privateKey))]))
    const changed = sealedOnce.replace('the invoice', 'the new invoice')
    const block = await second.seal({ item: forwarded('bounces@forward.test'), body: body(changed) })
    assert.match(block as string, /cv=fail; d=second\.test;/)
    const third = hop('forward.test')
    assert.equal(await third.seal({ item: forwarded('bounces@second.test'), body: body(`${block}${changed}`) }), null)
    assert.ok(third.lines.some((l) => /not sealed: ARC chain fail/.test(l)))
  })

  it('an unsigned message that originated here seals with dkim=none (SPF has no client IP to check); what mailauth cannot sign goes on unsealed with its reason', async () => {
    const unsigned = 'From: Boss <boss@author.test>\r\nTo: x@y\r\nSubject: s\r\n\r\nhi\r\n'
    const local = hop('forward.test')
    assert.match(
      (await local.seal({ item: forwarded('boss@author.test', null), body: body(unsigned) })) as string,
      /^ARC-Seal: i=1; /,
    )
    assert.ok(
      local.lines.some((l) =>
        /sealed i=1 cv=none d=forward\.test \(spf=temperror dkim=none dmarc=fail arc=none\)/.test(l),
      ),
    )

    // no From header: mailauth builds no set
    const noFrom = hop('forward.test')
    assert.equal(
      await noFrom.seal({ item: forwarded('boss@author.test'), body: body('To: x@y\r\nSubject: s\r\n\r\nhi\r\n') }),
      null,
    )
    assert.ok(noFrom.lines.some((l) => /not sealed: Can not sign a message that has no From header/.test(l)))

    // a key mailauth cannot load: its error says so, and never the key
    const { log, lines } = logger()
    const badKey = createArcSealer({
      domain: 'forward.test',
      keys: async () => [{ selector: 'arc', privateKey: 'not a key' }],
      dns: zoneResolver(zone),
      me: 'mx.forward.test',
      log,
    })
    assert.equal(await badKey({ item: forwarded('boss@author.test'), body: body(authorMessage()) }), null)
    assert.ok(lines.some((l) => /not sealed: error:/.test(l)))
    assert.ok(!lines.some((l) => /not a key/.test(l)))
  })

  it('without a key for the domain, or when the keys cannot be read: null, logged, nothing thrown', async () => {
    const none = hop('forward.test', memoryKeyStore([]))
    assert.equal(await none.seal({ item: forwarded('boss@author.test'), body: body(authorMessage()) }), null)
    assert.ok(none.lines.some((l) => /not sealed: no DKIM key for forward\.test/.test(l)))

    const broken = createArcSealer({
      domain: 'forward.test',
      keys: async () => {
        throw new Error('keys dir vanished')
      },
      dns: zoneResolver(zone),
      me: 'mx.forward.test',
      log: logger().log,
    })
    assert.equal(await broken({ item: forwarded('boss@author.test'), body: body(authorMessage()) }), null)
  })

  it('DNS that never answers gives up after the timeout: unsealed, logged with the ids of the item', async () => {
    const { log, lines } = logger()
    const seal = createArcSealer({
      domain: 'forward.test',
      keys: memoryKeyStore([dkimKey('forward.test', 'arc', pem(rsa.privateKey))]).keys,
      dns: { resolve: () => new Promise<never>(() => {}) } as unknown as DnsResolver,
      me: 'mx.forward.test',
      log,
      timeoutMs: 40,
    })
    const item = forwarded('boss@author.test')
    const started = Date.now()
    assert.equal(await seal({ item, body: body(authorMessage()) }), null)
    assert.ok(Date.now() - started < 2000)
    const line = lines.find((l) => /timed out after 40 ms/.test(l)) as string
    assert.match(line, /"queue_id":"Q\d+"/)
    assert.match(line, /"txn_id":"S\d+\.1"/)
  })

  it('the timeout also cancels the DNS lookups the check was waiting on', async () => {
    const signals: (AbortSignal | undefined)[] = []
    const never = (_name: string, _type: string, signal?: AbortSignal) => {
      signals.push(signal)
      return new Promise<never>(() => {})
    }
    const seal = createArcSealer({
      domain: 'forward.test',
      keys: memoryKeyStore([dkimKey('forward.test', 'arc', pem(rsa.privateKey))]).keys,
      dns: { resolve: never } as unknown as DnsResolver,
      me: 'mx.forward.test',
      log: logger().log,
      timeoutMs: 20,
    })
    assert.equal(await seal({ item: forwarded('boss@author.test'), body: body(authorMessage()) }), null)
    assert.ok(signals.length > 0)
    assert.ok(signals.every((s) => s?.aborted))
    signals.length = 0
    const signal = new AbortController().signal
    const changed = await seal.changed({ item: forwarded('boss@author.test'), received: body(authorMessage()), signal })
    assert.equal(changed, null)
    assert.ok(signals.length > 0)
    assert.ok(signals.every((s) => s?.aborted))
  })

  it('a non-ARC header value that is not ASCII (an SMTPUTF8 sender) is not sealed', async () => {
    const { seal, lines } = hop('forward.test')
    const block = await seal({ item: forwarded('bøss@author.test'), body: body(authorMessage()) })
    assert.equal(block, null)
    assert.ok(lines.some((l) => /not sealed: non-ASCII text in the ARC headers/.test(l)))
  })

  it('an Ed25519 key, given as a PEM string, seals as ed25519-sha256', async () => {
    const ed = generateKeyPairSync('ed25519')
    const { log } = logger()
    const { seal } = {
      seal: createArcSealer({
        domain: 'forward.test',
        keys: async () => [{ selector: 'arc', privateKey: pem(ed.privateKey) }],
        dns: zoneResolver(zone),
        me: 'mx.forward.test',
        log,
      }),
    }
    const zoneEd: Zone = {
      ...zone,
      'arc._domainkey.forward.test': {
        TXT: [
          `v=DKIM1; k=ed25519; p=${ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}`,
        ],
      },
    }
    const raw = authorMessage()
    const block = await seal({ item: forwarded('boss@author.test'), body: body(raw) })
    assert.match(block as string, /^ARC-Seal: i=1; a=ed25519-sha256;/)
    const verified = await verifyArc(`${block}${raw}`, zoneResolver(zoneEd))
    assert.equal((verified.arc || undefined)?.status.result, 'pass')
  })
})
