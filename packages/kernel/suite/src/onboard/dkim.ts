import { createPublicKey, generateKeyPair, type KeyObject, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { type DkimKey, type DkimKeyStore, dkimKey, fileKeyStore } from 'haraka/outbound'
import { canonicalDomain, parseDomain } from 'haraka/idna'

export type DkimAlgorithm = 'rsa-sha256' | 'ed25519-sha256'
export type DkimKeyState = 'active' | 'pending' | 'retired'

export interface DkimKeyFile {
  readonly domain: string
  readonly selector: string
  readonly algorithm: DkimAlgorithm
  readonly bits?: number
  readonly state: DkimKeyState
  readonly createdAt: number
  /** A retired key's record must stay published, and the key cannot be deleted, until then. */
  readonly keepUntil?: number
  /** The `p=` value of the DNS record. */
  readonly publicKey: string
}

export class DkimKeyError extends Error {
  readonly code: 'invalid-domain' | 'invalid-selector' | 'not-found' | 'key-active' | 'key-retiring'
  constructor(code: DkimKeyError['code'], message: string) {
    super(message)
    this.code = code
  }
}

const DAY_MS = 86_400_000
const generateKeyPairAsync = promisify(generateKeyPair)

/** Per-domain `keys.json`, beside the signer's key files, which ignore it. */
type KeyTimes = Record<string, { createdAt: number; retiredAt?: number }>
const TIMES_FILE = 'keys.json'

const SELECTOR = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** The A-label directory name of `domain`, whatever form it comes in. */
function dkimDomain(domain: string): string {
  const parsed = parseDomain(domain)
  if (!parsed.ok) throw new DkimKeyError('invalid-domain', `not a domain name: ${domain} (${parsed.reason})`)
  return parsed.domain
}

/** The `p=` value: SubjectPublicKeyInfo for RSA (RFC 6376 §3.6.1), the raw 32-byte key for Ed25519 (RFC 8463 §4.2). */
export function dkimPublicKey(key: KeyObject): string {
  const pub = key.type === 'private' ? createPublicKey(key) : key
  const der = pub.export({ type: 'spki', format: 'der' })
  return (pub.asymmetricKeyType === 'ed25519' ? der.subarray(der.length - 32) : der).toString('base64')
}

/** The TXT record text published at `<selector>._domainkey.<domain>`. */
export function dkimRecordValue(algorithm: DkimAlgorithm, publicKey: string): string {
  return `v=DKIM1; k=${algorithm === 'ed25519-sha256' ? 'ed25519' : 'rsa'}; p=${publicKey}`
}

/**
 * The key directory s-outbound's `fileKeyStore` signs from: `<dir>/<domain>/<selector>.pem` are the active keys,
 * each of which signs every message. Keys waiting for their DNS record live in `pending/`, replaced keys in `retired/`
 * (their record stays published until messages signed with them have been verified). As a `DkimKeyStore` it serves
 * the active keys to the signers; a change made through it applies to the next message.
 */
export class DkimKeyDirectory implements DkimKeyStore {
  readonly dir: string
  readonly #now: () => number
  readonly #retireAfterMs: number
  #active: DkimKeyStore
  /** Changes of one domain run one at a time: each reads the key list the one before it left. */
  readonly #changing = new Map<string, Promise<unknown>>()

  constructor(dir: string, now: () => number = Date.now, retireAfterMs = 7 * DAY_MS) {
    this.dir = dir
    this.#now = now
    this.#retireAfterMs = retireAfterMs
    this.#active = fileKeyStore(dir)
  }

  /** The active keys of a domain, RSA first. */
  keys(domain: string): Promise<readonly DkimKey[]> {
    return this.#active.keys(domain)
  }

  #changed(): void {
    this.#active = fileKeyStore(this.dir)
  }

  #serial<T>(domain: string, change: () => Promise<T>): Promise<T> {
    const key = canonicalDomain(domain) ?? domain
    const run = (this.#changing.get(key) ?? Promise.resolve()).then(change)
    const settled = run.catch(() => {})
    this.#changing.set(key, settled)
    void settled.then(() => {
      if (this.#changing.get(key) === settled) this.#changing.delete(key)
    })
    return run
  }

  #domainDir(domain: string): string {
    return path.join(this.dir, dkimDomain(domain))
  }

  #file(domain: string, state: DkimKeyState, selector: string): string {
    if (!SELECTOR.test(selector)) throw new DkimKeyError('invalid-selector', `not a selector: ${selector}`)
    const base = this.#domainDir(domain)
    return state === 'active' ? path.join(base, `${selector}.pem`) : path.join(base, state, `${selector}.pem`)
  }

  /** File times are the fallback for keys placed by hand: copying a key file resets its birth time, and a file system may have none. */
  async #times(domain: string): Promise<KeyTimes> {
    const text = await readFile(path.join(this.#domainDir(domain), TIMES_FILE), 'utf8').catch(() => '{}')
    return JSON.parse(text) as KeyTimes
  }

  async #recordTimes(domain: string, change: (times: KeyTimes) => void): Promise<void> {
    const times = await this.#times(domain)
    change(times)
    const file = path.join(this.#domainDir(domain), TIMES_FILE)
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(tmp, JSON.stringify(times))
    await rename(tmp, file)
  }

  async list(domain: string): Promise<DkimKeyFile[]> {
    const base = this.#domainDir(domain)
    const times = await this.#times(domain)
    const out: DkimKeyFile[] = []
    for (const state of ['active', 'pending', 'retired'] as const) {
      const dir = state === 'active' ? base : path.join(base, state)
      const names = await readdir(dir).catch(() => [] as string[])
      for (const name of names.filter((n) => n.endsWith('.pem')).sort()) {
        const file = path.join(dir, name)
        const [pem, info] = await Promise.all([readFile(file), stat(file)])
        const selector = name.slice(0, -4)
        const recorded = times[selector]
        const key = describe(
          dkimDomain(domain),
          selector,
          state,
          pem,
          recorded?.createdAt ?? (info.birthtimeMs || info.mtimeMs),
        )
        out.push(
          state === 'retired'
            ? { ...key, keepUntil: (recorded?.retiredAt ?? info.mtimeMs) + this.#retireAfterMs }
            : key,
        )
      }
    }
    return out
  }

  /** A new key: active when the domain has none (nothing to verify against yet), else pending. */
  generate(domain: string, algorithm: DkimAlgorithm = 'rsa-sha256', bits = 2048): Promise<DkimKeyFile> {
    return this.#serial(domain, async () => {
      const existing = await this.list(domain)
      const state: DkimKeyState = existing.some((k) => k.state === 'active') ? 'pending' : 'active'
      const selector = nextSelector(algorithm, this.#now(), new Set(existing.map((k) => k.selector)))
      const { privateKey } =
        algorithm === 'ed25519-sha256'
          ? await generateKeyPairAsync('ed25519')
          : await generateKeyPairAsync('rsa', { modulusLength: bits, publicExponent: 0x10001 })
      const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
      const file = this.#file(domain, state, selector)
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
      await writeFile(tmp, pem, { mode: 0o600 })
      await rename(tmp, file)
      const createdAt = this.#now()
      await this.#recordTimes(domain, (times) => {
        times[selector] = { createdAt }
      })
      this.#changed()
      return describe(dkimDomain(domain), selector, state, Buffer.from(pem), createdAt)
    })
  }

  /**
   * Makes a pending (or retired) key the active one of its algorithm; the active key of that algorithm is retired.
   * RSA and Ed25519 keys sign side by side: receivers that ignore Ed25519 (RFC 8463) still verify the RSA signature.
   */
  activate(domain: string, selector: string): Promise<DkimKeyFile[]> {
    return this.#serial(domain, async () => {
      const keys = await this.list(domain)
      const key = keys.find((k) => k.selector === selector)
      if (!key) throw new DkimKeyError('not-found', `no DKIM key ${selector} for ${domain}`)
      if (key.state === 'active') return keys
      await mkdir(path.join(this.#domainDir(domain), 'retired'), { recursive: true, mode: 0o700 })
      const retiredAt = this.#now()
      const retiring = keys.filter((k) => k.state === 'active' && k.algorithm === key.algorithm)
      for (const old of retiring) {
        await rename(this.#file(domain, 'active', old.selector), this.#file(domain, 'retired', old.selector))
      }
      await rename(this.#file(domain, key.state, selector), this.#file(domain, 'active', selector))
      await this.#recordTimes(domain, (times) => {
        for (const old of retiring) times[old.selector] = { createdAt: old.createdAt, retiredAt }
        times[selector] = { createdAt: key.createdAt }
      })
      this.#changed()
      return this.list(domain)
    })
  }

  remove(domain: string, selector: string): Promise<void> {
    return this.#serial(domain, async () => {
      const key = (await this.list(domain)).find((k) => k.selector === selector)
      if (!key) throw new DkimKeyError('not-found', `no DKIM key ${selector} for ${domain}`)
      if (key.state === 'active') throw new DkimKeyError('key-active', `${selector} is signing; activate another first`)
      if (key.keepUntil !== undefined && key.keepUntil > this.#now())
        throw new DkimKeyError(
          'key-retiring',
          `mail signed with ${selector} may still be verified: keep it and its record until ${new Date(key.keepUntil).toISOString()}`,
        )
      await rm(this.#file(domain, key.state, selector))
      await this.#recordTimes(domain, (times) => {
        delete times[selector]
      })
    })
  }
}

function describe(domain: string, selector: string, state: DkimKeyState, pem: Buffer, createdAt: number): DkimKeyFile {
  // the signer's own parser, so a key it cannot load fails here first
  const key = dkimKey(domain, selector, pem)
  const priv = key.privateKey
  const bits = priv.asymmetricKeyDetails?.modulusLength
  return {
    domain,
    selector,
    algorithm: key.algorithm,
    ...(bits ? { bits } : {}),
    state,
    createdAt,
    publicKey: dkimPublicKey(priv),
  }
}

/** `r20261129` (RSA) or `e20261129` (Ed25519): the creation date makes rotations visible in DNS; a suffix keeps it unique. */
export function nextSelector(algorithm: DkimAlgorithm, now: number, taken: ReadonlySet<string>): string {
  const base = `${algorithm === 'ed25519-sha256' ? 'e' : 'r'}${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}`
  if (!taken.has(base)) return base
  for (let i = 0; ; i++) {
    const s = `${base}${String.fromCharCode(98 + (i % 25))}${i >= 25 ? Math.floor(i / 25) : ''}`
    if (!taken.has(s)) return s
  }
}
