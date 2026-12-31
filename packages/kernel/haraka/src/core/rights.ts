/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import type { PrincipalId } from './ids.ts'

/**
 * The one rights model for sharing (docs/reference/sharing.md §1). RFC 4314 rights letters are the stored truth for
 * mailboxes, calendars and address books; JMAP rights objects (RFC 8621 §2, RFC 9610 §2, jmap-calendars §4,
 * jmap-mail-sharing) and DAV privileges (`haraka-suite/dav` privileges.ts) are computed from them.
 */

/**
 * RFC 4314 §2.1 standard rights, plus three digits RFC 4314 §2 reserves for implementation-defined rights:
 * `0` read free/busy, `1` RSVP as the owner, `2` write events the actor owns (JMAP Calendars mayReadFreeBusy, mayRSVP,
 * mayWriteOwn). `s` means "keep my own per-user state": \Seen in mail, per-user event properties in calendars;
 * address books have no per-user state.
 */
export type Right = 'l' | 'r' | 's' | 'w' | 'i' | 'p' | 'k' | 'x' | 't' | 'e' | 'a' | '0' | '1' | '2'

/** Canonical rights: distinct letters in `RIGHT_ORDER` order, ties applied (`normalizeRights`). */
export type Rights = string

export const RIGHT_ORDER = 'lrswipkxtea012'

/** The objects that carry an ACL. */
export type ShareKind = 'mailbox' | 'calendar' | 'addressbook' | 'files'

/** The kinds an account-wide grant (delegation, a shared account's team) covers. Files are shared by directory only. */
export type TemplateKind = Exclude<ShareKind, 'files'>

/**
 * Whom an ACL entry names: a principal (an individual or a group, stored by id, never by login) or `anyone`, every
 * authenticated principal of the owner's tenant. There are no negative rights.
 */
export type Grantee = PrincipalId | 'anyone'

/**
 * What each kind can hold; the owner always holds all of it. `k` on a calendar or address book only counts in an
 * account template, where it allows creating collections in the owner's home.
 */
export const SUPPORTED_RIGHTS: Readonly<Record<ShareKind, Rights>> = {
  mailbox: 'lrswipkxtea',
  calendar: 'lrswikxtea012',
  addressbook: 'lrwikxtea',
  files: 'lrwixa',
}

/** RFC 4314 §2.1.1 virtual rights, read as "create" = k + x and "delete" = t + e (the first reading). Mailboxes only. */
export const VIRTUAL_RIGHTS = { c: 'kx', d: 'te' } as const

/**
 * Holding any of these reveals that an object exists (RFC 4314 §4 MYRIGHTS); without one of them every protocol
 * answers as if it did not. Free/busy alone (`0`) reveals nothing (jmap-calendars §4.1).
 */
export const KNOWN_RIGHTS: Rights = 'lrikxa'

/** Named rights sets: UI choices, DAV share-access read/read-write, CalDAV calendar-proxy-read/-write. */
export const PRESETS = {
  mailbox: { read: 'lrs', write: 'lrswipkte', manage: 'lrswipkxtea' },
  calendar: { freeBusy: '0', read: 'lrs0', write: 'lrswite012', manage: 'lrswikxtea012' },
  addressbook: { read: 'lr', write: 'lrwite', manage: 'lrwikxtea' },
  files: { read: 'lr', write: 'lrwix', manage: 'lrwixa' },
} as const satisfies Readonly<Record<ShareKind, Readonly<Record<string, Rights>>>>

/** Every letter of `needed` is in `held`. */
export const hasRights = (held: Rights, needed: Rights): boolean => [...needed].every((r) => held.includes(r))

/** Holds at least one letter of `any`. */
export const hasAnyRight = (held: Rights, any: Rights): boolean => [...any].some((r) => held.includes(r))

const ordered = (letters: Iterable<string>): Rights => {
  const set = new Set(letters)
  return [...RIGHT_ORDER].filter((r) => set.has(r)).join('')
}

export const unionRights = (...sets: readonly Rights[]): Rights => ordered(sets.join(''))

export const minusRights = (a: Rights, b: Rights): Rights => ordered([...a].filter((r) => !b.includes(r)))

/**
 * Canonical form for `kind`: unsupported letters dropped, then the ties: on calendars `r` brings `0` (whoever reads
 * events may read free/busy), and `iwte` (mayWriteAll) brings `s12`, which jmap-calendars §4 says it implies.
 */
export function normalizeRights(kind: ShareKind, rights: string): Rights {
  let set = [...rights].filter((r) => SUPPORTED_RIGHTS[kind].includes(r)).join('')
  if (kind === 'calendar') {
    if (set.includes('r')) set += '0'
    if (hasRights(set, 'iwte')) set += 's12'
  }
  return ordered(set)
}

/**
 * Rights text from a client (IMAP SETACL, after any +/-): virtual `c`/`d` expanded on mailboxes, normalised. Null
 * when it holds a right `kind` does not support, which RFC 4314 §3.1 answers with BAD.
 */
export function parseRights(kind: ShareKind, text: string): Rights | null {
  let letters = ''
  for (const ch of text) {
    if (SUPPORTED_RIGHTS[kind].includes(ch)) letters += ch
    else if (kind === 'mailbox' && (ch === 'c' || ch === 'd')) letters += VIRTUAL_RIGHTS[ch]
    else return null
  }
  return normalizeRights(kind, letters)
}

/** RFC 4314 §3.1 mod-rights: `+x` adds, `-x` removes, anything else replaces. Null as `parseRights`. */
export function changeRights(kind: ShareKind, current: Rights, mod: string): Rights | null {
  const op = mod[0]
  const parsed = parseRights(kind, op === '+' || op === '-' ? mod.slice(1) : mod)
  if (parsed === null) return null
  if (op === '+') return normalizeRights(kind, current + parsed)
  if (op === '-') return normalizeRights(kind, minusRights(current, parsed))
  return parsed
}

/** RFC 4314 §2.1.1: rights as IMAP MYRIGHTS and ACL responses send them, with `c` and `d` added. */
export function imapRights(rights: Rights): string {
  const c = hasAnyRight(rights, VIRTUAL_RIGHTS.c) ? 'c' : ''
  const d = hasAnyRight(rights, VIRTUAL_RIGHTS.d) ? 'd' : ''
  return `${rights}${c}${d}`
}

/** One ACL entry as stored: identifiers are `Grantee`s; protocol layers translate names (IMAP `$group`, DAV hrefs). */
export interface AclGrant {
  readonly grantee: Grantee
  readonly rights: Rights
}

/** Who is asking, with the groups the directory puts them in (transitively). */
export interface RightsSubject {
  readonly principal: PrincipalId
  readonly groups: readonly PrincipalId[]
  readonly isOwner: boolean
}

/**
 * The actor's rights on one object: everything `kind` supports for its owner, otherwise the union of the entries
 * naming the actor, one of its groups, or `anyone`. The caller has already refused other tenants.
 */
export function effectiveRights(kind: ShareKind, acl: readonly AclGrant[], subject: RightsSubject): Rights {
  if (subject.isOwner) return SUPPORTED_RIGHTS[kind]
  const mine = acl.filter(
    (e) => e.grantee === 'anyone' || e.grantee === subject.principal || subject.groups.includes(e.grantee),
  )
  return normalizeRights(kind, mine.map((e) => e.rights).join(''))
}

export type GrantCheck = { readonly ok: true } | { readonly ok: false; readonly missing: Rights }

/**
 * Who may change an entry: the owner, or a holder of `a` who adds only rights they hold themselves (the rule of
 * jmap-calendars §4.3, RFC 9610 §2.3 and jmap-mail-sharing §2, applied to IMAP SETACL and DAV sharing as well).
 * Removing rights needs only `a`. `missing` is `a`, or the added rights the granter lacks.
 */
export function checkGrant(granter: Rights, isOwner: boolean, before: Rights, after: Rights): GrantCheck {
  if (isOwner) return { ok: true }
  if (!granter.includes('a')) return { ok: false, missing: 'a' }
  const missing = minusRights(minusRights(after, before), granter)
  return missing === '' ? { ok: true } : { ok: false, missing }
}

/** Each JMAP rights property and the letters that make it true (all of them must be held). */
export const JMAP_RIGHTS = {
  /** RFC 8621 §2 MailboxRights, plus mayShare from draft-ietf-jmap-mail-sharing-03 §2. */
  mailbox: {
    mayReadItems: 'lr',
    mayAddItems: 'i',
    mayRemoveItems: 'te',
    maySetSeen: 's',
    maySetKeywords: 'w',
    mayCreateChild: 'k',
    mayRename: 'x',
    mayDelete: 'x',
    maySubmit: 'p',
    mayShare: 'a',
  },
  /** draft-ietf-jmap-calendars-35 §4 CalendarRights. */
  calendar: {
    mayReadFreeBusy: '0',
    mayReadItems: 'lr',
    mayWriteAll: 'iwte',
    mayWriteOwn: '2',
    mayUpdatePrivate: 's',
    mayRSVP: '1',
    mayShare: 'a',
    mayDelete: 'x',
  },
  /** RFC 9610 §2 AddressBookRights. */
  addressbook: { mayRead: 'lr', mayWrite: 'iwte', mayShare: 'a', mayDelete: 'x' },
  /** draft-ietf-jmap-filenode-22 §3.1.2 FileNodeRights. `mayRename` and `mayDelete` share `x`. */
  files: { mayRead: 'lr', mayAddChildren: 'i', mayRename: 'x', mayDelete: 'x', mayModifyContent: 'w', mayShare: 'a' },
} as const satisfies Readonly<Record<ShareKind, Readonly<Record<string, Rights>>>>

export type JmapRightsName<K extends ShareKind> = keyof (typeof JMAP_RIGHTS)[K]
export type JmapRights<K extends ShareKind> = { readonly [P in JmapRightsName<K>]: boolean }

/** `myRights` / `shareWith` values: a property is true when every one of its letters is held. */
export function toJmapRights<K extends ShareKind>(kind: K, rights: Rights): JmapRights<K> {
  const table: Readonly<Record<string, Rights>> = JMAP_RIGHTS[kind]
  const out: Record<string, boolean> = {}
  for (const [name, letters] of Object.entries(table)) out[name] = hasRights(rights, letters)
  return out as JmapRights<K>
}

/**
 * A JMAP rights object (a `shareWith` value) as letters. A letter is granted only when every property containing it
 * is true, so no property reads back true that the client set false (`x` needs mayRename and mayDelete). Missing
 * properties count as false. The result is normalised; the server returns the normalised object when it differs.
 */
export function fromJmapRights(kind: ShareKind, value: Readonly<Record<string, boolean>>): Rights {
  const table: Readonly<Record<string, Rights>> = JMAP_RIGHTS[kind]
  const granted = [...RIGHT_ORDER].filter((letter) => {
    const owners = Object.entries(table).filter(([, letters]) => letters.includes(letter))
    return owners.length > 0 && owners.every(([name]) => value[name] === true)
  })
  return normalizeRights(kind, granted.join(''))
}
