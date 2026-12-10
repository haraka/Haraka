import type { KeyObject } from 'node:crypto'
import {
  boolean,
  buildCertificate,
  commonNameDn,
  extension,
  generateCertKey,
  OID,
  sequence,
  subjectAltNameExtension,
  toPem,
} from '@haraka/onboard'

export interface TestChain {
  /** The trust anchor, alone in `-CAfile`: the intermediate must travel inside the signature. */
  readonly rootPem: string
  /** The leaf, then the intermediate: what an ACME store or tls.ini `cert` holds. */
  readonly chainPem: string
  readonly keyPem: string
}

const DAY = 86_400_000

/**
 * `Test Root` → `Test Intermediate` → `mail.example.test`, the leaf over `leafKey` (ECDSA P-256 by default) with
 * `leafExtensions` beside its subjectAltName.
 */
export function testChain(leafKey: KeyObject = generateCertKey(), leafExtensions: Uint8Array[] = []): TestChain {
  const now = Date.now()
  const isCa = [extension(OID.basicConstraints, true, sequence(boolean(true)))]
  const rootKey = generateCertKey()
  const rootDn = commonNameDn('Test Root')
  const rootPem = toPem(
    buildCertificate({
      issuerKey: rootKey,
      issuer: rootDn,
      subject: rootDn,
      subjectKey: rootKey,
      notBefore: now - DAY,
      notAfter: now + DAY,
      extensions: isCa,
    }),
  )
  const interKey = generateCertKey()
  const interDn = commonNameDn('Test Intermediate')
  const interPem = toPem(
    buildCertificate({
      issuerKey: rootKey,
      issuer: rootDn,
      subject: interDn,
      subjectKey: interKey,
      notBefore: now - DAY,
      notAfter: now + DAY,
      extensions: isCa,
    }),
  )
  const leafPem = toPem(
    buildCertificate({
      issuerKey: interKey,
      issuer: interDn,
      subject: commonNameDn('mail.example.test'),
      subjectKey: leafKey,
      notBefore: now - DAY,
      notAfter: now + DAY,
      extensions: [subjectAltNameExtension(['mail.example.test']), ...leafExtensions],
    }),
  )
  return { rootPem, chainPem: leafPem + interPem, keyPem: leafKey.export({ type: 'pkcs8', format: 'pem' }) as string }
}
