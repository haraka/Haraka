import { generateKeyPairSync, type KeyObject, X509Certificate } from 'node:crypto'
import {
  buildCertificate,
  commonNameDn,
  extension,
  OID,
  sequence,
  boolean,
  subjectAltNameExtension,
  toPem,
} from '../../../packages/kernel/suite/src/onboard/acme/index.ts'

export interface TestCa {
  readonly key: KeyObject
  readonly certificate: X509Certificate
  readonly pem: string
  /** A leaf for `names` over `subjectKey`, valid from `notBefore` to `notAfter` (ms). */
  issue(subjectKey: KeyObject, names: readonly string[], notBefore: number, notAfter: number): string
}

export function createTestCa(name = 'Fake ACME Test CA', now = Date.now()): TestCa {
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
  const dn = commonNameDn(name)
  const pem = toPem(
    buildCertificate({
      issuerKey: key,
      issuer: dn,
      subject: dn,
      subjectKey: key,
      notBefore: now - 3_600_000,
      notAfter: now + 10 * 365 * 86_400_000,
      extensions: [extension(OID.basicConstraints, true, sequence(boolean(true)))],
    }),
  )
  return {
    key,
    certificate: new X509Certificate(pem),
    pem,
    issue: (subjectKey, names, notBefore, notAfter) =>
      toPem(
        buildCertificate({
          issuerKey: key,
          issuer: dn,
          subject: commonNameDn(names[0] as string),
          subjectKey,
          notBefore,
          notAfter,
          extensions: [subjectAltNameExtension(names)],
        }),
      ),
  }
}
