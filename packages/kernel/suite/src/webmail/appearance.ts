/**
 * The webmail's display preferences: one record, kept in the account (`WebmailSettings.appearance`, like the language)
 * so every device shows the same, and cached per device in localStorage so the first paint has the right theme.
 */

export const THEMES = ['system', 'light', 'dark'] as const
export const DENSITIES = ['comfortable', 'compact'] as const
/** Where a conversation opens: in place of the list (`off`), beside it, or under it. */
export const PANES = ['off', 'right', 'bottom'] as const
/** The ids of the `[data-accent]` blocks of styles.css; `blue` is the default colours and has no block. */
export const ACCENTS = ['blue', 'violet', 'teal', 'green', 'rose', 'orange'] as const

export type Theme = (typeof THEMES)[number]
export type Density = (typeof DENSITIES)[number]
export type Pane = (typeof PANES)[number]
export type Accent = (typeof ACCENTS)[number]

export interface Appearance {
  readonly theme: Theme
  readonly density: Density
  readonly pane: Pane
  /** The first words of the message after the subject in the list. */
  readonly preview: boolean
  /** The sender's initials before each row. */
  readonly avatars: boolean
  readonly accent: Accent
}

export const DEFAULT_APPEARANCE: Appearance = {
  theme: 'system',
  density: 'comfortable',
  pane: 'off',
  preview: true,
  avatars: true,
  accent: 'blue',
}

/** The height of a list row in px; the list's scroll maths and the row's CSS (`--row`) both follow it. */
export const ROW_HEIGHT: Readonly<Record<Density, number>> = { comfortable: 64, compact: 52 }

const CHOICES: { readonly [K in keyof Appearance]: readonly Appearance[K][] } = {
  theme: THEMES,
  density: DENSITIES,
  pane: PANES,
  preview: [true, false],
  avatars: [true, false],
  accent: ACCENTS,
}

export const APPEARANCE_KEYS = Object.keys(DEFAULT_APPEARANCE) as (keyof Appearance)[]

const isKey = (k: string): k is keyof Appearance => Object.hasOwn(CHOICES, k)

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const allows = (key: keyof Appearance, v: unknown): boolean => (CHOICES[key] as readonly unknown[]).includes(v)

/** Whether `value` is a record whose known keys all hold a known choice. Unknown keys are not a problem: another version wrote them. */
export const isAppearance = (value: unknown): value is Partial<Appearance> =>
  isRecord(value) && Object.entries(value).every(([k, v]) => !isKey(k) || allows(k, v))

/** The known keys of `value` that hold a known choice; anything else (a newer version's, or a damaged value) is dropped. */
export function knownChoices(value: unknown): Partial<Appearance> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([k, v]) => isKey(k) && allows(k, v)))
}

/** The localStorage key of each preference; `theme` and `pane` keep the names they had before the account held them. */
export const CACHE_KEYS: Readonly<Record<keyof Appearance, string>> = {
  theme: 'webmail.theme',
  density: 'webmail.density',
  pane: 'webmail.pane',
  preview: 'webmail.preview',
  avatars: 'webmail.avatars',
  accent: 'webmail.accent',
}

const flag = (s: string | null): boolean | null => (s === 'true' ? true : s === 'false' ? false : null)

/** The device's copy: a preference at its default is stored as nothing, so an older version's `right` still reads as `right`. */
export function readCache(get: (key: string) => string | null): Appearance {
  const out: Record<string, unknown> = { ...DEFAULT_APPEARANCE }
  for (const key of APPEARANCE_KEYS) {
    const stored = get(CACHE_KEYS[key])
    const value = typeof DEFAULT_APPEARANCE[key] === 'boolean' ? flag(stored) : stored
    if (value !== null && allows(key, value)) out[key] = value
  }
  return out as unknown as Appearance
}

/** What to keep on the device for `key`: the value, or null for the default (the key is removed). */
export const cacheValue = (key: keyof Appearance, value: Appearance[keyof Appearance]): string | null =>
  value === DEFAULT_APPEARANCE[key] ? null : String(value)

/**
 * The account's choice wins, key by key. A key the account has not stored yet keeps the device's value, and a device
 * value other than the default is returned as `seed`, to be stored in the account once.
 */
export function reconcile(
  account: Partial<Appearance>,
  device: Appearance,
): { readonly effective: Appearance; readonly seed: Partial<Appearance> } {
  const effective: Record<string, unknown> = { ...device, ...account }
  const seed = Object.fromEntries(
    APPEARANCE_KEYS.filter((k) => account[k] === undefined && device[k] !== DEFAULT_APPEARANCE[k]).map((k) => [
      k,
      device[k],
    ]),
  )
  return { effective: effective as unknown as Appearance, seed }
}

/** The attributes of `<html>` that carry the preferences to the style sheet; null removes the attribute. */
export function rootAttributes(a: Appearance): Readonly<Record<string, string | null>> {
  return {
    'data-theme': a.theme === 'system' ? null : a.theme,
    'data-density': a.density === 'comfortable' ? null : a.density,
    'data-accent': a.accent === 'blue' ? null : a.accent,
    'data-preview': a.preview ? null : 'off',
    'data-avatars': a.avatars ? null : 'off',
  }
}
