import { spawnSync } from 'node:child_process'
import type { webcrypto } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as asn1js from 'asn1js'
import * as pkijs from 'pkijs'
import { type PrivateKey, importPrivateKey } from '../../../src/webmail/smime/cms.ts'
import { toPem } from '../../../src/webmail/smime/certs.ts'

/** Test PKI built with PKI.js: a root, an optional intermediate, user certificates for S/MIME. */

export const DAY = 86_400_000

export interface TestCa {
  readonly cert: pkijs.Certificate
  readonly key: webcrypto.CryptoKey
  readonly pem: string
}

export interface TestUser {
  readonly email: string
  readonly cert: pkijs.Certificate
  readonly certPem: string
  readonly keyPem: string
  readonly pkcs8: Uint8Array
  readonly key: PrivateKey
}

const RSA = {
  name: 'RSASSA-PKCS1-v1_5',
  modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]),
  hash: 'SHA-256',
}
const EC = { name: 'ECDSA', namedCurve: 'P-256' }

let serial = 1

function dn(cn: string): pkijs.RelativeDistinguishedNames {
  return new pkijs.RelativeDistinguishedNames({
    typesAndValues: [new pkijs.AttributeTypeAndValue({ type: '2.5.4.3', value: new asn1js.Utf8String({ value: cn }) })],
  })
}

function ext(
  id: string,
  critical: boolean,
  value: { toSchema(): asn1js.BaseBlock } | asn1js.BaseBlock,
): pkijs.Extension {
  const schema = 'toSchema' in value ? value.toSchema() : value
  return new pkijs.Extension({ extnID: id, critical, extnValue: schema.toBER(false), parsedValue: value })
}

/** Key usage bits, bit 0 (digitalSignature) first. */
function keyUsage(bits: readonly number[]): pkijs.Extension {
  const byte = bits.reduce((b, bit) => b | (0x80 >> bit), 0)
  return ext('2.5.29.15', true, new asn1js.BitString({ valueHex: new Uint8Array([byte]).buffer, unusedBits: 0 }))
}

async function build(o: {
  subject: string
  issuer: TestCa | null
  keys: webcrypto.CryptoKeyPair
  notBefore: number
  notAfter: number
  extensions: pkijs.Extension[]
}): Promise<pkijs.Certificate> {
  const cert = new pkijs.Certificate()
  cert.version = 2
  cert.serialNumber = new asn1js.Integer({ value: serial++ })
  cert.subject = dn(o.subject)
  cert.issuer = o.issuer === null ? dn(o.subject) : o.issuer.cert.subject
  cert.notBefore.value = new Date(o.notBefore)
  cert.notAfter.value = new Date(o.notAfter)
  await cert.subjectPublicKeyInfo.importKey(o.keys.publicKey)
  const keyId = await crypto.subtle.digest('SHA-1', cert.subjectPublicKeyInfo.subjectPublicKey.valueBlock.valueHexView)
  cert.extensions = [...o.extensions, ext('2.5.29.14', false, new asn1js.OctetString({ valueHex: keyId }))]
  await cert.sign(o.issuer?.key ?? o.keys.privateKey, 'SHA-256')
  return cert
}

const pem = (cert: pkijs.Certificate) => toPem(new Uint8Array(cert.toSchema().toBER(false)))

export async function makeCa(name = 'Test S/MIME Root', issuer: TestCa | null = null): Promise<TestCa> {
  const keys = (await crypto.subtle.generateKey(RSA, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair
  const now = Date.now()
  const cert = await build({
    subject: name,
    issuer,
    keys,
    notBefore: now - 10 * DAY,
    notAfter: now + 3650 * DAY,
    extensions: [ext('2.5.29.19', true, new pkijs.BasicConstraints({ cA: true })), keyUsage([5, 6])],
  })
  return { cert, key: keys.privateKey, pem: pem(cert) }
}

export interface UserOptions {
  readonly notBefore?: number
  readonly notAfter?: number
  readonly ec?: boolean
  /** Key usage bits; default digitalSignature, nonRepudiation, keyEncipherment. */
  readonly usage?: readonly number[]
  readonly eku?: readonly string[]
}

export async function makeUser(ca: TestCa, email: string, o: UserOptions = {}): Promise<TestUser> {
  const keys = (await crypto.subtle.generateKey(o.ec ? EC : RSA, true, ['sign', 'verify'])) as webcrypto.CryptoKeyPair
  const now = Date.now()
  const cert = await build({
    subject: email.split('@')[0] as string,
    issuer: ca,
    keys,
    notBefore: o.notBefore ?? now - DAY,
    notAfter: o.notAfter ?? now + 365 * DAY,
    extensions: [
      ext('2.5.29.17', false, new pkijs.AltName({ altNames: [new pkijs.GeneralName({ type: 1, value: email })] })),
      keyUsage(o.usage ?? (o.ec ? [0, 1, 4] : [0, 1, 2])),
      ext('2.5.29.37', false, new pkijs.ExtKeyUsage({ keyPurposes: [...(o.eku ?? ['1.3.6.1.5.5.7.3.4'])] })),
    ],
  })
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey))
  return {
    email,
    cert,
    certPem: pem(cert),
    keyPem: toPem(pkcs8, 'PRIVATE KEY'),
    pkcs8,
    key: await importPrivateKey(pkcs8),
  }
}

/**
 * OpenSSL 3 or later: macOS's /usr/bin/openssl is LibreSSL, which writes PKCS#12 with legacy RC2/3DES and has no
 * `-legacy`, so the interop tests would test LibreSSL's defaults instead of OpenSSL's.
 */
export const OPENSSL: string = (() => {
  const candidates = [
    process.env.OPENSSL_BIN,
    'openssl',
    '/opt/homebrew/bin/openssl',
    '/usr/local/opt/openssl@3/bin/openssl',
    '/usr/local/bin/openssl',
  ]
  for (const bin of candidates) {
    if (!bin) continue
    const v = spawnSync(bin, ['version'], { encoding: 'utf8' })
    if (v.status === 0 && /^OpenSSL [3-9]/.test(v.stdout)) return bin
  }
  throw new Error('the S/MIME interop tests need OpenSSL 3 or later; set OPENSSL_BIN')
})()

/** A PKCS#12 file of `user` and `chain`, as `openssl pkcs12 -export` writes it (OpenSSL 3: AES-256, PBKDF2). */
export function p12(user: TestUser, chain: readonly TestCa[], password: string): Uint8Array {
  const dir = mkdtempSync(path.join(tmpdir(), 'webmail-p12-'))
  try {
    const key = path.join(dir, 'key.pem')
    writeFileSync(key, user.keyPem)
    const r = spawnSync(OPENSSL, ['pkcs12', '-export', '-inkey', key, '-passout', `pass:${password}`], {
      input: user.certPem + chain.map((c) => c.pem).join(''),
    })
    if (r.status !== 0) throw new Error(`openssl pkcs12: ${r.stderr}`)
    return new Uint8Array(r.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
