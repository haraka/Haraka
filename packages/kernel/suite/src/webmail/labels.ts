/**
 * Labels: a coloured name the person puts on a message. The message keeps its folder. A label is the keyword
 * `$label.<slug>` on the message, so IMAP clients and Sieve scripts see it as a flag; its name, colour and icon are in
 * `WebmailSettings.labels`, keyed by slug, and kept in the account so every device shows the same.
 */

/** The ids of the `--label-*` custom properties of styles.css. */
export const LABEL_COLORS = [
  'red',
  'orange',
  'amber',
  'lime',
  'green',
  'teal',
  'cyan',
  'blue',
  'indigo',
  'violet',
  'pink',
  'slate',
] as const

/** The ids of the label icons in `ui/webmail/icons.tsx`. */
export const LABEL_ICONS = [
  'tag',
  'bookmark',
  'star',
  'flag',
  'heart',
  'briefcase',
  'home',
  'receipt',
  'cart',
  'plane',
  'people',
  'gift',
] as const

export type LabelColor = (typeof LABEL_COLORS)[number]
export type LabelIcon = (typeof LABEL_ICONS)[number]

export interface LabelDef {
  readonly name: string
  readonly color: LabelColor
  readonly icon: LabelIcon
}

/** The definitions of an account by slug. */
export type Labels = Readonly<Record<string, LabelDef>>

export const LABEL_PREFIX = '$label.'
export const MAX_LABELS = 100
export const MAX_LABEL_NAME = 64
const MAX_SLUG = 40

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const isDef = (v: unknown): v is LabelDef =>
  isRecord(v) &&
  typeof v.name === 'string' &&
  v.name.trim().length >= 1 &&
  v.name.trim().length <= MAX_LABEL_NAME &&
  !/\p{Cc}/u.test(v.name) &&
  (LABEL_COLORS as readonly unknown[]).includes(v.color) &&
  (LABEL_ICONS as readonly unknown[]).includes(v.icon)

/** Names are unique ignoring case and accents, or `label:` could not find a label by its name. */
export const sameName = (a: string, b: string): boolean => fold(a) === fold(b)

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()

/** Whether `value` is a record of at most `MAX_LABELS` valid definitions under valid slugs, with no two names alike. */
export function isLabels(value: unknown): value is Labels {
  if (!isRecord(value)) return false
  const entries = Object.entries(value)
  if (entries.length > MAX_LABELS) return false
  if (!entries.every(([slug, def]) => SLUG.test(slug) && isDef(def))) return false
  return new Set(entries.map(([, d]) => fold((d as LabelDef).name))).size === entries.length
}

/** The stored form: the three known properties of each definition, the name trimmed; a key another version wrote is dropped. */
export function knownLabels(value: Labels): Labels {
  return Object.fromEntries(
    Object.entries(value).map(([slug, d]) => [slug, { name: d.name.trim(), color: d.color, icon: d.icon }]),
  )
}

export interface LabelRef {
  readonly slug: string
  readonly def: LabelDef
}

/** Ignoring case and accents, so "été" sorts with "ete"; ties keep a fixed order. */
const compareNames = (a: string, b: string): number => {
  const [x, y] = [fold(a), fold(b)]
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
}

/** Every label, by name. */
export const sortedLabels = (labels: Labels): LabelRef[] =>
  Object.entries(labels)
    .map(([slug, def]) => ({ slug, def }))
    .toSorted((a, b) => compareNames(a.def.name, b.def.name))

/** The labels of `labels` that a message's keywords carry, by name; a `$label.` keyword with no definition is left out. */
export const labelsOn = (keywords: Readonly<Record<string, true>>, labels: Labels): LabelRef[] =>
  sortedLabels(labels).filter((l) => keywords[labelKeyword(l.slug)] === true)

/** The slug a `label:` search value means: a slug, else a name (ignoring case and accents). */
export const slugFor = (labels: Labels, value: string): string | undefined =>
  Object.hasOwn(labels, value) ? value : Object.entries(labels).find(([, d]) => sameName(d.name, value))?.[0]

export const isSlug = (value: string): boolean => SLUG.test(value)

export const labelKeyword = (slug: string): string => `${LABEL_PREFIX}${slug}`

/** The slug of a label keyword, or null for any other keyword. */
export function slugOfKeyword(keyword: string): string | null {
  const slug = keyword.startsWith(LABEL_PREFIX) ? keyword.slice(LABEL_PREFIX.length) : ''
  return SLUG.test(slug) ? slug : null
}

const LIGATURES: Readonly<Record<string, string>> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ł: 'l' }

const randomSlug = () =>
  `l${[...crypto.getRandomValues(new Uint8Array(3))].map((b) => b.toString(16).padStart(2, '0')).join('')}`

/**
 * The slug a new label gets, made once from its name: ASCII letters and digits joined by hyphens, at most 40 characters.
 * A name with none gets `l` and six hex digits. A slug in use by another label gets `-2`, `-3`, and so on.
 */
export function newSlug(name: string, taken: (slug: string) => boolean, random: () => string = randomSlug): string {
  const base =
    fold(name)
      .replace(/[ßæœøđł]/g, (c) => LIGATURES[c] as string)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, MAX_SLUG)
      .replace(/-$/, '') || random()
  if (!taken(base)) return base
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const slug = `${base.slice(0, MAX_SLUG - suffix.length).replace(/-$/, '')}${suffix}`
    if (!taken(slug)) return slug
  }
}
