import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Cancellable, MailboxId } from 'haraka/core'
import type { AccountStore, MailboxInfo } from '#store'
import type { Section } from './ast.ts'
import { resolveSection } from './session/fetch.ts'

/**
 * RFC 4467 URLAUTH with the INTERNAL mechanism, for IMAP GENURLAUTH/URLFETCH and for submission's BURL (RFC 4468):
 * the submission server calls `fetch` with `submit: true` for the user who submitted.
 *
 * The mailbox access key is 16 random bytes kept as a private METADATA entry of the mailbox (RFC 5464), so it lives
 * and dies with the mailbox and every store driver keeps it. The token is `01` (the algorithm) and the first 16 bytes
 * of HMAC-SHA256(key, url rump) in hex.
 */
export const URLAUTH_KEY_ENTRY = '/private/vendor/haraka/urlauth-key'

export interface ParsedUrl {
  readonly owner: string
  readonly mailbox: string
  readonly uidValidity: number | null
  readonly uid: number
  readonly section: Section | null
  readonly partial: { readonly offset: number; readonly length: number | null } | null
  readonly expire: number | null
  readonly access: { readonly kind: 'submit' | 'user' | 'authuser' | 'anonymous'; readonly user: string | null }
  /** Everything up to and including the access identifier: the HMAC input. */
  readonly rump: string
  readonly mechanism: string | null
  readonly token: string | null
}

const URL =
  /^imap:\/\/([^@;/:]+)(?:;AUTH=[^@]*)?@([^/]+)\/([^;]*?)(?:;UIDVALIDITY=(\d+))?\/;UID=(\d+)(?:\/;SECTION=([^/;]*))?(?:\/;PARTIAL=(\d+)(?:\.(\d+))?)?(?:;EXPIRE=([^;]+))?;URLAUTH=(submit\+[^:;]+|user\+[^:;]+|authuser|anonymous)(?::([A-Za-z0-9.-]+):([0-9A-Fa-f]+))?$/i

function parseSection(spec: string): Section | null {
  const m = /^((?:[1-9]\d*)(?:\.[1-9]\d*)*)?(?:\.?(HEADER|TEXT|MIME))?$/i.exec(spec)
  if (!m) return null
  const part = m[1] ? m[1].split('.').map(Number) : []
  const text = m[2]?.toUpperCase() as Section['text']
  if (text === 'MIME' && !part.length) return null
  return text ? { part, text } : { part }
}

/** An authimapurl (RFC 4467 §9), with or without its token; null when it is not one. */
export function parseUrlauth(url: string): ParsedUrl | null {
  const m = URL.exec(url)
  if (!m) return null
  const access = (m[10] as string).toLowerCase()
  const plus = access.indexOf('+')
  const kind = (plus < 0 ? access : access.slice(0, plus)) as ParsedUrl['access']['kind']
  const tokenAt = m[11] === undefined ? url.length : url.length - (m[11].length + (m[12] as string).length + 2)
  try {
    const section = m[6] === undefined ? null : parseSection(decodeURIComponent(m[6]))
    if (m[6] !== undefined && !section) return null
    const expire = m[9] === undefined ? null : Date.parse(decodeURIComponent(m[9]))
    if (Number.isNaN(expire)) return null
    return {
      owner: decodeURIComponent(m[1] as string),
      mailbox: decodeURIComponent(m[3] as string),
      uidValidity: m[4] === undefined ? null : Number(m[4]),
      uid: Number(m[5]),
      section,
      partial: m[7] === undefined ? null : { offset: Number(m[7]), length: m[8] === undefined ? null : Number(m[8]) },
      expire,
      access: { kind, user: plus < 0 ? null : decodeURIComponent((m[10] as string).slice(plus + 1)) },
      rump: url.slice(0, tokenAt),
      mechanism: m[11] === undefined ? null : m[11].toUpperCase(),
      token: m[12] === undefined ? null : m[12].toLowerCase(),
    }
  } catch {
    return null
  }
}

const token = (key: Buffer, rump: string) => `01${createHmac('sha256', key).update(rump).digest('hex').slice(0, 32)}`

async function findMailbox(store: AccountStore, name: string, signal?: Cancellable): Promise<MailboxInfo | null> {
  const wanted = /^inbox$/i.test(name) ? 'INBOX' : name
  return (await store.mailboxes(signal)).find((m) => m.name === wanted) ?? null
}

async function readKey(store: AccountStore, mailbox: MailboxId, signal?: Cancellable): Promise<Buffer | null> {
  const [entry] = await store.getMetadata(mailbox, [URLAUTH_KEY_ENTRY], { depth: 0 }, signal)
  return entry?.value ? Buffer.from(entry.value) : null
}

/** GENURLAUTH: the URL with its INTERNAL token; the key is made on first use. Null when the URL is not valid. */
export async function generateUrlauth(store: AccountStore, rump: string, signal?: Cancellable): Promise<string | null> {
  const u = parseUrlauth(rump)
  if (!u || u.token !== null) return null
  const mb = await findMailbox(store, u.mailbox, signal)
  if (!mb) return null
  let key = await readKey(store, mb.id, signal)
  if (!key) {
    key = randomBytes(16)
    await store.setMetadata(mb.id, [{ name: URLAUTH_KEY_ENTRY, value: key }], signal)
  }
  return `${rump}:internal:${token(key, rump)}`
}

/** RESETKEY: a new key for one mailbox, or no keys at all; either revokes the URLs made with the old ones. */
export async function resetUrlauthKeys(
  store: AccountStore,
  mailbox: MailboxId | null,
  signal?: Cancellable,
): Promise<void> {
  const boxes = mailbox === null ? (await store.mailboxes(signal)).map((m) => m.id) : [mailbox]
  for (const id of boxes) {
    const value = mailbox === null ? null : randomBytes(16)
    if (value || (await readKey(store, id, signal)))
      await store.setMetadata(id, [{ name: URLAUTH_KEY_ENTRY, value }], signal)
  }
}

export interface UrlauthRequester {
  /** The authenticated user asking (URLFETCH session, or the submitter BURL acts for). */
  readonly user: string
  /** The submission server acting for `user` (BURL): `submit+<user>` URLs validate. */
  readonly submit: boolean
}

/** The octets a URL names, streamed from the blob store: a whole message need not fit in memory. */
export interface UrlauthData {
  readonly size: number
  readonly data: ReadableStream<Uint8Array>
}

/**
 * URLFETCH validation (RFC 4467 §6): access identifier, expiry, the owner's key, the token; then the data with the
 * owner's access. Null (NIL on the wire) for anything that does not validate, without saying why.
 */
export async function fetchUrlauth(
  url: string,
  requester: UrlauthRequester,
  openOwner: (owner: string) => Promise<AccountStore | null>,
  now: number,
  signal?: Cancellable,
): Promise<UrlauthData | null> {
  const u = parseUrlauth(url)
  if (u?.mechanism !== 'INTERNAL' || u.token === null) return null
  if (u.expire !== null && u.expire <= now) return null
  const same = (a: string | null) => a !== null && a.toLowerCase() === requester.user.toLowerCase()
  if (u.access.kind === 'user' && !same(u.access.user)) return null
  if (u.access.kind === 'submit' && !(requester.submit && same(u.access.user))) return null
  const store = await openOwner(u.owner)
  if (!store) return null
  try {
    const mb = await findMailbox(store, u.mailbox, signal)
    if (!mb || (u.uidValidity !== null && u.uidValidity !== mb.uidValidity)) return null
    const key = await readKey(store, mb.id, signal)
    if (!key) return null
    const expected = Buffer.from(token(key, u.rump))
    const given = Buffer.from(u.token)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
    let meta: { index?: unknown; blob?: unknown } | undefined
    for await (const page of store.fetchMeta(mb.id, { ranges: [[u.uid, u.uid]] }, ['index', 'blob'], {}, signal))
      meta ??= page.find((m) => m.uid === u.uid)
    const index = meta?.index as { root: Parameters<typeof resolveSection>[0] } | undefined
    if (!index || typeof meta?.blob !== 'string') return null
    const range = resolveSection(index.root, u.section ?? { part: [] })
    if (!range) return null
    const start = Math.min(range.end, range.start + (u.partial?.offset ?? 0))
    const end = u.partial?.length == null ? range.end : Math.min(range.end, start + u.partial.length)
    return { size: end - start, data: await store.openPart({ blob: meta.blob as never, start, end }, signal) }
  } finally {
    await store.close()
  }
}
