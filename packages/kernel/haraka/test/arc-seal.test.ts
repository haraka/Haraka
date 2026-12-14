import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { directoryServiceRef } from 'haraka-suite/auth'
import { dnsServiceRef, type MessageBody } from '#core'
import { verifyArc } from '#mailauth'
import { dkimKey, dkimKeyStoreRef, memoryKeyStore, signMessage } from '#outbound'
import { waitFor } from '@haraka/testing'
import { memoryDirectory } from '../../suite/test/deliver/support/directory.ts'
import { memoryQueue } from '../../suite/test/deliver/support/memory-queue.ts'
import { zoneResolver, type Zone } from '../../../../conformance/outbound/fake-dns.ts'
import { Client, start } from './support.ts'

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }) // local.test's DKIM key, which seals
const author = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = (k: KeyObject) => k.export({ type: 'pkcs8', format: 'pem' }) as string
const txt = (pair: { publicKey: KeyObject }) =>
  `v=DKIM1; k=rsa; p=${pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')}`
const zone: Zone = {
  'author.test': { TXT: ['v=spf1 ip4:127.0.0.1 -all'] },
  's1._domainkey.author.test': { TXT: [txt(author)] },
  '_dmarc.author.test': { TXT: ['v=DMARC1; p=reject'] },
  'mx1._domainkey.local.test': { TXT: [txt(rsa)] },
}

// A message as the author's server sent it: DKIM-signed by author.test.
const signed = () => {
  const raw = 'From: Boss <boss@author.test>\r\nTo: team@local.test\r\nSubject: hello\r\n\r\nbody\r\n'
  return `${signMessage(Buffer.from(raw), [dkimKey('author.test', 's1', pem(author.privateKey))])
    .map((s) => `DKIM-Signature:${s}\r\n`)
    .join('')}${raw}`
}

const directory = () =>
  memoryDirectory({
    principals: [{ name: 'alice', emails: ['alice@local.test'] }],
    aliases: { 'team@local.test': ['alice@local.test', 'far@remote.test'] },
    domains: [{ name: 'local.test' }],
  })

async function boot(arc: Record<string, unknown> | undefined, dkimSign?: Record<string, unknown>, keyStore = true) {
  const queue = memoryQueue()
  const dns = zoneResolver(zone)
  const s = await start(
    {
      // lists forwards too: it seals with the same sealer
      services: ['store', 'smtp', 'deliver', 'lists'],
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      ...(arc && { arc }),
      ...(dkimSign && { dkim_sign: dkimSign }),
    },
    {
      queue,
      services: [
        { ref: directoryServiceRef, impl: directory() },
        { ref: dnsServiceRef, impl: dns },
        ...(keyStore
          ? [{ ref: dkimKeyStoreRef, impl: memoryKeyStore([dkimKey('local.test', 'mx1', pem(rsa.privateKey))]) }]
          : []),
      ],
    },
  )
  const c = await Client.connect(s.port)
  await c.read()
  await c.send('EHLO mx.author.test')
  await c.send('MAIL FROM:<boss@author.test>')
  assert.match(await c.send('RCPT TO:<team@local.test>'), /^250 /)
  await c.send('DATA')
  c.write(`${signed()}.\r\n`)
  assert.match(await c.read(), /^250 /)
  c.close()
  const forwarded = await waitFor(async () => {
    const item = (await queue.list({ class: 'remote' }, { limit: 10 })).items[0]
    return item && Buffer.from(await new Response(await queue.body(item.id)).arrayBuffer())
  }, 'the forwarded copy in the queue')
  return { ...s, forwarded, dns }
}

describe('ARC sealing of what the server forwards (arc.ini [seal])', () => {
  it("seals an alias forward with the domain's DKIM key, recording the arrival SPF, DKIM and DMARC; mailauth verifies it", async () => {
    const s = await boot({ seal: { domain: 'local.test' } })
    try {
      const text = s.forwarded.toString('latin1')
      assert.match(text, /^ARC-Seal: i=1; a=rsa-sha256; t=\d+; cv=none; d=local\.test; s=mx1;/)
      assert.match(text, /\r\nARC-Authentication-Results: i=1; mx\.test;\r\n dkim=pass header\.i=@author\.test/)
      assert.match(text, /\r\n spf=pass[^\r]*smtp\.mailfrom=boss@author\.test /)
      assert.match(text, /\r\n dmarc=pass /)
      assert.match(text, /\r\nReceived: /, 'the message itself follows the set')
      const arc = await verifyArc({}, bodyOf(s.forwarded), '192.0.2.25', {
        dns: s.dns,
        strict: false,
        minBitLength: 1024,
      })
      assert.ok(arc)
      assert.equal(arc.status.result, 'pass')
      assert.equal(arc.i, 1)
      assert.ok(arc.signature)
      assert.equal(arc.signature.signingDomain, 'local.test')
      const seen = arc.authenticationResults
      assert.ok(seen)
      assert.equal(seen.spf.result, 'pass')
      assert.equal(seen.dmarc.result, 'pass')
      assert.equal(s.log.text().split('ARC sealing of forwarded mail as local.test').length, 2, 'logged once')
      const sealed = s.log.records.find((r) => r.msg.startsWith('sealed '))
      assert.equal(sealed?.msg, 'sealed i=1 cv=none d=local.test (spf=pass dkim=pass dmarc=pass arc=none)')
      assert.equal(sealed?.origin, 'arc')
      assert.equal(typeof sealed?.queue_id, 'string')
    } finally {
      await s.stop()
    }
  })

  it('takes the key from dkim_sign.ini keys_dir when no key store is registered, with its own authserv-id', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'haraka-v4-arc-seal-'))
    try {
      mkdirSync(path.join(dir, 'local.test'))
      writeFileSync(path.join(dir, 'local.test', 'mx1.pem'), pem(rsa.privateKey))
      const s = await boot(
        { seal: { domain: 'local.test', authserv_id: 'mx.sealing.test' } },
        { main: { keys_dir: dir } },
        false,
      )
      try {
        assert.match(s.forwarded.toString('latin1'), /\r\nARC-Authentication-Results: i=1; mx\.sealing\.test;\r\n/)
      } finally {
        await s.stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('[seal] enabled=false, or no domain, seals nothing and says why at boot', async () => {
    const off = await boot({ seal: { domain: 'local.test', enabled: false } })
    try {
      assert.doesNotMatch(off.forwarded.toString('latin1'), /^ARC-/m)
      assert.doesNotMatch(off.log.text(), /ARC sealing/)
    } finally {
      await off.stop()
    }
    const noDomain = await boot({ seal: {} })
    try {
      assert.doesNotMatch(noDomain.forwarded.toString('latin1'), /^ARC-/m)
      assert.ok(noDomain.log.text().includes('ARC sealing is off: arc.ini [seal] has no domain'))
    } finally {
      await noDomain.stop()
    }
  })

  it('without arc.ini [seal] the forwarded copy goes out as it came', async () => {
    const s = await boot(undefined)
    try {
      const text = s.forwarded.toString('latin1')
      assert.doesNotMatch(text, /^ARC-/m)
      assert.match(text, /^Received: /)
    } finally {
      await s.stop()
    }
  })
})

/** The core `MessageBody` shape `verifyArc` reads: the message as it goes out. */
function bodyOf(bytes: Buffer): MessageBody {
  return {
    size: bytes.length,
    stream: () =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes)
          c.close()
        },
      }),
  } as unknown as MessageBody
}
