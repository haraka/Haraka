import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, test } from 'node:test'
import { dkimKeyStoreRef, fileKeyStore, signMessage } from 'haraka/outbound'
import { createServer } from 'haraka-suite'
import { dkimVerify } from 'mailauth/lib/dkim/verify.js'
import {
  DkimKeyDirectory,
  DkimKeyError,
  type DkimKeyFile,
  dkimKeysRef,
  dkimRecordValue,
  nextSelector,
} from '../../src/onboard/index.ts'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-onboard-dkim-'))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))

const MESSAGE = Buffer.from(
  ['From: Alice <alice@example.test>', 'To: bob@remote.test', 'Subject: hi', '', 'Hello', ''].join('\r\n'),
)

/** Signs with what s-outbound's file key store reads, and verifies with mailauth against the records we publish. */
async function signAndVerify(dir: string, txt: Record<string, string>): Promise<string[]> {
  const keys = await fileKeyStore(dir, 0).keys('example.test')
  const sigs = signMessage(MESSAGE, keys)
  const signed = Buffer.concat([Buffer.from(sigs.map((s) => `DKIM-Signature:${s}\r\n`).join('')), MESSAGE])
  const resolver = async (name: string, type: string) => {
    const v = txt[name]
    if (type !== 'TXT' || !v) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' })
    return [[v]]
  }
  const r = await dkimVerify(signed, { resolver })
  return r.results.map((x) => `${x.selector}:${x.status.result}`)
}

describe('DKIM key directory', () => {
  let day = Date.UTC(2026, 10, 29)
  const dir = path.join(tmp, 'dkim')
  const keys = new DkimKeyDirectory(dir, () => day)

  test('the first key is active, in the signer’s layout, and its record verifies a real signature', async () => {
    const k = await keys.generate('Example.Test', 'rsa-sha256', 2048)
    assert.equal(k.state, 'active')
    assert.equal(k.selector, 'r20261129')
    assert.equal(k.bits, 2048)
    const file = path.join(dir, 'example.test', 'r20261129.pem')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    const txt = { 'r20261129._domainkey.example.test': dkimRecordValue(k.algorithm, k.publicKey) }
    assert.deepEqual(await signAndVerify(dir, txt), ['r20261129:pass'])
  })

  test('a domain in any form keeps its keys in the A-label directory, also under an IDN top-level domain', async () => {
    const idn = new DkimKeyDirectory(path.join(tmp, 'dkim-idn'), () => day)
    const k = await idn.generate('BÜCHER.example', 'ed25519-sha256')
    assert.equal(k.domain, 'xn--bcher-kva.example')
    assert.deepEqual(
      (await idn.list('xn--bcher-kva.example')).map((x) => x.selector),
      [k.selector],
    )
    assert.equal((await idn.generate('mail.example.xn--zckzah', 'ed25519-sha256')).domain, 'mail.example.xn--zckzah')
    await assert.rejects(idn.generate('xn--a.example'), (e: DkimKeyError) => e.code === 'invalid-domain')
  })

  test('keys generated at once for one domain get their own selectors, each matching its file', async () => {
    const other = new DkimKeyDirectory(path.join(tmp, 'dkim-concurrent'), () => day)
    const made = await Promise.all([1, 2, 3].map(() => other.generate('race.test', 'ed25519-sha256')))
    assert.equal(new Set(made.map((k) => k.selector)).size, 3)
    const listed = new Map((await other.list('race.test')).map((k) => [k.selector, k.publicKey]))
    for (const k of made) assert.equal(listed.get(k.selector), k.publicKey, k.selector)
    assert.deepEqual(
      made.map((k) => k.state),
      ['active', 'pending', 'pending'],
    )
  })

  test('rotation: the next key waits in pending/, activation retires the old one', async () => {
    day += 86_400_000 * 30
    const next = await keys.generate('example.test', 'rsa-sha256', 1024)
    assert.equal(next.state, 'pending')
    assert.equal(next.selector, 'r20261229')
    assert.equal(next.bits, 1024)
    assert.ok(fs.existsSync(path.join(dir, 'example.test', 'pending', 'r20261229.pem')))
    const before = await keys.list('example.test')
    assert.deepEqual(
      before.map((k) => `${k.selector}:${k.state}`),
      ['r20261129:active', 'r20261229:pending'],
    )
    // still signing with the old key only
    assert.equal((await fileKeyStore(dir, 0).keys('example.test')).length, 1)
    const after = await keys.activate('example.test', 'r20261229')
    assert.deepEqual(
      after.map((k) => `${k.selector}:${k.state}`),
      ['r20261229:active', 'r20261129:retired'],
    )
    const txt = { 'r20261229._domainkey.example.test': dkimRecordValue(next.algorithm, next.publicKey) }
    assert.deepEqual(await signAndVerify(dir, txt), ['r20261229:pass'])
    assert.deepEqual(await keys.activate('example.test', 'r20261229'), after)
  })

  test('RSA and Ed25519 sign side by side: activating a key retires only the active key of its algorithm', async () => {
    const ed = await keys.generate('example.test', 'ed25519-sha256')
    assert.equal(ed.state, 'pending')
    assert.equal(ed.selector, 'e20261229')
    assert.equal(ed.bits, undefined)
    const after = await keys.activate('example.test', 'e20261229')
    assert.deepEqual(
      after.map((k) => `${k.selector}:${k.state}`),
      ['e20261229:active', 'r20261229:active', 'r20261129:retired'],
    )
    const rsa = after.find((k) => k.selector === 'r20261229') as DkimKeyFile
    const txt = {
      'r20261229._domainkey.example.test': dkimRecordValue(rsa.algorithm, rsa.publicKey),
      'e20261229._domainkey.example.test': dkimRecordValue(ed.algorithm, ed.publicKey),
    }
    assert.deepEqual(await signAndVerify(dir, txt), ['r20261229:pass', 'e20261229:pass'])
  })

  test('a retired key can come back; active keys cannot be removed; pending and retired can', async () => {
    assert.deepEqual(
      (await keys.activate('example.test', 'r20261129')).map((k) => `${k.selector}:${k.state}`),
      ['e20261229:active', 'r20261129:active', 'r20261229:retired'],
    )
    await assert.rejects(keys.remove('example.test', 'r20261129'), (e: DkimKeyError) => e.code === 'key-active')
    const retired = (await keys.list('example.test')).find((k) => k.selector === 'r20261229')
    assert.equal(retired?.keepUntil, day + 7 * 86_400_000)
    assert.equal(retired?.createdAt, Date.UTC(2026, 11, 29), 'retirement keeps the creation time')
    await assert.rejects(keys.remove('example.test', 'r20261229'), (e: DkimKeyError) => e.code === 'key-retiring')
    day += 7 * 86_400_000
    await keys.remove('example.test', 'r20261229')
    assert.deepEqual(
      (await keys.list('example.test')).map((k) => k.selector),
      ['e20261229', 'r20261129'],
    )
    const pending = await keys.generate('example.test', 'rsa-sha256', 1024)
    assert.equal(pending.selector, 'r20270105')
    await keys.remove('example.test', pending.selector)
    await assert.rejects(keys.remove('example.test', 'nope'), (e: DkimKeyError) => e.code === 'not-found')
    await assert.rejects(keys.activate('example.test', 'nope'), (e: DkimKeyError) => e.code === 'not-found')
  })

  test('creation and retirement times do not depend on file times', async () => {
    let clock = Date.UTC(2031, 2, 1)
    const own = new DkimKeyDirectory(path.join(tmp, 'dkim-times'), () => clock)
    const first = await own.generate('times.test', 'ed25519-sha256')
    const next = await own.generate('times.test', 'ed25519-sha256')
    // setting an mtime before the birth time lowers the birth time on APFS
    const epoch = new Date(0)
    fs.utimesSync(path.join(tmp, 'dkim-times', 'times.test', `${first.selector}.pem`), epoch, epoch)
    clock += 86_400_000
    await own.activate('times.test', next.selector)
    const retired = (await own.list('times.test')).find((k) => k.selector === first.selector)
    assert.equal(retired?.createdAt, Date.UTC(2031, 2, 1))
    assert.equal(retired?.keepUntil, clock + 7 * 86_400_000)
  })

  test('a key without a record of its times falls back to its file times', async () => {
    const own = path.join(tmp, 'dkim-unrecorded')
    const donor = await new DkimKeyDirectory(path.join(tmp, 'dkim-donor'), () => day).generate('legacy.test')
    assert.ok(donor)
    fs.mkdirSync(path.join(own, 'legacy.test', 'retired'), { recursive: true })
    const file = path.join(own, 'legacy.test', 'retired', 'r20200101.pem')
    fs.copyFileSync(path.join(tmp, 'dkim-donor', 'legacy.test', `${donor.selector}.pem`), file)
    const retiredAt = new Date(Date.UTC(2020, 5, 1))
    fs.utimesSync(file, retiredAt, retiredAt)
    const [legacy] = await new DkimKeyDirectory(own, () => day).list('legacy.test')
    assert.equal(legacy?.keepUntil, retiredAt.getTime() + 7 * 86_400_000)
  })

  test('names that could escape the directory are refused', async () => {
    await assert.rejects(keys.list('../etc'), (e: DkimKeyError) => e.code === 'invalid-domain')
    await assert.rejects(keys.activate('example.test', '../x'), (e: DkimKeyError) => e.code === 'not-found')
    await assert.rejects(keys.generate('example..test'), DkimKeyError)
    assert.deepEqual(await keys.list('unknown.test'), [])
  })
})

test('the dkim-keys service: one key directory for the signers and onboard; a switch applies at once', async () => {
  const dir = path.join(tmp, 'service-keys')
  const server = await createServer({
    config: { services: ['dkim-keys'], me: 'mail.example.test', dkim_sign: { main: { keys_dir: dir } } },
    log: { sinks: [{ format: 'json', write: () => {} }] },
  })
  try {
    const keys = server.services.get(dkimKeysRef)
    assert.equal(server.services.get(dkimKeyStoreRef), keys)
    assert.equal(keys.dir, dir)
    const first = await keys.generate('example.test', 'rsa-sha256', 1024)
    assert.deepEqual(
      (await keys.keys('Example.Test')).map((k) => k.selector),
      [first.selector],
    )
    const next = await keys.generate('example.test', 'ed25519-sha256')
    await keys.activate('example.test', next.selector)
    assert.deepEqual(
      (await keys.keys('example.test')).map((k) => `${k.selector} ${k.algorithm}`),
      [`${first.selector} rsa-sha256`, `${next.selector} ed25519-sha256`],
    )
  } finally {
    await server.close()
  }
})

test('selectors are unique per day', () => {
  const now = Date.UTC(2027, 0, 2)
  assert.equal(nextSelector('rsa-sha256', now, new Set()), 'r20270102')
  assert.equal(nextSelector('rsa-sha256', now, new Set(['r20270102'])), 'r20270102b')
  const taken = new Set([
    'e20270102',
    ...Array.from({ length: 25 }, (_, i) => `e20270102${String.fromCharCode(98 + i)}`),
  ])
  assert.equal(nextSelector('ed25519-sha256', now, taken), 'e20270102b1')
})
