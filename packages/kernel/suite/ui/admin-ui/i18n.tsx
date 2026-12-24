import type { ComponentChildren, JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import {
  type Catalog,
  type DisplayLocale,
  fillSlots,
  loadCatalogs,
  loadedCatalog,
  type Namespace,
  type Translator,
} from 'haraka/i18n'
import { AppLocale } from '../../src/webmail/locale.ts'
import { useStore } from './hooks.ts'

/** The language of the app: the URL, the signed-in setting, this device, the browser, the server's default. Call `start()` before the first render. */
export const appLocale = new AppLocale({
  storage: localStorage,
  search: location.search,
  languages: navigator.languages,
  root: document.documentElement,
})

/** The language on screen; the component renders again when it changes. */
export function useLocale(): DisplayLocale {
  return useStore(appLocale.store, (s) => s.locale)
}

/**
 * The `t` of a namespace in the language on screen. The namespaces `catalogs.ts` lists are loaded before the app shows;
 * one outside it renders English until its catalog arrives.
 */
export function useT<E extends Catalog>(ns: Namespace<E>): Translator<E>['t'] {
  const locale = useLocale()
  const [, arrived] = useState(0)
  const waiting = locale !== 'en' && locale !== 'en-XA' && loadedCatalog(ns.name, locale) === undefined
  useEffect(() => {
    if (waiting) void loadCatalogs(locale, [ns.name]).then(() => arrived((n) => n + 1))
  }, [waiting, locale, ns])
  return waiting ? ns.in('en').t : ns.t
}

export interface TransProps<E extends Catalog> {
  readonly ns: Namespace<E>
  readonly k: keyof E & string
  readonly values?: Readonly<Record<string, string | number>>
  /** The element for each placeholder the message leaves open. */
  readonly slots?: Readonly<Record<string, ComponentChildren>>
}

/** A message with elements inside it: `<Trans ns={ns} k="terms.accept" slots={{ terms: <a href="/terms">…</a> }} />`. */
export function Trans<E extends Catalog>({ ns, k, values, slots = {} }: TransProps<E>): JSX.Element {
  useT(ns)
  return <>{fillSlots(ns.parts(k, values as never), slots)}</>
}
