import type { JmapClient } from '../jmap/client.ts'
import type { Email, GetResponse, QueryResponse } from '../jmap/types.ts'
import type * as pkijs from 'pkijs'
import { Lru } from 'haraka/core/lru'
import { currentLocale, formatList } from 'haraka/i18n'
import type * as Lib from '../smime/index.ts'
import { fromBase64 } from '../smime/mime.ts'
import { smime } from '../smime/smime.i18n.ts'
import { Store } from './store.ts'
import { WrittenError } from '../written.ts'

/** The user's own certificate and its key, sealed under their passphrase (`vault.ts`). */
export interface StoredIdentity {
  readonly fingerprint: string
  readonly cert: Uint8Array
  readonly chain: readonly Uint8Array[]
  readonly key: Lib.Sealed
}

/**
 * Someone else's certificate: one the user trusts as an anchor, one pinned for mail from `address` only, or one
 * collected from signed mail.
 */
export type StoredCert = {
  readonly fingerprint: string
  readonly cert: Uint8Array
  readonly chain: readonly Uint8Array[]
  readonly added: number
} & ({ readonly kind: 'trusted' | 'collected' } | { readonly kind: 'pinned'; readonly address: string })

export interface Table<T> {
  all(): Promise<T[]>
  put(value: T): Promise<void>
  delete(fingerprint: string): Promise<void>
}

/** Where S/MIME keeps its state: IndexedDB in the browser (`ui/smime-db.ts`), never the server. */
export interface SmimeStorage {
  readonly identities: Table<StoredIdentity>
  readonly certs: Table<StoredCert>
}

export function memoryTable<T extends { fingerprint: string }>(): Table<T> {
  const rows = new Map<string, T>()
  return {
    all: async () => [...rows.values()],
    put: async (v) => void rows.set(v.fingerprint, v),
    delete: async (fp) => void rows.delete(fp),
  }
}

export const memoryStorage = (): SmimeStorage => ({ identities: memoryTable(), certs: memoryTable() })

export interface CertView extends Lib.CertInfo {
  readonly kind?: StoredCert['kind']
  readonly address?: string
  readonly added?: number
}

export interface SmimeState {
  readonly loaded: boolean
  readonly identities: readonly Lib.CertInfo[]
  readonly unlocked: boolean
  readonly certs: readonly CertView[]
  /** Bumped when a message's S/MIME result changes, so readers re-render. */
  readonly version: number
}

/** Sealing or opening needs the private key, and it is locked: the UI asks for the passphrase and retries. */
export class LockedError extends Error {
  constructor() {
    super(smime.t('error.locked'))
  }
}

export interface SmimeOptions {
  readonly client: JmapClient
  readonly storage: SmimeStorage
  /** PEM bundle of the trust roots (`<prefix>/smime-roots.pem`). */
  readonly roots: () => Promise<Uint8Array>
  /** JMAP Contacts, for certificates in contacts' `cryptoKeys` (vCard KEY); null when the server has none. */
  readonly contacts?: JmapClient | null
  readonly now?: () => number
  readonly iterations?: number
}

const lib = (): Promise<typeof Lib> => import('../smime/index.ts')

/** How many messages' results are kept (decrypted content included); the oldest opened goes first. */
export const OPENED_LIMIT = 100

/** An S/MIME signature or envelope part, by its type or, for senders that label it octet-stream, by its name. */
export const isSmimePart = (type: string, name: string | null): boolean =>
  /^application\/(x-)?pkcs7-(mime|signature)$/.test(type) || /\.p7[ms]$/i.test(name ?? '')

/**
 * S/MIME for the webmail (RFC 8551): the user's certificates and keys, the certificates of others, and opening and
 * sealing messages. Everything runs in the browser: the server stores the messages and never sees a key.
 */
export class SmimeModel {
  readonly store = new Store<SmimeState>({ loaded: false, identities: [], unlocked: false, certs: [], version: 0 })
  readonly #o: SmimeOptions
  readonly #now: () => number
  /** Unlocked private keys by certificate fingerprint; only in memory. */
  readonly #keys = new Map<string, Lib.PrivateKey>()
  /** The latest `OPENED_LIMIT` messages opened; a result pushed out takes its opened content with it. */
  readonly #results = new Lru<string, Promise<Lib.Opened>>(OPENED_LIMIT, (_run, id) => this.#opened.delete(id))
  /** Settled results, for rendering: only of messages `#results` still holds. */
  readonly #opened = new Map<string, Lib.Opened>()
  #roots: Promise<pkijs.Certificate[]> | undefined

  constructor(o: SmimeOptions) {
    this.#o = o
    this.#now = o.now ?? Date.now
  }

  get state(): SmimeState {
    return this.store.get()
  }

  async load(): Promise<void> {
    const { certInfo, parseCertificate } = await lib()
    const ids = await this.#o.storage.identities.all()
    const certs = await this.#o.storage.certs.all()
    this.store.set({
      loaded: true,
      identities: await Promise.all(ids.map((i) => certInfo(parseCertificate(i.cert)))),
      unlocked: ids.length > 0 && ids.every((i) => this.#keys.has(i.fingerprint)),
      certs: await Promise.all(
        certs.map(async (c) => ({
          ...(await certInfo(parseCertificate(c.cert))),
          kind: c.kind,
          ...(c.kind === 'pinned' ? { address: c.address } : {}),
          added: c.added,
        })),
      ),
    })
  }

  /** Adds the certificate and key in a .p12 file; the key is stored sealed under `passphrase` and left unlocked. */
  async importP12(file: Uint8Array, password: string, passphrase: string): Promise<Lib.CertInfo> {
    const { certInfo, lock, readP12 } = await lib()
    const pair = await readP12(file, password)
    const info = await certInfo(pair.cert)
    const der = (c: pkijs.Certificate) => new Uint8Array(c.toSchema().toBER(false))
    await this.#o.storage.identities.put({
      fingerprint: info.fingerprint,
      cert: der(pair.cert),
      chain: pair.chain.map(der),
      key: await lock(pair.key.pkcs8, passphrase, this.#o.iterations),
    })
    this.#keys.set(info.fingerprint, pair.key)
    await this.load()
    return info
  }

  /** Unlocks every stored key that opens with `passphrase`; throws when none does. */
  async unlock(passphrase: string): Promise<void> {
    const { importPrivateKey, unlock } = await lib()
    let opened = 0
    for (const id of await this.#o.storage.identities.all()) {
      try {
        this.#keys.set(id.fingerprint, await importPrivateKey(await unlock(id.key, passphrase)))
        opened++
      } catch {}
    }
    if (opened === 0) throw new WrittenError(smime.t('error.wrongPassphrase'))
    this.#forget()
    await this.load()
  }

  lock(): void {
    this.#keys.clear()
    this.#forget()
    this.store.set({ unlocked: false })
  }

  /** Drops every message result, so readers open them again with the current keys and trust. */
  #forget(): void {
    this.#results.clear()
    this.#opened.clear()
    this.store.set((s) => ({ version: s.version + 1 }))
  }

  async removeIdentity(fingerprint: string): Promise<void> {
    await this.#o.storage.identities.delete(fingerprint)
    this.#keys.delete(fingerprint)
    await this.load()
  }

  /** Trusts the certificates in a file (PEM or DER) as anchors; returns how many. */
  async trust(file: Uint8Array): Promise<number> {
    const { certInfo, parseCertificate, readCertificates } = await lib()
    const ders = readCertificates(file)
    for (const der of ders) {
      const { fingerprint } = await certInfo(parseCertificate(der))
      await this.#o.storage.certs.put({ fingerprint, cert: der, chain: [], kind: 'trusted', added: this.#now() })
    }
    this.#forgetTrust()
    await this.load()
    return ders.length
  }

  /** Trusts a signer's certificate (DER) for mail from `address` only; it never vouches for another certificate. */
  async pin(cert: Uint8Array, address: string): Promise<void> {
    const { certInfo, parseCertificate } = await lib()
    const { fingerprint } = await certInfo(parseCertificate(cert))
    const row = {
      fingerprint,
      cert,
      chain: [],
      kind: 'pinned',
      address: address.toLowerCase(),
      added: this.#now(),
    } as const
    await this.#o.storage.certs.put(row)
    this.#forget()
    await this.load()
  }

  async removeCert(fingerprint: string): Promise<void> {
    await this.#o.storage.certs.delete(fingerprint)
    this.#forgetTrust()
    await this.load()
  }

  #forgetTrust(): void {
    this.#roots = undefined
    this.#forget()
  }

  /** The roots plus the certificates the user trusts. */
  async #anchors(): Promise<pkijs.Certificate[]> {
    this.#roots ??= (async () => {
      const { parseCertificate, readCertificates } = await lib()
      const roots = readCertificates(await this.#o.roots())
      const trusted = (await this.#o.storage.certs.all()).filter((c) => c.kind === 'trusted').map((c) => c.cert)
      return [...roots, ...trusted].map(parseCertificate)
    })()
    return this.#roots
  }

  async #mine(): Promise<Lib.Recipient[]> {
    const { parseCertificate } = await lib()
    const ids = await this.#o.storage.identities.all()
    return ids.flatMap((i) => {
      const key = this.#keys.get(i.fingerprint)
      return key === undefined ? [] : [{ cert: parseCertificate(i.cert), key }]
    })
  }

  /** Whether the message is S/MIME, from the parts the server reports: worth fetching its raw bytes. */
  static isSmime(email: Email): boolean {
    return (email.attachments ?? []).some((a) => isSmimePart(a.type, a.name))
  }

  /** The S/MIME result for a message once `open` has finished, for rendering and replying. */
  opened(email: Email): Lib.Opened | undefined {
    return this.#opened.get(email.id)
  }

  /**
   * Fetches the message (through `client`, the account it is in) and peels its S/MIME layers, at most once per message (again after unlocking or a change
   * of trust). Signers' certificates that can encrypt are collected for replying encrypted.
   */
  open(email: Email, client: JmapClient = this.#o.client): Promise<Lib.Opened> {
    const known = this.#results.get(email.id)
    if (known !== undefined) return known
    const run = this.#open(email, client)
    this.#results.set(email.id, run)
    run.then(
      (r) => {
        if (this.#results.get(email.id) !== run) return
        this.#opened.set(email.id, r)
        this.store.set((s) => ({ version: s.version + 1 }))
      },
      () => this.#results.delete(email.id),
    )
    return run
  }

  async #open(email: Email, client: JmapClient): Promise<Lib.Opened> {
    const { open } = await lib()
    const blob = await client.download(email.blobId, 'message.eml', 'message/rfc822')
    const raw = new Uint8Array(await blob.arrayBuffer())
    const pinned = (await this.#o.storage.certs.all()).flatMap((c) =>
      c.kind === 'pinned' ? [{ cert: c.cert, address: c.address }] : [],
    )
    const opened = await open(raw, {
      anchors: await this.#anchors(),
      pinned,
      at: new Date(email.receivedAt),
      from: (email.from ?? []).map((a) => a.email),
      mine: this.#keys.size === 0 ? null : await this.#mine(),
    })
    await this.#collect(opened.signatures)
    return opened
  }

  async #collect(signatures: Lib.Opened['signatures']): Promise<void> {
    const have = new Set((await this.#o.storage.certs.all()).map((c) => c.fingerprint))
    let added = false
    for (const s of signatures) {
      // only a certificate that chains to an anchor can be encrypted to; storing any other lets every sender add rows
      if (s.status !== 'valid' && s.status !== 'mismatch') continue
      // a chained signature always names its signer and carries its certificate first
      const signer = s.signer as Lib.CertInfo
      const [cert, ...chain] = s.certificates as [Uint8Array, ...Uint8Array[]]
      if (!signer.canEncrypt || have.has(signer.fingerprint)) continue
      await this.#o.storage.certs.put({
        fingerprint: signer.fingerprint,
        cert,
        chain,
        kind: 'collected',
        added: this.#now(),
      })
      added = true
    }
    if (added) await this.load()
  }

  /** Whether one of the user's certificates can sign for `address`. */
  canSign(address: string): boolean {
    const a = address.toLowerCase()
    return this.state.identities.some((i) => i.canSign && i.emails.includes(a))
  }

  /**
   * A certificate to encrypt to for each address: valid now, chaining to a trusted anchor, for encryption; the
   * latest-expiring wins. From the user's own, the collected and trusted ones, then contacts' cryptoKeys. A contact's
   * certificate comes alone, so the intermediates of every stored certificate help build its path.
   */
  async recipients(addresses: readonly string[]): Promise<{ certs: pkijs.Certificate[]; missing: string[] }> {
    const { certInfo, parseCertificate, readCertificates, validAt, verifyChain } = await lib()
    const anchors = await this.#anchors()
    const at = new Date(this.#now())
    const stored = [...(await this.#o.storage.identities.all()), ...(await this.#o.storage.certs.all())]
    const intermediates = stored.flatMap((c) => c.chain).map(parseCertificate)
    const usable = async (candidates: readonly Uint8Array[], a: string) => {
      let best: { cert: pkijs.Certificate; until: number } | null = null
      for (const der of candidates) {
        const cert = parseCertificate(der)
        const info = await certInfo(cert)
        if (!info.canEncrypt || !info.emails.includes(a) || !validAt(cert, at)) continue
        if (!(await verifyChain(cert, intermediates, anchors, at)).trusted) continue
        if (best === null || info.notAfter > best.until) best = { cert, until: info.notAfter }
      }
      return best?.cert
    }
    const certs: pkijs.Certificate[] = []
    const missing: string[] = []
    for (const address of addresses) {
      const a = address.toLowerCase()
      const found =
        (await usable(
          stored.map((c) => c.cert),
          a,
        )) ?? (await usable((await this.#contactKeys(a)).flatMap(readCertificates), a))
      if (found === undefined) missing.push(address)
      else certs.push(found)
    }
    return { certs, missing }
  }

  /** Certificates in the `cryptoKeys` of contact cards with `address` (RFC 9553 §2.6.1), as `data:` URIs. */
  async #contactKeys(address: string): Promise<Uint8Array[]> {
    const client = this.#o.contacts
    if (client === null || client === undefined) return []
    try {
      const b = client.batch()
      const q = b.call<QueryResponse>('ContactCard/query', { filter: { email: address } })
      const g = b.call<GetResponse<{ cryptoKeys?: Record<string, { uri?: string }> }>>('ContactCard/get', {
        '#ids': q.ref('/ids'),
        properties: ['cryptoKeys'],
      })
      await b.send()
      return (await g.result).list.flatMap((card) =>
        Object.values(card.cryptoKeys ?? {}).flatMap((k) => {
          const m = /^data:[^,]*;base64,(.*)$/s.exec(k.uri ?? '')
          return m === null ? [] : [fromBase64(m[1] as string)]
        }),
      )
    } catch {
      return []
    }
  }

  /**
   * Signs and encrypts a message the server built (the saved draft's bytes). Signing needs the unlocked key of a
   * certificate for `from`; encrypting needs a certificate for every recipient and adds the sender's own, so the copy
   * in Sent stays readable.
   */
  async seal(
    raw: Uint8Array,
    o: { from: string; recipients: readonly string[]; sign: boolean; encrypt: boolean },
  ): Promise<Uint8Array> {
    const { certInfo, parseCertificate, seal } = await lib()
    const from = o.from.toLowerCase()
    const own: { cert: pkijs.Certificate; chain: pkijs.Certificate[]; info: Lib.CertInfo; fp: string }[] = []
    for (const i of await this.#o.storage.identities.all()) {
      const cert = parseCertificate(i.cert)
      const info = await certInfo(cert)
      if (info.emails.includes(from)) own.push({ cert, chain: i.chain.map(parseCertificate), info, fp: i.fingerprint })
    }
    let signer: Lib.Signer | undefined
    if (o.sign) {
      const id = own.find((x) => x.info.canSign)
      if (id === undefined) throw new WrittenError(smime.t('options.noCertificate', { address: o.from }))
      const key = this.#keys.get(id.fp)
      if (key === undefined) throw new LockedError()
      signer = { cert: id.cert, chain: id.chain, key }
    }
    let encryptTo: pkijs.Certificate[] | undefined
    if (o.encrypt) {
      const { certs, missing } = await this.recipients(o.recipients)
      if (missing.length > 0)
        throw new WrittenError(
          smime.t('error.noEncryptionCertificate', { addresses: formatList(currentLocale(), missing) }),
        )
      encryptTo = [...certs, ...own.filter((x) => x.info.canEncrypt).map((x) => x.cert)]
    }
    return seal(raw, { ...(signer ? { sign: signer } : {}), ...(encryptTo ? { encryptTo } : {}) })
  }
}
