import { collator, currentLocale, type DisplayLocale, formatList, intlTag } from 'haraka/i18n'
import { isEmail } from './compose.ts'
import { contactText } from './contacts.i18n.ts'
import type { Id } from './jmap/types.ts'

/** JSContact (RFC 9553) as JMAP Contacts (RFC 9610) returns it; only the parts the contacts screen edits. */
export interface NameComponent {
  readonly kind: string
  readonly value: string
}

/** The keyword that marks a VIP contact (JSContact `keywords`, vCard CATEGORIES). */
export const VIP = 'VIP'

export interface Card {
  readonly id: Id
  readonly addressBookIds: Readonly<Record<Id, true>>
  readonly uid?: string
  readonly kind?: string
  readonly name?: { readonly full?: string; readonly components?: readonly NameComponent[] } | null
  readonly emails?: Readonly<
    Record<string, { readonly address: string; readonly contexts?: Readonly<Record<string, true>> }>
  > | null
  readonly phones?: Readonly<
    Record<
      string,
      {
        readonly number: string
        readonly features?: Readonly<Record<string, true>>
        readonly contexts?: Readonly<Record<string, true>>
      }
    >
  > | null
  readonly addresses?: Readonly<
    Record<
      string,
      {
        readonly full?: string
        readonly components?: readonly NameComponent[]
        readonly contexts?: Readonly<Record<string, true>>
      }
    >
  > | null
  readonly organizations?: Readonly<Record<string, { readonly name?: string }>> | null
  readonly notes?: Readonly<Record<string, { readonly note: string }>> | null
  readonly media?: Readonly<
    Record<
      string,
      { readonly kind: string; readonly uri?: string; readonly blobId?: string; readonly mediaType?: string }
    >
  > | null
  readonly keywords?: Readonly<Record<string, true>> | null
}

export interface AddressBook {
  readonly id: Id
  readonly name: string
  readonly sortOrder: number
  readonly isDefault: boolean
  readonly isSubscribed?: boolean
  /** RFC 9610 §2 AddressBookRights. */
  readonly myRights?: {
    readonly mayRead: boolean
    readonly mayWrite: boolean
    readonly mayShare: boolean
    readonly mayDelete: boolean
  }
}

export interface AddressForm {
  readonly street: string
  readonly locality: string
  readonly region: string
  readonly postcode: string
  readonly country: string
}

/** The contact editor's fields. `label` of emails and phones: `work`, `private`, `mobile` or empty. */
export interface CardForm {
  readonly bookId: Id
  readonly given: string
  readonly surname: string
  readonly organization: string
  readonly emails: readonly { readonly value: string; readonly label: string }[]
  readonly phones: readonly { readonly value: string; readonly label: string }[]
  readonly addresses: readonly AddressForm[]
  readonly note: string
  /** A new photo uploaded as a blob; null to remove the photo; undefined to keep it. */
  readonly photo?: { readonly blobId: Id; readonly type: string } | null
}

const ADDRESS_KINDS: readonly (readonly [keyof AddressForm, string])[] = [
  ['street', 'name'],
  ['locality', 'locality'],
  ['region', 'region'],
  ['postcode', 'postcode'],
  ['country', 'country'],
]

const part = (c: Card, kind: string): string =>
  (c.name?.components ?? [])
    .filter((p) => p.kind === kind)
    .map((p) => p.value)
    .join(' ')

const nameOf = (c: Card): string =>
  c.name?.full?.trim() ||
  [part(c, 'given'), part(c, 'surname')].filter(Boolean).join(' ') ||
  Object.values(c.organizations ?? {})[0]?.name ||
  Object.values(c.emails ?? {})[0]?.address ||
  ''

/** The name a list shows: the full name, given + surname, the organisation, or the first address. */
export function displayName(c: Card): string {
  return nameOf(c) || contactText.t('card.noName')
}

/** The key cards sort by: surname first when there is one, case-folded. */
export function sortKey(c: Card): string {
  const surname = part(c, 'surname')
  return (surname ? `${surname} ${part(c, 'given')}` : displayName(c)).toLowerCase()
}

/** The order of the list in the app language's alphabet, so `É` sorts with `E`. */
export function compareCards(a: Card, b: Card): number {
  return collator(currentLocale()).compare(sortKey(a), sortKey(b))
}

/** The cards under their initial letter, in the list's order; `É` and `E` share a group, anything else is under "#". */
export function groupByInitial(cards: readonly Card[], locale: DisplayLocale): [string, Card[]][] {
  const same = collator(locale, { sensitivity: 'base' })
  const groups: { initial: string; letter: string; cards: Card[] }[] = []
  for (const c of cards) {
    const first = [...sortKey(c).trim()][0] ?? ''
    const initial = /\p{L}/u.test(first) ? first : '#'
    const last = groups.at(-1)
    if (last !== undefined && same.compare(last.initial, initial) === 0) last.cards.push(c)
    else {
      const letter = initial === '#' ? '#' : (initial.normalize('NFD')[0] as string).toLocaleUpperCase(intlTag(locale))
      groups.push({ initial, letter, cards: [c] })
    }
  }
  return groups.map((g) => [g.letter, g.cards])
}

export function initialsOf(c: Card): string {
  const words = nameOf(c)
    .replace(/[^\p{L}\p{N} ]/gu, '')
    .split(/\s+/)
    .filter(Boolean)
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? (words.at(-1)?.[0] ?? '') : '')).toUpperCase() || '?'
}

/** A `data:` photo the browser can show without a request; a blob-only photo is fetched by the UI. */
export function photoOf(c: Card): { readonly uri?: string; readonly blobId?: string; readonly type: string } | null {
  const m = Object.values(c.media ?? {}).find((x) => x.kind === 'photo')
  if (m === undefined) return null
  return {
    ...(m.uri?.startsWith('data:image/') ? { uri: m.uri } : {}),
    ...(m.blobId ? { blobId: m.blobId } : {}),
    type: m.mediaType ?? 'image/jpeg',
  }
}

const labelOf = (contexts: Readonly<Record<string, true>> | undefined, features?: Readonly<Record<string, true>>) =>
  features?.mobile ? 'mobile' : contexts?.work ? 'work' : contexts?.private ? 'private' : ''

export function emptyCardForm(bookId: Id): CardForm {
  return { bookId, given: '', surname: '', organization: '', emails: [], phones: [], addresses: [], note: '' }
}

export function cardForm(c: Card): CardForm {
  let given = part(c, 'given')
  let surname = part(c, 'surname')
  if (!given && !surname && c.name?.full) {
    const words = c.name.full.trim().split(/\s+/)
    surname = words.length > 1 ? (words.pop() as string) : ''
    given = words.join(' ')
  }
  return {
    bookId: Object.keys(c.addressBookIds)[0] ?? '',
    given,
    surname,
    organization: Object.values(c.organizations ?? {})[0]?.name ?? '',
    emails: Object.values(c.emails ?? {}).map((e) => ({ value: e.address, label: labelOf(e.contexts) })),
    phones: Object.values(c.phones ?? {}).map((p) => ({ value: p.number, label: labelOf(p.contexts, p.features) })),
    addresses: Object.values(c.addresses ?? {}).map(addressForm),
    note: Object.values(c.notes ?? {})[0]?.note ?? '',
  }
}

type CardAddress = NonNullable<Card['addresses']>[string]

function addressForm(a: CardAddress): AddressForm {
  const by = (kind: string) =>
    (a.components ?? [])
      .filter((x) => x.kind === kind)
      .map((x) => x.value)
      .join(' ')
  const street = [by('number'), by('name')].filter(Boolean).join(' ')
  return {
    street: street || (a.components ? '' : (a.full ?? '')),
    locality: by('locality'),
    region: by('region'),
    postcode: by('postcode'),
    country: by('country'),
  }
}

const contextsOf = (label: string): Record<string, true> | undefined =>
  label === 'work' || label === 'private' ? { [label]: true } : undefined

/** Entries keyed as in `before` (by position), so ids and properties the form does not show survive. */
function keyed<T, U>(
  list: readonly T[],
  before: Readonly<Record<string, U>> | null | undefined,
  prefix: string,
  make: (x: T, old: U | undefined) => U,
): Record<string, U> | null {
  const old = Object.entries(before ?? {})
  const out: Record<string, U> = {}
  list.forEach((x, i) => {
    const [key, prev] = old[i] ?? [`${prefix}${i + 1}`, undefined]
    out[key] = make(x, prev)
  })
  return Object.keys(out).length ? out : null
}

const trimmed = <T extends { readonly value: string }>(list: readonly T[]) => list.filter((x) => x.value.trim() !== '')

/** The JSContact properties the form sets, for ContactCard/set; `before` keeps what the form does not show. */
export function cardProps(f: CardForm, before?: Card): Record<string, unknown> {
  const given = f.given.trim()
  const surname = f.surname.trim()
  const components = [
    ...(given ? [{ kind: 'given', value: given }] : []),
    ...(surname ? [{ kind: 'surname', value: surname }] : []),
  ]
  const nameChanged = before === undefined || given !== cardForm(before).given || surname !== cardForm(before).surname
  const props: Record<string, unknown> = {
    addressBookIds: { [f.bookId]: true },
    name: !nameChanged
      ? (before?.name ?? null)
      : components.length
        ? { components, full: [given, surname].filter(Boolean).join(' ') }
        : null,
    organizations: f.organization.trim()
      ? {
          [Object.keys(before?.organizations ?? {})[0] ?? 'o1']: {
            ...Object.values(before?.organizations ?? {})[0],
            name: f.organization.trim(),
          },
        }
      : null,
    emails: keyed(trimmed(f.emails), before?.emails, 'e', (e, old) => {
      const { contexts: _c, ...rest } = old ?? {}
      const contexts = contextsOf(e.label)
      return { ...rest, address: e.value.trim(), ...(contexts ? { contexts } : {}) }
    }),
    phones: keyed(trimmed(f.phones), before?.phones, 'p', (p, old) => {
      const { contexts: _c, features: _f, ...rest } = old ?? {}
      const contexts = contextsOf(p.label)
      return {
        ...rest,
        number: p.value.trim(),
        ...(contexts ? { contexts } : {}),
        features: { [p.label === 'mobile' ? 'mobile' : 'voice']: true } as Record<string, true>,
      }
    }),
    addresses: keyed(
      f.addresses.filter((a) => Object.values(a).some((v) => v.trim() !== '')),
      before?.addresses,
      'a',
      (a, old) => {
        if (old !== undefined && JSON.stringify(addressForm(old)) === JSON.stringify(a)) return old
        const { components: _c, full: _f, ...rest } = old ?? {}
        return {
          ...rest,
          components: ADDRESS_KINDS.filter(([k]) => a[k].trim()).map(([k, kind]) => ({ kind, value: a[k].trim() })),
        }
      },
    ),
    notes: f.note.trim() ? { [Object.keys(before?.notes ?? {})[0] ?? 'n1']: { note: f.note } } : null,
  }
  if (f.photo !== undefined) {
    const others = Object.fromEntries(Object.entries(before?.media ?? {}).filter(([, m]) => m.kind !== 'photo'))
    const media =
      f.photo === null
        ? others
        : { ...others, photo: { kind: 'photo', blobId: f.photo.blobId, mediaType: f.photo.type } }
    props.media = Object.keys(media).length ? media : null
  }
  return props
}

/** What is wrong with the form; empty when it can be saved. */
export function cardErrors(f: CardForm): string[] {
  const errors: string[] = []
  if (![f.given, f.surname, f.organization, ...f.emails.map((e) => e.value)].some((v) => v.trim()))
    errors.push(contactText.t('error.needName'))
  const bad = trimmed(f.emails).filter((e) => !isEmail(e.value.trim()))
  if (bad.length)
    errors.push(
      contactText.t('error.badEmail', {
        count: bad.length,
        addresses: formatList(
          currentLocale(),
          bad.map((e) => e.value),
        ),
      }),
    )
  if (f.bookId === '') errors.push(contactText.t('error.needBook'))
  return errors
}

/** A new card for a message's sender: the display name split into given name and surname. */
export function senderForm(bookId: Id, sender: { readonly name: string | null; readonly email: string }): CardForm {
  const words = (sender.name ?? '').replace(/^"|"$/g, '').trim().split(/\s+/).filter(Boolean)
  const surname = words.length > 1 ? (words.pop() as string) : ''
  return { ...emptyCardForm(bookId), given: words.join(' '), surname, emails: [{ value: sender.email, label: '' }] }
}
