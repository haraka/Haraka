import { collator, currentLocale } from 'haraka/i18n'
import { addressKey } from 'haraka/idna/display'
import type { Email, EmailAddress } from './jmap/types.ts'

export interface Contact {
  readonly name: string | null
  readonly email: string
  /** How often the address was seen; sent-to counts more than received-from. */
  readonly score: number
}

/**
 * Address-book candidates from mail the client has already loaded: people written to (weight 3) and people who
 * wrote (weight 1). `mergeCards` adds the address books.
 */
export function collectContacts(emails: Iterable<Email>, own: ReadonlySet<string>): Contact[] {
  const byEmail = new Map<string, { name: string | null; email: string; score: number }>()
  const add = (a: EmailAddress, weight: number): void => {
    const key = addressKey(a.email)
    if (key === '' || own.has(key)) return
    const c = byEmail.get(key)
    if (c === undefined) byEmail.set(key, { name: a.name || null, email: a.email, score: weight })
    else {
      c.score += weight
      c.name ??= a.name || null
    }
  }
  for (const e of emails) {
    const fromMe = (e.from ?? []).some((a) => own.has(addressKey(a.email)))
    if (fromMe) for (const a of [...(e.to ?? []), ...(e.cc ?? []), ...(e.bcc ?? [])]) add(a, 3)
    else for (const a of e.from ?? []) add(a, 1)
  }
  return [...byEmail.values()]
}

/** The part of an address field being typed: everything after the last separator outside quotes and brackets. */
export function currentToken(field: string): { readonly start: number; readonly text: string } {
  let start = 0
  let quoted = false
  let angle = false
  for (let i = 0; i < field.length; i++) {
    const c = field[i]
    if (c === '"' && !angle) quoted = !quoted
    else if (c === '<' && !quoted) angle = true
    else if (c === '>' && !quoted) angle = false
    else if ((c === ',' || c === ';') && !quoted && !angle) start = i + 1
  }
  const raw = field.slice(start)
  const lead = raw.length - raw.trimStart().length
  return { start: start + lead, text: raw.trim() }
}

/** Contacts whose name words or address start with the typed text, best first. */
export function suggest(contacts: readonly Contact[], typed: string, limit = 6): Contact[] {
  const q = typed.trim().toLowerCase()
  if (q.length < 1) return []
  const key = addressKey(q)
  const matches = (c: Contact): boolean =>
    addressKey(c.email).startsWith(key) ||
    addressKey(c.email.split('@')[1] ?? '').startsWith(key) ||
    (c.name ?? '')
      .toLowerCase()
      .split(/\s+/)
      .some((w) => w.startsWith(q)) ||
    (c.name ?? '').toLowerCase().startsWith(q)
  return contacts
    .filter(matches)
    .sort((a, b) => b.score - a.score || collator(currentLocale()).compare(a.email, b.email))
    .slice(0, limit)
}

/** Replaces the token being typed with the chosen address and leaves the field ready for the next one. */
export function complete(field: string, chosen: string): string {
  const { start } = currentToken(field)
  const head = field.slice(0, start).trimEnd()
  return `${head}${head ? ' ' : ''}${chosen}, `
}

/** A JSContact card (RFC 9553) as JMAP Contacts (RFC 9610) returns it; only the parts suggestions use. */
export interface ContactCard {
  readonly name?: {
    readonly full?: string
    readonly components?: readonly { readonly kind?: string; readonly value?: string }[]
  }
  readonly emails?: Readonly<Record<string, { readonly address?: string }>>
}

const cardName = (c: ContactCard): string | null => {
  if (c.name?.full) return c.name.full
  const parts = (c.name?.components ?? [])
    .filter((p) => p.kind === 'given' || p.kind === 'surname')
    .map((p) => p.value ?? '')
  return parts.join(' ').trim() || null
}

/**
 * Address-book entries (every book, the Autosaved one included) merged with the mail-derived contacts. A card counts
 * like two letters received; its name wins over a header's.
 */
export function mergeCards(contacts: readonly Contact[], cards: readonly ContactCard[]): Contact[] {
  const byEmail = new Map(contacts.map((c) => [addressKey(c.email), c]))
  for (const card of cards) {
    const name = cardName(card)
    for (const e of Object.values(card.emails ?? {})) {
      if (!e.address) continue
      const key = addressKey(e.address)
      const known = byEmail.get(key)
      byEmail.set(key, {
        name: name ?? known?.name ?? null,
        email: known?.email ?? e.address,
        score: (known?.score ?? 0) + 2,
      })
    }
  }
  return [...byEmail.values()]
}
