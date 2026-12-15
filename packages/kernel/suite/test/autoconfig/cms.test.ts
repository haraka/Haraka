import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { after, before, test } from 'node:test'
import { generateCertKey } from '#onboard'
import { signedProfile } from '../../src/autoconfig/index.ts'
import { testChain } from './support/chain.ts'

const PROFILE = '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict/>\n</plist>\n'
let dir = ''
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoconfig-cms-'))
})
after(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Runs `openssl`; DER in, the exit status and stderr say whether the signature and the chain verify. */
function openssl(args: string[], input?: Buffer): { ok: boolean; stderr: string; stdout: string } {
  const r = spawnSync('openssl', args, { input, encoding: 'utf8' })
  return { ok: r.status === 0, stderr: r.stderr ?? '', stdout: r.stdout ?? '' }
}

/** The signed profile as a file beside the trust anchor, as a device would have them. */
function write(name: string, data: string | Uint8Array): string {
  const file = path.join(dir, name)
  fs.writeFileSync(file, data)
  return file
}

test('ECDSA chain: cms and smime verify against the root alone; the content comes back unchanged', () => {
  const chain = testChain()
  const der = signedProfile(PROFILE, {
    key: chain.keyPem,
    cert: chain.chainPem,
    names: ['mail.example.test'],
    notAfter: 0,
  })
  const ca = write('root.pem', chain.rootPem)
  const signed = write('signed.der', der)
  for (const cmd of ['cms', 'smime']) {
    const r = openssl([
      cmd,
      '-verify',
      '-inform',
      'DER',
      '-in',
      signed,
      '-CAfile',
      ca,
      '-out',
      path.join(dir, 'out.plist'),
    ])
    assert.equal(r.ok, true, `${cmd}: ${r.stderr}`)
    assert.match(r.stderr, /Verification successful/)
    assert.equal(fs.readFileSync(path.join(dir, 'out.plist'), 'utf8'), PROFILE)
  }
  // the intermediate travels with the signature, so no AIA fetch is needed on the device
  const shown = openssl(['cms', '-cmsout', '-inform', 'DER', '-in', signed, '-print', '-noout'])
  assert.match(shown.stdout, /subject:.*CN=mail\.example\.test/)
  assert.match(shown.stdout, /subject:.*CN=Test Intermediate/)
  assert.doesNotMatch(shown.stdout, /subject:.*CN=Test Root/)
  assert.equal(
    Buffer.from(der)
      .subarray(0, 2)
      .equals(Buffer.from([0x30, 0x82])),
    true,
  )
})

test('RSA (sha256WithRSAEncryption) and P-384 (ecdsa-with-SHA384) keys verify too; a changed byte fails verification', () => {
  const chain = testChain(generateCertKey('rsa-2048'))
  const creds = { key: chain.keyPem, cert: chain.chainPem, names: [], notAfter: 0 }
  const der = Buffer.from(signedProfile(PROFILE, creds))
  const signed = write('rsa.der', der)
  const ca = write('rsa-root.pem', chain.rootPem)
  const ok = openssl([
    'cms',
    '-verify',
    '-inform',
    'DER',
    '-in',
    signed,
    '-CAfile',
    ca,
    '-out',
    path.join(dir, 'rsa.plist'),
  ])
  assert.equal(ok.ok, true, ok.stderr)
  assert.equal(fs.readFileSync(path.join(dir, 'rsa.plist'), 'utf8'), PROFILE)
  assert.match(
    openssl(['cms', '-cmsout', '-inform', 'DER', '-in', signed, '-print', '-noout']).stdout,
    /sha256WithRSAEncryption/,
  )
  const p384 = testChain(generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey)
  const signed384 = write('p384.der', signedProfile(PROFILE, { ...creds, key: p384.keyPem, cert: p384.chainPem }))
  const ok384 = openssl([
    'cms',
    '-verify',
    '-inform',
    'DER',
    '-in',
    signed384,
    '-CAfile',
    write('p384-root.pem', p384.rootPem),
    '-out',
    path.join(dir, 'p384.plist'),
  ])
  assert.equal(ok384.ok, true, ok384.stderr)
  assert.equal(fs.readFileSync(path.join(dir, 'p384.plist'), 'utf8'), PROFILE)
  assert.match(
    openssl(['cms', '-cmsout', '-inform', 'DER', '-in', signed384, '-print', '-noout']).stdout,
    /ecdsa-with-SHA384/,
  )
  // tampering with the content breaks the message digest
  const tampered = Buffer.from(der)
  const at = tampered.indexOf(Buffer.from(PROFILE))
  assert.notEqual(at, -1)
  tampered[at + 20] = (tampered[at + 20] as number) ^ 0x01
  const bad = write('tampered.der', tampered)
  const failed = openssl(['cms', '-verify', '-inform', 'DER', '-in', bad, '-CAfile', ca])
  assert.equal(failed.ok, false)
  assert.match(failed.stderr, /digest mismatch|verification failure/i)
})

test('a key the profile cannot be signed with, or that does not match the certificate, is refused', () => {
  const chain = testChain()
  const creds = { key: chain.keyPem, cert: chain.chainPem, names: [], notAfter: 0 }
  assert.throws(
    () =>
      signedProfile(PROFILE, {
        ...creds,
        key: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
      }),
    /cannot sign with a ed25519 key/,
  )
  assert.throws(
    () => signedProfile(PROFILE, { ...creds, key: testChain().keyPem }),
    /does not match the first certificate/,
  )
  assert.throws(() => signedProfile(PROFILE, { ...creds, cert: 'not a certificate' }), /no PEM certificate/)
  assert.throws(() =>
    signedProfile(PROFILE, { ...creds, key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----' }),
  )
})

test('reads and checks the key and the chain once per credentials object', () => {
  const chain = testChain()
  const reads = { key: 0, cert: 0 }
  const creds = {
    get key() {
      reads.key++
      return chain.keyPem
    },
    get cert() {
      reads.cert++
      return chain.chainPem
    },
    names: ['mail.example.test'],
    notAfter: 0,
  }
  const first = signedProfile(PROFILE, creds)
  const second = signedProfile(`${PROFILE}\n`, creds)
  assert.deepEqual(reads, { key: 1, cert: 1 })
  assert.notDeepEqual(first, second)
})
