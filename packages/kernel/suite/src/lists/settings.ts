import type { PrincipalId } from 'haraka/core'
import { HarakaError } from 'haraka/core'
import { LOCALES, type Locale, matchLocale } from 'haraka/i18n'

/** Who may post without moderation: the members (and owners), anyone, or nobody (every post is held). */
export type PostPolicy = 'members' | 'anyone' | 'moderated'

export type ArchiveAccess = 'public' | 'members' | 'off'

export interface ListSettings {
  /** The directory principal (kind `list`) whose address the list is. */
  readonly list: PrincipalId
  readonly post: PostPolicy
  /** Where replies go: the list, or the author (a From rewritten for DMARC still names the author in Reply-To). */
  readonly replyTo: 'list' | 'sender'
  /** Put before the Subject, e.g. `[team]`; empty for none. */
  readonly subjectPrefix: string
  /** Posts larger than this are refused (552 5.3.4). */
  readonly maxSize: number
  /** Owners and moderators approve held posts; owners also get `list+owner@` mail. */
  readonly owners: readonly string[]
  readonly moderators: readonly string[]
  /** `open`: anyone may subscribe (confirmed by reply or link); `closed`: owners add members. */
  readonly subscription: 'open' | 'closed'
  /** Keep each post in the INBOX of the list's own account (`ListArchive`). */
  readonly archive: boolean
  /**
   * Who reads the archive on the web at `/lists/<address>/archive/`: anyone, signed-in members, or nobody. Unless
   * `off`, the list's members also read it over IMAP, JMAP and webmail.
   */
  readonly archiveAccess: ArchiveAccess
  readonly description: string
  /** The language of the list's notices and of the `via` and `(moderated)` text it writes: `''` for the domain's, else the server's. */
  readonly language: '' | Locale
}

export const MAX_POST_SIZE = 50 * 1024 * 1024

export const listSettingsDefaults = (list: PrincipalId): ListSettings => ({
  list,
  post: 'members',
  replyTo: 'list',
  subjectPrefix: '',
  maxSize: 10 * 1024 * 1024,
  owners: [],
  moderators: [],
  subscription: 'open',
  archive: false,
  archiveAccess: 'off',
  description: '',
  language: '',
})

export const invalid = (message: string) => new HarakaError('LIST_INVALID', message)

// header values the list writes come from here: a CR or LF would let a setting inject header fields
const headerText = (v: unknown, name: string, max: number): string => {
  if (typeof v !== 'string' || v.length > max || /[\r\n\0]/.test(v))
    throw invalid(`${name}: text up to ${max} characters`)
  return v.trim()
}

const ADDRESS = /^[^\s@<>()",;:\\[\]]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/

export function listAddress(v: unknown, name = 'address'): string {
  const a = typeof v === 'string' ? v.trim().toLowerCase() : ''
  if (a.length > 254 || !ADDRESS.test(a)) throw invalid(`${name}: not an address: ${String(v)}`)
  return a
}

const addresses = (v: unknown, name: string): string[] => {
  if (!Array.isArray(v) || v.length > 100) throw invalid(`${name}: up to 100 addresses`)
  return [...new Set(v.map((a) => listAddress(a, name)))]
}

const oneOf = <T extends string>(v: unknown, name: string, values: readonly T[]): T => {
  if (!values.includes(v as T)) throw invalid(`${name}: one of ${values.join(', ')}`)
  return v as T
}

const language = (v: unknown): '' | Locale => {
  if (v === '') return ''
  const locale = typeof v === 'string' ? matchLocale(v) : undefined
  if (!locale) throw invalid(`language: ${LOCALES.join(' or ')}, or empty for the domain's language`)
  return locale
}

const flag = (v: unknown, name: string): boolean => {
  if (typeof v !== 'boolean') throw invalid(`${name}: true or false`)
  return v
}

/** Settings from an API body over `base` (the stored ones, else the defaults); throws `LIST_INVALID`. */
export function listSettings(input: Record<string, unknown>, base: ListSettings): ListSettings {
  const has = (k: string) => input[k] !== undefined
  const size = has('maxSize') ? input.maxSize : base.maxSize
  if (!Number.isInteger(size) || (size as number) < 1024 || (size as number) > MAX_POST_SIZE)
    throw invalid(`maxSize: bytes from 1024 to ${MAX_POST_SIZE}`)
  return {
    list: base.list,
    post: has('post') ? oneOf(input.post, 'post', ['members', 'anyone', 'moderated']) : base.post,
    replyTo: has('replyTo') ? oneOf(input.replyTo, 'replyTo', ['list', 'sender']) : base.replyTo,
    subjectPrefix: has('subjectPrefix') ? headerText(input.subjectPrefix, 'subjectPrefix', 64) : base.subjectPrefix,
    maxSize: size as number,
    owners: has('owners') ? addresses(input.owners, 'owners') : base.owners,
    moderators: has('moderators') ? addresses(input.moderators, 'moderators') : base.moderators,
    subscription: has('subscription')
      ? oneOf(input.subscription, 'subscription', ['open', 'closed'])
      : base.subscription,
    archive: has('archive') ? flag(input.archive, 'archive') : base.archive,
    archiveAccess: has('archiveAccess')
      ? oneOf(input.archiveAccess, 'archiveAccess', ['public', 'members', 'off'])
      : base.archiveAccess,
    description: has('description') ? headerText(input.description, 'description', 200) : base.description,
    language: has('language') ? language(input.language) : base.language,
  }
}
