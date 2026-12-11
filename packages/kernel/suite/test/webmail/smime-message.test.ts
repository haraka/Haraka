import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { binary, bytesOf, parseEntity, readable, toBase64 } from '../../src/webmail/smime/mime.ts'
import { open, seal } from '../../src/webmail/smime/message.ts'
import { readP12 } from '../../src/webmail/smime/p12.ts'
import { makeCa, makeUser, OPENSSL, type TestCa, type TestUser } from './support/pki.ts'

/** Interop with OpenSSL: what the webmail seals, `openssl smime` verifies and decrypts, and the other way round. */

let dir = ''
let root: TestCa
let inter: TestCa
let alice: TestUser
let bob: TestUser
before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'webmail-smime-'))
  root = await makeCa()
  inter = await makeCa('Test S/MIME Intermediate', root)
  alice = await makeUser(inter, 'alice@example.test')
  bob = await makeUser(inter, 'bob@example.test')
  for (const [name, text] of [
    ['root.pem', root.pem],
    ['inter.pem', inter.pem],
    ['alice.pem', alice.certPem],
    ['alice.key', alice.keyPem],
    ['bob.pem', bob.certPem],
    ['bob.key', bob.keyPem],
  ] as const)
    writeFileSync(file(name), text)
})
after(() => {
  rmSync(dir, { recursive: true, force: true })
})

const file = (name: string) => path.join(dir, name)

function openssl(args: readonly string[], input?: Uint8Array): { ok: boolean; out: Uint8Array; err: string } {
  const r = spawnSync(OPENSSL, args, { input })
  return { ok: r.status === 0, out: new Uint8Array(r.stdout ?? []), err: String(r.stderr ?? '') }
}

const MESSAGE = bytesOf(
  [
    'From: Alice <alice@example.test>',
    'To: bob@example.test',
    'Bcc: carol@example.test',
    'Subject: Lunch',
    'Date: Tue, 08 Dec 2026 12:00:00 +0000',
    'Message-ID: <lunch@example.test>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="b1"',
    '',
    '--b1',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Lunch costs 10 =E2=82=AC.',
    '--b1',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: 7bit',
    '',
    '<p>Lunch costs 10 &euro;.</p>',
    '--b1--',
    '',
  ].join('\r\n'),
)

const signer = () => ({ cert: alice.cert, chain: [inter.cert], key: alice.key })
const bobOpens = (raw: Uint8Array, from = ['alice@example.test']) =>
  open(raw, { anchors: [root.cert], at: new Date(), from, mine: [{ cert: bob.cert, key: bob.key }] })

test('signed: headers stay outside, openssl smime verifies it against the root', async () => {
  const raw = await seal(MESSAGE, { sign: signer() })
  const text = binary(raw)
  assert.match(
    text,
    /^From: Alice[\s\S]*Bcc: carol[\s\S]*MIME-Version: 1\.0\r\nContent-Type: multipart\/signed; protocol="application\/pkcs7-signature"; micalg=sha-256;/,
  )
  assert.equal(text.match(/MIME-Version/g)?.length, 1)
  writeFileSync(file('signed.eml'), raw)
  const r = openssl(['smime', '-verify', '-in', file('signed.eml'), '-CAfile', file('root.pem')])
  assert.equal(r.ok, true, r.err)
  assert.match(binary(r.out), /multipart\/alternative[\s\S]*Lunch costs/)
  const opened = await bobOpens(raw)
  assert.equal(opened.signatures[0]?.status, 'valid', opened.signatures[0]?.reason ?? '')
  assert.equal(opened.content, null)
  assert.equal(opened.encrypted, false)
})

test('signed and encrypted: openssl decrypts with bob’s key, then verifies alice’s signature', async () => {
  const raw = await seal(MESSAGE, { sign: signer(), encryptTo: [bob.cert, alice.cert] })
  assert.doesNotMatch(binary(raw), /Lunch costs/)
  writeFileSync(file('sealed.eml'), raw)
  const d = openssl([
    'smime',
    '-decrypt',
    '-in',
    file('sealed.eml'),
    '-recip',
    file('bob.pem'),
    '-inkey',
    file('bob.key'),
  ])
  assert.equal(d.ok, true, d.err)
  writeFileSync(file('inner.eml'), d.out)
  const v = openssl(['smime', '-verify', '-in', file('inner.eml'), '-CAfile', file('root.pem')])
  assert.equal(v.ok, true, v.err)
  const opened = await bobOpens(raw)
  assert.equal(opened.encrypted, true)
  assert.equal(opened.signatures[0]?.status, 'valid')
  const shown = readable(parseEntity(opened.content as Uint8Array))
  assert.equal(shown.text, 'Lunch costs 10 €.')
  assert.equal(shown.html, '<p>Lunch costs 10 &euro;.</p>')
})

test('locked key: open says so and decrypts nothing', async () => {
  const raw = await seal(MESSAGE, { encryptTo: [bob.cert] })
  const opened = await open(raw, { anchors: [], at: new Date(), from: [], mine: null })
  assert.deepEqual([opened.locked, opened.encrypted, opened.content], [true, true, null])
})

test('openssl signs (detached and opaque): the webmail verifies; a tampered copy fails', async () => {
  writeFileSync(file('plain.eml'), 'Content-Type: text/plain\r\n\r\nFrom openssl\r\n')
  const base = [
    'smime',
    '-sign',
    '-in',
    file('plain.eml'),
    '-signer',
    file('bob.pem'),
    '-inkey',
    file('bob.key'),
    '-certfile',
    file('inter.pem'),
  ]
  const headers = 'From: bob@example.test\r\nTo: alice@example.test\r\nSubject: s\r\n'
  const detached = openssl([...base, '-crlfeol'])
  assert.equal(detached.ok, true, detached.err)
  const raw = bytesOf(headers + binary(detached.out))
  const ok = await bobOpens(raw, ['bob@example.test'])
  assert.equal(ok.signatures[0]?.status, 'valid', ok.signatures[0]?.reason ?? '')
  const tampered = await bobOpens(bytesOf(binary(raw).replace('From openssl', 'From 0penssl')), ['bob@example.test'])
  assert.equal(tampered.signatures[0]?.status, 'invalid')
  const opaque = openssl([...base, '-nodetach'])
  assert.equal(opaque.ok, true, opaque.err)
  const o = await bobOpens(bytesOf(headers + binary(opaque.out)), ['bob@example.test'])
  assert.equal(o.signatures[0]?.status, 'valid')
  assert.equal(readable(parseEntity(o.content as Uint8Array)).text.trim(), 'From openssl')
})

test('openssl encrypts (PKCS#1 v1.5 and OAEP key transport): the webmail decrypts', async () => {
  writeFileSync(file('plain.eml'), 'Content-Type: text/plain\r\n\r\nSecret from openssl\r\n')
  const v15 = openssl(['smime', '-encrypt', '-aes256', '-in', file('plain.eml'), file('bob.pem')])
  assert.equal(v15.ok, true, v15.err)
  const a = await bobOpens(bytesOf(`Subject: e\r\n${binary(v15.out)}`))
  assert.equal(a.error, null)
  assert.equal(readable(parseEntity(a.content as Uint8Array)).text.trim(), 'Secret from openssl')
  const oaep = openssl([
    'cms',
    '-encrypt',
    '-aes128',
    '-in',
    file('plain.eml'),
    '-recip',
    file('bob.pem'),
    '-keyopt',
    'rsa_padding_mode:oaep',
  ])
  assert.equal(oaep.ok, true, oaep.err)
  const b = await bobOpens(bytesOf(`Subject: e\r\n${binary(oaep.out)}`))
  assert.equal(b.error, null)
  assert.equal(readable(parseEntity(b.content as Uint8Array)).text.trim(), 'Secret from openssl')
  const des = openssl(['smime', '-encrypt', '-des3', '-in', file('plain.eml'), file('bob.pem')])
  assert.equal(des.ok, true, des.err)
  const c = await bobOpens(bytesOf(`Subject: e\r\n${binary(des.out)}`))
  assert.match(c.error ?? '', /only AES-CBC/)
})

test('PKCS#12 from openssl: key and certificate paired; a wrong password and legacy encryption are explained', async () => {
  const p12 = openssl([
    'pkcs12',
    '-export',
    '-inkey',
    file('alice.key'),
    '-in',
    file('alice.pem'),
    '-certfile',
    file('inter.pem'),
    '-passout',
    'pass:s3cret',
  ])
  assert.equal(p12.ok, true, p12.err)
  const pair = await readP12(p12.out, 's3cret')
  const plainKey = openssl([
    'pkcs12',
    '-export',
    '-keypbe',
    'NONE',
    '-certpbe',
    'NONE',
    '-inkey',
    file('alice.key'),
    '-in',
    file('alice.pem'),
    '-passout',
    'pass:s3cret',
  ])
  assert.equal((await readP12(plainKey.out, 's3cret')).chain.length, 0)
  const certsOnly = openssl(['pkcs12', '-export', '-nokeys', '-in', file('alice.pem'), '-passout', 'pass:s3cret'])
  await assert.rejects(readP12(certsOnly.out, 's3cret'), /no private key/)
  assert.equal(pair.cert.subject.typesAndValues[0]?.value.valueBlock.value, 'alice')
  assert.equal(pair.chain.length, 1)
  await assert.rejects(readP12(p12.out, 'nope'), /Wrong password/)
  await assert.rejects(readP12(bytesOf('junk'), 'x'), /not a PKCS#12/)
  const legacy = openssl([
    'pkcs12',
    '-export',
    '-legacy',
    '-inkey',
    file('alice.key'),
    '-in',
    file('alice.pem'),
    '-passout',
    'pass:s3cret',
  ])
  assert.equal(legacy.ok, true, legacy.err)
  await assert.rejects(readP12(legacy.out, 's3cret'), /not supported[\s\S]*without -legacy/)
  const keyOnly = openssl(['pkcs12', '-export', '-nocerts', '-inkey', file('alice.key'), '-passout', 'pass:s3cret'])
  assert.equal(keyOnly.ok, true, keyOnly.err)
  await assert.rejects(readP12(keyOnly.out, 's3cret'), /no certificate for its key/)
})

test('openssl: subjectKeyIdentifier recipients, ECDH (refused) and AES-GCM (refused, said why)', async () => {
  writeFileSync(file('plain.eml'), 'Content-Type: text/plain\r\n\r\nKeyed\r\n')
  const keyid = openssl(['cms', '-encrypt', '-aes256', '-keyid', '-in', file('plain.eml'), '-recip', file('bob.pem')])
  assert.equal(keyid.ok, true, keyid.err)
  const a = await bobOpens(bytesOf(`Subject: e\r\n${binary(keyid.out)}`))
  assert.equal(readable(parseEntity(a.content as Uint8Array)).text.trim(), 'Keyed')
  const ec = await makeUser(inter, 'ec@example.test', { ec: true })
  writeFileSync(file('ec.pem'), ec.certPem)
  writeFileSync(file('ec.key'), ec.keyPem)
  const p12 = openssl(['pkcs12', '-export', '-inkey', file('ec.key'), '-in', file('ec.pem'), '-passout', 'pass:x'])
  const pair = await readP12(p12.out, 'x')
  const ecdh = openssl(['cms', '-encrypt', '-aes256', '-in', file('plain.eml'), '-recip', file('ec.pem')])
  assert.equal(ecdh.ok, true, ecdh.err)
  const mine = [{ cert: pair.cert, key: pair.key }]
  const b = await open(bytesOf(`Subject: e\r\n${binary(ecdh.out)}`), { anchors: [], at: new Date(), from: [], mine })
  assert.match(b.error ?? '', /elliptic-curve recipients are not supported/)
  const oaep = openssl([
    'cms',
    '-encrypt',
    '-aes256',
    '-in',
    file('plain.eml'),
    '-recip',
    file('bob.pem'),
    '-keyopt',
    'rsa_padding_mode:oaep',
  ])
  const wrong = await open(bytesOf(`Subject: e\r\n${binary(oaep.out)}`), {
    anchors: [],
    at: new Date(),
    from: [],
    mine: [{ cert: bob.cert, key: alice.key }],
  })
  assert.match(wrong.error ?? '', /cannot be decrypted/)
  const gcm = openssl(['cms', '-encrypt', '-aes-128-gcm', '-in', file('plain.eml'), '-recip', file('bob.pem')])
  assert.equal(gcm.ok, true, gcm.err)
  const c = await bobOpens(bytesOf(`Subject: e\r\n${binary(gcm.out)}`))
  assert.deepEqual([c.encrypted, c.content], [true, null])
  assert.match(c.error ?? '', /AES-GCM/)
})

test('openssl: no certificates or no signed attributes; a detached signature as opaque content', async () => {
  writeFileSync(file('plain.eml'), 'Content-Type: text/plain\r\n\r\nTerse\r\n')
  const base = ['smime', '-sign', '-in', file('plain.eml'), '-signer', file('bob.pem'), '-inkey', file('bob.key')]
  const headers = 'From: bob@example.test\r\nSubject: s\r\n'
  const nocerts = openssl([...base, '-nocerts'])
  const a = await bobOpens(bytesOf(headers + binary(nocerts.out)), ['bob@example.test'])
  assert.deepEqual(
    [a.signatures[0]?.status, a.signatures[0]?.reason],
    ['invalid', 'The signer’s certificate is not in the message'],
  )
  const noattr = openssl([...base, '-noattr', '-certfile', file('inter.pem')])
  const b = await bobOpens(bytesOf(headers + binary(noattr.out)), ['bob@example.test'])
  assert.deepEqual([b.signatures[0]?.status, b.signatures[0]?.signedAt], ['valid', null])
  const der = openssl([...base, '-outform', 'DER'])
  const p7m = `${headers}Content-Type: application/pkcs7-mime; smime-type=signed-data\r\nContent-Transfer-Encoding: base64\r\n\r\n${toBase64(der.out)}\r\n`
  const c = await bobOpens(bytesOf(p7m), ['bob@example.test'])
  assert.equal(c.error, 'The signed message carries no content')
})

test('malformed layers are reported, not thrown', async () => {
  const noBoundary = bytesOf('Content-Type: multipart/signed; protocol="application/pkcs7-signature"\r\n\r\nx\r\n')
  assert.match((await bobOpens(noBoundary)).error ?? '', /malformed/)
  const signedNoSig = bytesOf(
    'Content-Type: multipart/signed; protocol="application/pkcs7-signature"; boundary=b\r\n\r\n--b\r\n\r\nx\r\n--b--\r\n',
  )
  assert.match((await bobOpens(signedNoSig)).error ?? '', /malformed/)
  const junk = bytesOf(
    'Content-Type: application/pkcs7-mime; smime-type=enveloped-data\r\nContent-Transfer-Encoding: base64\r\n\r\nAAAA\r\n',
  )
  assert.match((await bobOpens(junk)).error ?? '', /cannot be read/)
  const p7m = bytesOf('Content-Type: application/octet-stream; name=smime.p7m\r\n\r\n')
  assert.match((await bobOpens(p7m)).error ?? '', /cannot be read/)
  const plain = await bobOpens(bytesOf('Content-Type: text/plain\r\n\r\nhi'))
  assert.deepEqual([plain.signatures.length, plain.encrypted, plain.error, plain.content], [0, false, null, null])
})
