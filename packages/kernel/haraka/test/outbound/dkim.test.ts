import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import diagnostics_channel from 'node:diagnostics_channel'
import { after, describe, it } from 'node:test'
import { defineNote, type HookTable, type MessageBody, transactionContext } from '#core'
import type { SmtpHooks } from 'haraka'
import { createTestKernel, type TestKernel } from '@haraka/testing'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import {
  BodyCanonicalizer,
  dkimKey,
  dkimKeyStoreRef,
  dkimSignPlugin,
  envelopeAddress,
  fileKeyStore,
  memoryKeyStore,
  relaxedHeader,
  selectHeaders,
  signAuthored,
  signMessage,
  withSignatures,
} from '../../src/outbound/index.ts'
import { v3KeyStore } from '../../src/mailauth/index.ts'
import { messageBody } from './support/message.ts'

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ed = generateKeyPairSync('ed25519')
const pem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }) as string
const rsaKey = dkimKey('example.test', 'r2026', pem(rsa.privateKey))
const edKey = dkimKey('Example.Test', 'e2026', pem(ed.privateKey))

/** DNS TXT for the public keys, as mailauth's resolver asks for them. */
const txt: Record<string, string> = {
  'r2026._domainkey.example.test': `v=DKIM1; k=rsa; p=${rsa.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`,
  // RFC 8463 §4.2: the raw 32-byte public key
  'e2026._domainkey.example.test': `v=DKIM1; k=ed25519; p=${ed.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}`,
}
const resolver = async (name: string, type: string) => {
  const v = txt[name]
  if (type !== 'TXT' || !v) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
  return [[v]]
}

const MESSAGE = [
  'From: Alice <alice@example.test>',
  'To: bob@remote.test',
  'Subject: a folded',
  '  subject\t line',
  'Date: Sun, 29 Nov 2026 02:00:00 +0000',
  'Message-ID: <x1@example.test>',
  'X-Unsigned: yes',
  '',
  'Hello  there \t',
  '',
  '.dot line',
  '',
  '',
].join('\r\n')

async function verify(message: Buffer) {
  const r = await dkimVerify(message, { resolver })
  return r.results.map((x) => `${x.selector}:${x.status.result}`)
}

describe('DKIM signing (RFC 6376, RFC 8463), verified by mailauth', () => {
  for (const canon of ['relaxed/relaxed', 'simple/simple', 'relaxed/simple', 'simple/relaxed'] as const) {
    it(`RSA and Ed25519 signatures verify with ${canon}`, async () => {
      const [hc, bc] = canon.split('/') as ['relaxed' | 'simple', 'relaxed' | 'simple']
      const msg = Buffer.from(MESSAGE)
      const sigs = signMessage(msg, [rsaKey, edKey], { headerCanon: hc, bodyCanon: bc, expireSeconds: 3600 })
      const signed = Buffer.concat([Buffer.from(sigs.map((s) => `DKIM-Signature:${s}\r\n`).join('')), msg])
      assert.deepEqual(await verify(signed), ['r2026:pass', 'e2026:pass'])
      assert.match(sigs[0] as string, /a=rsa-sha256;/)
      assert.match(sigs[1] as string, /a=ed25519-sha256;/)
      assert.match(sigs[0] as string, /x=\d+;/)
    })
  }

  it('oversigning makes an added From break the signature', async () => {
    const msg = Buffer.from(MESSAGE)
    const [sig] = signMessage(msg, [rsaKey])
    assert.match(sig as string, /h=from:subject:date:message-id:to:from:subject:to:cc:reply-to:date;/)
    const tampered = Buffer.concat([Buffer.from(`DKIM-Signature:${sig}\r\nFrom: mallory@evil.test\r\n`), msg])
    assert.deepEqual(await verify(tampered), ['r2026:fail'])
  })

  it('a changed body fails the body hash', async () => {
    const msg = Buffer.from(MESSAGE)
    const [sig] = signMessage(msg, [rsaKey])
    const changed = Buffer.from(`DKIM-Signature:${sig}\r\n${MESSAGE.replace('Hello', 'Bye')}`)
    assert.deepEqual(await verify(changed), ['r2026:neutral'])
  })

  it('refuses key types DKIM has no algorithm for', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    assert.throws(() => dkimKey('x.test', 's', pem(ec.privateKey)), /unsupported key type ec/)
    assert.equal(dkimKey('x.test', 's', Buffer.from(pem(rsa.privateKey))).algorithm, 'rsa-sha256')
  })
})

describe('canonicalization', () => {
  const canon = (c: 'simple' | 'relaxed', chunks: string[]) => {
    const b = new BodyCanonicalizer(c)
    const out = chunks.map((x) => Buffer.from(b.update(Buffer.from(x))).toString())
    return out.join('') + Buffer.from(b.final()).toString()
  }

  it('matches RFC 6376 §3.4.5', () => {
    assert.equal(relaxedHeader('A', ' X\r\n'), 'a:X\r\n')
    assert.equal(relaxedHeader('B ', ' Y\t\r\n\tZ  '), 'b:Y Z\r\n')
    const body = ' C \r\nD \t E\r\n\r\n\r\n'
    assert.equal(canon('relaxed', [body]), ' C\r\nD E\r\n')
    assert.equal(canon('simple', [body]), ' C \r\nD \t E\r\n')
  })

  it('handles empty bodies, a missing final CRLF, bare LF and CR split across chunks', () => {
    assert.equal(canon('simple', ['']), '\r\n')
    assert.equal(canon('relaxed', ['']), '')
    assert.equal(canon('simple', ['\r\n\r\n']), '\r\n')
    assert.equal(canon('simple', ['abc']), 'abc\r\n')
    assert.equal(canon('simple', ['a\r', '\nb\n']), 'a\r\nb\r\n')
    assert.equal(canon('simple', ['a\rb\r']), 'a\rb\r\r\n')
    assert.equal(canon('simple', ['a\r', 'b']), 'a\rb\r\n')
    assert.equal(canon('relaxed', ['x\r\n\r\ny\r\n']), 'x\r\n\r\ny\r\n')
  })

  it('passes a line on before its end, holding back only trailing white space', () => {
    const simple = new BodyCanonicalizer('simple')
    assert.equal(Buffer.from(simple.update(Buffer.from('\r\nabc '))).toString(), '\r\nabc ')
    const relaxed = new BodyCanonicalizer('relaxed')
    assert.equal(Buffer.from(relaxed.update(Buffer.from(' a \t b  '))).toString(), ' a b')
    assert.equal(Buffer.from(relaxed.update(Buffer.from('\tc\r\n'))).toString(), ' c\r\n')
  })

  it('selects repeated headers bottom-up', () => {
    const fields = [
      { name: 'Received', raw: ' 1' },
      { name: 'From', raw: ' a' },
      { name: 'Received', raw: ' 2' },
    ]
    const { h, picked } = selectHeaders(fields, ['received', 'from', 'to'], ['from', 'x'])
    assert.deepEqual(h, ['received', 'received', 'from', 'from'])
    assert.deepEqual(
      picked.map((p) => p.raw),
      [' 2', ' 1', ' a'],
    )
  })
})

describe('dkim_sign plugin (queue_outbound)', () => {
  const dirs: string[] = []
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
  })

  function kit(
    plugin: ReturnType<typeof dkimSignPlugin>,
    config: object = {},
    services: { ref: never; impl: unknown }[] = [],
  ) {
    const k: TestKernel<SmtpHooks<MessageBody>> = createTestKernel<SmtpHooks<MessageBody>>({
      hooks: {
        queue_outbound: { kind: 'provide', context: transactionContext((t) => k.sessionOf(t)) },
      } as unknown as HookTable<SmtpHooks<MessageBody>>,
      plugins: [{ definition: plugin, config: { main: { ...defaults, ...config } } }],
      services,
    })
    return k
  }
  const defaults = {
    canonicalization: 'relaxed/relaxed',
    headers: ['from', 'to', 'subject', 'date', 'message-id'],
    oversign: ['from'],
    expire: 0,
    keys_dir: 'dkim',
  }

  async function run(k: ReturnType<typeof kit>, raw: string, from = 'bounce@example.test') {
    const session = k.session({ relaying: true })
    const txn = k.transaction(session)
    const body = messageBody(raw)
    Object.assign(txn, { body, headers: body.headers, mailFrom: envelopeAddress(from) })
    await k.kernel.provide('queue_outbound', txn)
    return { txn, body }
  }

  it('signs with every key of the From domain while the body streams', async () => {
    const k = kit(dkimSignPlugin({ store: memoryKeyStore([rsaKey, edKey]) }))
    const { txn, body } = await run(k, MESSAGE)
    assert.deepEqual(await verify(body.serialize()), ['r2026:pass', 'e2026:pass'])
    assert.deepEqual(txn.results.get('dkim_sign')?.pass, [
      'r2026._domainkey.example.test rsa-sha256',
      'e2026._domainkey.example.test ed25519-sha256',
    ])
  })

  it('skips a transaction whose notes.dkim_signed is set, as the v3 signer does', async () => {
    const k = kit(dkimSignPlugin({ store: memoryKeyStore([rsaKey]) }))
    const session = k.session({ relaying: true })
    const txn = k.transaction(session)
    const body = messageBody(MESSAGE)
    Object.assign(txn, { body, headers: body.headers, mailFrom: envelopeAddress('bounce@example.test') })
    txn.notes.set(defineNote<boolean>('dkim_signed', 'transaction'), true)
    await k.kernel.provide('queue_outbound', txn)
    assert.deepEqual(txn.results.get('dkim_sign')?.skip, ['already signed'])
    assert.doesNotMatch(body.serialize().toString(), /^DKIM-Signature:/m)
  })

  it('falls back to the envelope sender domain, and skips without a key', async () => {
    const k = kit(dkimSignPlugin({ store: memoryKeyStore([rsaKey]) }), {
      canonicalization: 'simple/simple',
      expire: 600_000,
    })
    const other = MESSAGE.replace('alice@example.test', 'alice@other.test')
    const { body } = await run(k, other)
    assert.deepEqual(await verify(body.serialize()), ['r2026:pass'])
    const { txn } = await run(k, other, 'x@nokey.test')
    assert.deepEqual(txn.results.get('dkim_sign')?.skip, ['no key for the sender domain'])
    const empty = k.transaction(k.session())
    await k.kernel.provide('queue_outbound', empty)
  })

  it('publishes what it signed, or that it had no key, under the transaction', async () => {
    const seen: Record<string, unknown>[] = []
    const collect = (m: unknown) => void seen.push(m as Record<string, unknown>)
    diagnostics_channel.subscribe('haraka:dkim:sign', collect)
    const ids: { session: string; txn: string }[] = []
    try {
      const k = kit(dkimSignPlugin({ store: memoryKeyStore([rsaKey, edKey]) }))
      const messages = [
        [MESSAGE, 'bounce@example.test'],
        [MESSAGE.replace('example.test', 'nokey.test'), 'x@nokey.test'],
      ] as const
      for (const [message, from] of messages) {
        const session = k.session({ relaying: true })
        const txn = k.transaction(session)
        ids.push({ session: session.id, txn: txn.id })
        const body = messageBody(message)
        Object.assign(txn, { body, headers: body.headers, mailFrom: envelopeAddress(from) })
        await k.kernel.provide('queue_outbound', txn)
      }
    } finally {
      diagnostics_channel.unsubscribe('haraka:dkim:sign', collect)
    }
    assert.deepEqual(seen, [
      { session: ids[0]?.session, txn: ids[0]?.txn, result: 'signed', algorithms: ['rsa-sha256', 'ed25519-sha256'] },
      { session: ids[1]?.session, txn: ids[1]?.txn, result: 'no-key', algorithms: [] },
    ])
  })

  it('reads keys from the key store service, or from files', async () => {
    const k = kit(dkimSignPlugin(), {}, [{ ref: dkimKeyStoreRef as never, impl: memoryKeyStore([edKey]) }])
    const { body } = await run(k, MESSAGE)
    assert.deepEqual(await verify(body.serialize()), ['e2026:pass'])

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-outbound-dkim-'))
    dirs.push(dir)
    fs.mkdirSync(path.join(dir, 'dkim', 'example.test'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'dkim', 'example.test', 'e2026.pem'), pem(ed.privateKey))
    fs.writeFileSync(path.join(dir, 'dkim', 'example.test', 'r2026.pem'), pem(rsa.privateKey))
    fs.writeFileSync(path.join(dir, 'dkim', 'example.test', 'README'), 'not a key')
    const k2 = kit(dkimSignPlugin({ configDir: dir }))
    const { body: b2 } = await run(k2, MESSAGE)
    assert.deepEqual(await verify(b2.serialize()), ['r2026:pass', 'e2026:pass'])
    const store = fileKeyStore(path.join(dir, 'dkim'))
    assert.equal((await store.keys('EXAMPLE.test')).length, 2)
    assert.equal((await store.keys('example.test')).length, 2)
    assert.deepEqual(await store.keys('../etc'), [])
    assert.deepEqual(await store.keys('missing.test'), [])
    const one = fileKeyStore(path.join(dir, 'dkim'), 60_000, 1)
    assert.equal((await one.keys('example.test')).length, 2)
    // the plugin's file store caches: the next message reads no directory
    fs.rmSync(path.join(dir, 'dkim', 'example.test'), { recursive: true })
    const { body: b3 } = await run(k2, MESSAGE)
    assert.deepEqual(await verify(b3.serialize()), ['r2026:pass', 'e2026:pass'])
    // a store holds at most maxDomains: another domain pushes the first out, which is read again
    assert.equal((await one.keys('example.test')).length, 2)
    fs.mkdirSync(path.join(dir, 'dkim', 'other.test'))
    fs.writeFileSync(path.join(dir, 'dkim', 'other.test', 'e2026.pem'), pem(ed.privateKey))
    assert.equal((await one.keys('other.test')).length, 1)
    assert.equal((await one.keys('example.test')).length, 0)
    // a domain without keys is not kept: its first key counts at once
    assert.deepEqual(await store.keys('later.test'), [])
    fs.mkdirSync(path.join(dir, 'dkim', 'later.test'))
    fs.writeFileSync(path.join(dir, 'dkim', 'later.test', 'e2026.pem'), pem(ed.privateKey))
    assert.equal((await store.keys('later.test')).length, 1)
  })
})

describe("haraka-plugin-dkim 1.x's key layout (v3KeyStore)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-dkim-v3keys-'))
  after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const sign = { enabled: true, selector: 'default', domain: 'fallback.test', headers: [] }
  const found = async (store: ReturnType<typeof v3KeyStore>, domain: string) =>
    (await store.keys(domain)).map((k) => `${k.selector}._domainkey.${k.domain}`)

  it('takes a key dir without a selector as no key, then the default key; never a TLD dir or a bad name', async () => {
    fs.mkdirSync(path.join(dir, 'dkim', 'half.test'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'dkim', 'half.test', 'private'), pem(rsa.privateKey))
    fs.mkdirSync(path.join(dir, 'dkim', 'test'))
    fs.writeFileSync(path.join(dir, 'dkim', 'test', 'private'), pem(rsa.privateKey))
    fs.writeFileSync(path.join(dir, 'dkim', 'test', 'selector'), 'tld')
    const store = v3KeyStore(dir, sign)
    assert.deepEqual(await found(store, 'a.half.test'), [])
    assert.deepEqual(await found(store, 'x/../y'), [])
    fs.writeFileSync(path.join(dir, 'dkim.private.key'), pem(rsa.privateKey))
    assert.deepEqual(await found(store, 'Half.Test'), ['default._domainkey.fallback.test'])
    assert.deepEqual(await found(v3KeyStore(dir, { ...sign, domain: null }), 'half.test'), [])
  })
})

describe('signAuthored (mail a user wrote outside SMTP)', () => {
  const store = memoryKeyStore([rsaKey, edKey])

  it('signs for the From domain with each of its keys, once', async () => {
    const first = await signAuthored(Buffer.from(MESSAGE), store)
    assert.deepEqual([first.domain, first.signed], ['example.test', true])
    assert.deepEqual(await verify(Buffer.from(first.message)), ['r2026:pass', 'e2026:pass'])
    const again = await signAuthored(first.message, store)
    assert.deepEqual([again.signed, again.message], [false, first.message])
  })

  it('reads a folded From with a comment, and signs nothing without a From domain or its keys', async () => {
    const folded = MESSAGE.replace('From: Alice <alice@example.test>', 'From: Alice\r\n <alice@EXAMPLE.test> (me)')
    assert.equal((await signAuthored(Buffer.from(folded), store)).domain, 'example.test')
    const other = await signAuthored(Buffer.from(MESSAGE.replace('example.test>', 'other.test>')), store)
    assert.deepEqual([other.domain, other.signed], ['other.test', false])
    const none = await signAuthored(Buffer.from(MESSAGE.replace(/^From: [^\r]*\r\n/, '')), store)
    assert.deepEqual([none.domain, none.signed], [null, false])
  })

  it('withSignatures takes a folded, upper-case d= of the same domain as signed already', () => {
    const signed = Buffer.from(`DKIM-Signature: v=1; a=rsa-sha256;\r\n d = Example.Test; s=x; b=\r\n${MESSAGE}`)
    assert.equal(withSignatures(signed, [rsaKey]), signed)
    assert.equal(withSignatures(signed, []), signed)
  })
})
