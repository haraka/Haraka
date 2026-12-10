import { randomBytes, X509Certificate } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { type AccountKey, exportAccountJwk, generateAccountKey, importAccountJwk } from './jws.ts'

/** Write a temp file beside the target, then rename: a reader sees the old or the new file, never a torn one. */
export async function writeAtomic(file: string, data: string, mode = 0o644): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try {
    await writeFile(temp, data, { mode, flag: 'wx' })
    await rename(temp, file)
  } catch (err) {
    await rm(temp, { force: true })
    throw err
  }
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT'

/** `<dir>/account.jwk`, created on first use. */
export async function loadAccountKey(dir: string): Promise<{ key: AccountKey; created: boolean }> {
  const file = path.join(dir, 'account.jwk')
  try {
    return { key: importAccountJwk(await readFile(file, 'utf8')), created: false }
  } catch (err) {
    if (!isMissing(err)) throw err
  }
  const key = generateAccountKey()
  await writeAtomic(file, exportAccountJwk(key), 0o600)
  return { key, created: true }
}

/** What `order.json` records about the order that issued a certificate. */
export interface OrderRecord {
  readonly id: string
  readonly names: readonly string[]
  readonly createdAt: string
  readonly issuedAt: string
  readonly orderUrl: string
}

export interface StoredCertificate {
  /** The directory name: the first name of the order. */
  readonly id: string
  readonly names: readonly string[]
  readonly notAfter: number
  readonly issuer: string
  readonly keyPem: string
  readonly chainPem: string
  readonly order: OrderRecord | null
}

/** The dNSName entries of a certificate's subjectAltName (`DNS:a, DNS:b`). */
export function dnsNames(cert: X509Certificate): string[] {
  return (cert.subjectAltName ?? '')
    .split(', ')
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4).toLowerCase())
}

export function describeCertificate(
  id: string,
  keyPem: string,
  chainPem: string,
  order: OrderRecord | null,
): StoredCertificate {
  const leaf = new X509Certificate(chainPem)
  return {
    id,
    names: dnsNames(leaf),
    notAfter: Date.parse(leaf.validTo),
    issuer: leaf.issuer.split('\n').join(', '),
    keyPem,
    chainPem,
    order,
  }
}

export async function saveCertificate(dir: string, cert: StoredCertificate): Promise<void> {
  const base = path.join(dir, cert.id)
  await writeAtomic(path.join(base, 'key.pem'), cert.keyPem, 0o600)
  await writeAtomic(path.join(base, 'cert.pem'), cert.chainPem)
  if (cert.order) await writeAtomic(path.join(base, 'order.json'), `${JSON.stringify(cert.order, null, 2)}\n`)
}

/** Every `<dir>/<name>/` holding a key and a chain; a directory missing either, or unparsable, is reported and skipped. */
export async function loadCertificates(
  dir: string,
  onSkip: (id: string, err: Error) => void,
): Promise<StoredCertificate[]> {
  let entries: string[]
  try {
    entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
  } catch (err) {
    if (isMissing(err)) return []
    throw err
  }
  const out: StoredCertificate[] = []
  for (const id of entries.sort()) {
    const base = path.join(dir, id)
    try {
      const [keyPem, chainPem] = await Promise.all([
        readFile(path.join(base, 'key.pem'), 'utf8'),
        readFile(path.join(base, 'cert.pem'), 'utf8'),
      ])
      const order = await readFile(path.join(base, 'order.json'), 'utf8').then(
        (t) => JSON.parse(t) as OrderRecord,
        (err: unknown) => {
          if (isMissing(err)) return null
          throw err
        },
      )
      out.push(describeCertificate(id, keyPem, chainPem, order))
    } catch (err) {
      onSkip(id, err as Error)
    }
  }
  return out
}
