import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import diagnostics_channel from 'node:diagnostics_channel'
import {
  type Cancellable,
  createServiceRef,
  defineNote,
  definePluginFor,
  type JsonValue,
  type MessageBody,
  type SessionId,
  type TransactionCtx,
  type TransactionId,
} from '#core'
import { Lru } from '#core/lru'
import { canonicalDomain } from '#idna'
import { type Infer, schema } from '@haraka/config/schema'
import type { SmtpHooks } from '../../smtp/hooks.ts'
import {
  BodyHasher,
  DEFAULT_OVERSIGNED,
  DEFAULT_SIGNED_HEADERS,
  type DkimKey,
  dkimKey,
  parseHeaderBlock,
  signHeaders,
  withSignatures,
} from './sign.ts'
import type { Canon } from './canon.ts'

/** Where signing keys come from: files, a database, a secret manager (06 M11 "pluggable key store"). */
export interface DkimKeyStore {
  /** Every key to sign with for a domain, in signature order (e.g. RSA, then Ed25519). */
  keys(domain: string, signal?: Cancellable): Promise<readonly DkimKey[]>
}

export const dkimKeyStoreRef = createServiceRef<DkimKeyStore>('outbound.dkimKeys')

export function memoryKeyStore(keys: readonly DkimKey[]): DkimKeyStore {
  return { keys: async (domain) => keys.filter((k) => k.domain === domain.toLowerCase()) }
}

/**
 * `<dir>/<domain>/<selector>.pem`, one file per key; the key type picks the algorithm. RSA keys sort before Ed25519
 * ones, so receivers that ignore Ed25519 (RFC 8463 is not universal) still see a verifiable first signature.
 */
export function fileKeyStore(dir: string, ttlMs = 60_000, maxDomains = 10_000): DkimKeyStore {
  // bounded: the From domains of relayed mail are the senders' choice. A domain without keys is not kept, so its first
  // key file counts at once
  const cache = new Lru<string, { at: number; keys: readonly DkimKey[] } | null>(maxDomains)
  return {
    async keys(domain) {
      const d = domain.toLowerCase()
      if (!/^[a-z0-9.-]+$/.test(d) || d.includes('..')) return []
      const hit = cache.get(d)
      if (hit && Date.now() - hit.at < ttlMs) return hit.keys
      const keyDir = path.join(dir, d)
      const names = await readdir(keyDir).catch(() => [] as string[])
      const keys: DkimKey[] = []
      for (const name of names.filter((n) => n.endsWith('.pem')).sort()) {
        keys.push(dkimKey(d, name.slice(0, -4), await readFile(path.join(keyDir, name))))
      }
      keys.sort((a, b) => (a.algorithm === b.algorithm ? 0 : a.algorithm === 'rsa-sha256' ? -1 : 1))
      cache.set(d, keys.length > 0 ? { at: Date.now(), keys } : null)
      return keys
    },
  }
}

/** `node:diagnostics_channel` names and messages of DKIM signing (core `DiagnosticChannels` style). */
export interface DkimSignChannels {
  /** A message on `queue_outbound`: `signed`, with each signature's algorithm, or `no-key` for its sender domain. */
  'haraka:dkim:sign': {
    readonly session: SessionId | null
    readonly txn: TransactionId | null
    readonly result: 'signed' | 'no-key'
    readonly algorithms: readonly string[]
  }
}

const signChannel = diagnostics_channel.channel('haraka:dkim:sign')

export const dkimSignConfigShape = {
  main: {
    /** `header/body` canonicalization (RFC 6376 §3.4). */
    canonicalization: 'enum:relaxed/relaxed|relaxed/simple|simple/relaxed|simple/simple=relaxed/relaxed',
    /** Header fields signed when present. */
    headers: `list=${DEFAULT_SIGNED_HEADERS.join(',')}`,
    /** Header fields signed once more than they occur, so none can be added after signing. */
    oversign: `list=${DEFAULT_OVERSIGNED.join(',')}`,
    /** Signature lifetime; 0 = no `x=`. */
    expire: 'duration=0',
    /** Key directory for the file key store, relative to the config dir. */
    keys_dir: 'string=dkim',
  },
} as const

export type DkimSignConfig = Infer<typeof dkimSignConfigShape>

/** The A-label domain of the address that ends a From/Sender value: `@domain`, then `>` and one comment may follow. */
const domainOfHeader = (value: string | undefined): string | null => {
  // string steps, not one regex: `\s*(\([^)]*\))?\s*$` tried at every `@` is quadratic in the header length
  let v = (value ?? '').trimEnd()
  if (v.endsWith(')')) {
    const open = v.indexOf('(', v.lastIndexOf(')', v.length - 2) + 1)
    if (open >= 0) v = v.slice(0, open).trimEnd()
  }
  if (v.endsWith('>')) v = v.slice(0, -1)
  const m = /@([^\s@<>()]+)$/.exec(v)
  const host = m?.[1]
  return host === undefined
    ? null
    : (canonicalDomain(host) ?? (/^[A-Za-z0-9.-]+$/.test(host) ? host.toLowerCase() : null))
}

/**
 * Signs a message a user wrote outside an SMTP session (a JMAP submission, an MDN, a Sieve vacation response) with
 * every key of its From domain, as `dkim_sign` signs an SMTP submission (DMARC alignment). `domain` is the From domain;
 * `signed` is false without a key for it or when a signature for it is there already.
 */
export async function signAuthored(
  message: Uint8Array,
  store: DkimKeyStore,
  signal?: Cancellable,
): Promise<{ readonly message: Uint8Array; readonly domain: string | null; readonly signed: boolean }> {
  const from = parseHeaderBlock(message).fields.find((f) => f.name.toLowerCase() === 'from')
  const domain = domainOfHeader(from?.raw.replace(/\r\n/g, ''))
  const out = domain === null ? message : withSignatures(message, await store.keys(domain, signal))
  return { message: out, domain, signed: out !== message }
}

export interface DkimSignOptions {
  /** Overrides the `dkimKeyStoreRef` service and the file store. */
  readonly store?: DkimKeyStore
  /** The config dir `keys_dir` is relative to. */
  readonly configDir?: string
}

const publish = (message: DkimSignChannels['haraka:dkim:sign']) => {
  if (signChannel.hasSubscribers) signChannel.publish(message)
}

/** haraka-plugin-dkim 1.x's note: set once a message is signed; every signer skips a message that has it. */
export const dkimSignedNote = defineNote<JsonValue>('dkim_signed', 'transaction')

/** The domains `signQueued` signed each transaction for. */
const signedDomains = new WeakMap<object, Set<string>>()

/** How `signQueued` signs: dkim_sign.ini `[main]`'s keys. */
export type SignSettings = Pick<DkimSignConfig['main'], 'canonicalization' | 'headers' | 'oversign' | 'expire'>

/**
 * Signs a transaction on `queue_outbound` for the first of `domains` its store has keys for, once per key of that
 * domain; by default its From domain (DMARC alignment), else its envelope sender's. The body hash is computed while
 * the body streams. True when it signed.
 */
export async function signQueued(
  ctx: Pick<TransactionCtx<unknown>, 'txn' | 'signal' | 'results'>,
  store: DkimKeyStore,
  settings: SignSettings,
  domains: readonly (string | null)[] = [
    domainOfHeader(ctx.txn.headers.first('From')),
    ctx.txn.mailFrom?.host?.toLowerCase() ?? null,
  ],
): Promise<boolean> {
  const txn = ctx.txn
  if (!txn.body) return false
  let keys: readonly DkimKey[] = []
  for (const d of domains) {
    if (d !== null && keys.length === 0) keys = await store.keys(d, ctx.signal)
  }
  if (keys.length === 0) {
    ctx.results.add({ skip: 'no key for the sender domain' })
    publish({ session: txn.session, txn: txn.id, result: 'no-key', algorithms: [] })
    return false
  }
  // dkim_sign and the built-in dkim's v3 [sign] both sign here: the first of them in config/plugins signs a domain
  const domain = (keys[0] as DkimKey).domain
  const signed = signedDomains.get(txn) ?? new Set<string>()
  if (signed.has(domain)) {
    ctx.results.add({ skip: `already signed for ${domain}` })
    return false
  }
  signedDomains.set(txn, signed.add(domain))
  const [hc, bc] = settings.canonicalization.split('/') as [Canon, Canon]
  const hasher = new BodyHasher(bc)
  for await (const chunk of txn.body.stream({ skipHeaders: true })) hasher.update(chunk)
  const bh = hasher.digest()
  const fields = txn.headers.fields()
  const now = Math.floor(Date.now() / 1000)
  const values = keys.map((key) =>
    signHeaders(key, fields, bh, {
      headerCanon: hc,
      bodyCanon: bc,
      headers: settings.headers.map((h) => h.toLowerCase()),
      oversign: settings.oversign.map((h) => h.toLowerCase()),
      ...(settings.expire > 0 && { expireSeconds: Math.round(settings.expire / 1000) }),
      now,
    }),
  )
  // the first key's signature ends up on top, where receivers look first
  for (const v of values.reverse()) txn.headers.prepend('DKIM-Signature', v.trimStart())
  ctx.results.add({ pass: keys.map((k) => `${k.selector}._domainkey.${k.domain} ${k.algorithm}`) })
  publish({ session: txn.session, txn: txn.id, result: 'signed', algorithms: keys.map((k) => k.algorithm) })
  return true
}

/**
 * Native DKIM signing (06 M11) on `queue_outbound`, so it runs on relayed mail just before it is queued, as v3's
 * `dkim_sign` did, with RSA and Ed25519 keys side by side.
 */
export function dkimSignPlugin(opts: DkimSignOptions = {}) {
  // one per keys_dir, so its cache outlives a message
  const fileStores = new Map<string, DkimKeyStore>()
  const fileStore = (dir: string) => {
    let store = fileStores.get(dir)
    if (!store) {
      store = fileKeyStore(dir)
      fileStores.set(dir, store)
    }
    return store
  }
  return definePluginFor<SmtpHooks<MessageBody>>()<DkimSignConfig>({
    name: 'dkim_sign',
    config: { file: 'dkim_sign.ini', schema: schema(dkimSignConfigShape) },
    hooks: {
      async queue_outbound(ctx) {
        if (ctx.txn.notes.get(dkimSignedNote)) {
          ctx.results.add({ skip: 'already signed' })
          return
        }
        const store =
          opts.store ??
          ctx.services.find(dkimKeyStoreRef) ??
          fileStore(path.resolve(opts.configDir ?? 'config', ctx.config.main.keys_dir))
        await signQueued(ctx, store, ctx.config.main)
      },
    },
  })
}
