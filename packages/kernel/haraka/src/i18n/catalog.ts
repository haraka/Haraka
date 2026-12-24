import { type DisplayLocale, type Locale, PSEUDO_LOCALE } from './locale.ts'
import {
  type Catalog,
  fillParts,
  type Message,
  type Part,
  type PlaceholdersOf,
  pluralForm,
  type Values,
  type ValuesOf,
} from './message.ts'
import { pseudoize } from './pseudo.ts'

type Rest<M> = [PlaceholdersOf<M>] extends [never] ? [] : [values: ValuesOf<M>]

type PartValues<M> = { readonly [N in PlaceholdersOf<M>]?: string | number }

export interface Translator<E extends Catalog> {
  /** The text of `key` with every placeholder filled. Plural messages select on the `count` value. */
  t<K extends keyof E & string>(key: K, ...values: Rest<E[K]>): string
  /** Like `t`, but a placeholder without a value stays in place as `{ slot }` for the caller to replace with an element. */
  parts<K extends keyof E & string>(key: K, values?: PartValues<E[K]>): Part[]
}

export interface Namespace<E extends Catalog> extends Translator<E> {
  readonly name: string
  readonly en: E
  /** A translator for one locale. `t` and `parts` of the namespace itself follow {@link setLocale}. */
  in(locale: DisplayLocale): Translator<E>
}

export type Loader = () => Promise<{ readonly default: Catalog }>

interface Entry {
  readonly en: Catalog
  readonly dynamicPrefixes: readonly string[]
  readonly loaders: Map<Locale, Loader>
  readonly loaded: Map<Locale, Catalog>
  readonly loading: Map<Locale, Promise<boolean>>
}

const registry = new Map<string, Entry>()

let locale: DisplayLocale = 'en'
let strictSetting: boolean | undefined

/** The locale the namespaces' own `t` and `parts` use. Set once at boot and again when the person changes language. */
export const setLocale = (next: DisplayLocale): void => {
  locale = next
}

export const currentLocale = (): DisplayLocale => locale

/** `true` makes a missing key, a missing value or an unloaded catalog throw; `undefined` restores the default. */
export const setStrict = (strict: boolean | undefined): void => {
  strictSetting = strict
}

/**
 * Strict by default under `node --test` and when `HARAKA_I18N_STRICT=1`, so a missing translation fails a test or a
 * dev session; production renders the English text instead.
 */
export function isStrict(): boolean {
  if (strictSetting !== undefined) return strictSetting
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
  if (env?.HARAKA_I18N_STRICT !== undefined) return env.HARAKA_I18N_STRICT === '1'
  return env?.NODE_TEST_CONTEXT !== undefined
}

const NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/

function entryOf(name: string): Entry {
  const entry = registry.get(name)
  if (!entry) throw new Error(`i18n: unknown namespace "${name}"`)
  return entry
}

function lookup(name: string, entry: Entry, at: DisplayLocale, key: string): Message {
  const english = Object.hasOwn(entry.en, key) ? (entry.en[key] as Message) : undefined
  if (english === undefined && isStrict()) throw new Error(`i18n: no key "${key}" in ${name}`)
  if (at === 'en' || at === PSEUDO_LOCALE) return english ?? key
  const catalog = entry.loaded.get(at)
  if (catalog === undefined && isStrict()) throw new Error(`i18n: ${name} is not loaded for ${at}`)
  const found = catalog !== undefined && Object.hasOwn(catalog, key) ? (catalog[key] as Message) : undefined
  if (found === undefined && english !== undefined && isStrict())
    throw new Error(`i18n: no key "${key}" in ${name} for ${at}`)
  return found ?? english ?? key
}

function render(name: string, at: DisplayLocale, key: string, values: Values, slots: boolean): Part[] {
  const message = lookup(name, entryOf(name), at, key)
  const form = pluralForm(at, message, values.count)
  return fillParts(at, at === PSEUDO_LOCALE ? pseudoize(form) : form, values, slots, isStrict(), `${name}:${key}`)
}

function translator<E extends Catalog>(name: string, at: () => DisplayLocale): Translator<E> {
  return {
    t: ((key: string, values: Values = {}) => {
      return render(name, at(), key, values, false).join('')
    }) as Translator<E>['t'],
    parts: ((key: string, values: Values = {}) => render(name, at(), key, values, true)) as Translator<E>['parts'],
  }
}

export interface NamespaceOptions {
  /** Key prefixes the code builds at run time (`status.${id}`); the unused-key check skips them. */
  readonly dynamicPrefixes?: readonly string[]
}

/**
 * Registers the English catalog of a namespace and returns its typed translator. The name is lowercase words joined by
 * `.` or `-`; a plugin's namespaces start with `plugin.<name>`. Pass the catalog `as const` so keys are typed.
 */
export function defineNamespace<const E extends Catalog>(
  name: string,
  en: E,
  options: NamespaceOptions = {},
): Namespace<E> {
  if (!NAME.test(name)) throw new Error(`i18n: bad namespace name "${name}"`)
  if (registry.has(name)) throw new Error(`i18n: namespace "${name}" is defined twice`)
  registry.set(name, {
    en,
    dynamicPrefixes: options.dynamicPrefixes ?? [],
    loaders: new Map(),
    loaded: new Map(),
    loading: new Map(),
  })
  const own = translator<E>(name, currentLocale)
  return { ...own, name, en, in: (at) => translator<E>(name, () => at) }
}

/** The lazy catalog of a namespace in a locale other than English (English is bundled with `defineNamespace`). */
export function registerCatalog(name: string, at: Locale, loader: Loader): void {
  if (at === 'en') throw new Error('i18n: English is defined with defineNamespace')
  const entry = entryOf(name)
  if (entry.loaders.has(at)) throw new Error(`i18n: ${name} has a ${at} catalog already`)
  entry.loaders.set(at, loader)
}

/**
 * Loads the catalogs of `names` for `at` and resolves with the names that failed to load; those render in English.
 * English is bundled, so it resolves at once. A failed dynamic import stays failed in browsers: do not retry.
 */
export async function loadCatalogs(at: DisplayLocale, names: readonly string[]): Promise<string[]> {
  if (at === 'en' || at === PSEUDO_LOCALE) return []
  const failed: string[] = []
  await Promise.all(
    names.map(async (name) => {
      const entry = entryOf(name)
      let loading = entry.loading.get(at)
      if (!loading) {
        const loader = entry.loaders.get(at)
        loading = (loader ? loader() : Promise.reject(new Error(`no ${at} catalog registered`))).then(
          (module) => {
            entry.loaded.set(at, module.default)
            return true
          },
          () => false,
        )
        entry.loading.set(at, loading)
      }
      if (!(await loading)) failed.push(name)
    }),
  )
  return failed
}

export interface NamespaceInfo {
  readonly name: string
  readonly en: Catalog
  readonly dynamicPrefixes: readonly string[]
  readonly locales: readonly Locale[]
}

/** Every defined namespace, for the completeness test. */
export const namespaces = (): NamespaceInfo[] =>
  [...registry].map(([name, e]) => ({
    name,
    en: e.en,
    dynamicPrefixes: e.dynamicPrefixes,
    locales: [...e.loaders.keys()],
  }))

/** The loaded catalog of a namespace in a locale, or undefined before {@link loadCatalogs}. */
export const loadedCatalog = (name: string, at: Locale): Catalog | undefined => entryOf(name).loaded.get(at)
