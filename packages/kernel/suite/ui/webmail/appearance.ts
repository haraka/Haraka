import { useEffect } from 'preact/hooks'
import {
  APPEARANCE_KEYS,
  type Appearance,
  CACHE_KEYS,
  cacheValue,
  type Pane,
  readCache,
  reconcile,
  ROW_HEIGHT,
  rootAttributes,
} from '../../src/webmail/appearance.ts'
import type { RemoteImagesModel } from '../../src/webmail/state/images.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { Store } from '../../src/webmail/state/store.ts'
import { useStore } from './hooks.ts'

/** The preferences on screen. The device's copy (localStorage) gives the first paint; the account's takes over once loaded. */
export const appearance = new Store<Appearance>(readCache((key) => localStorage.getItem(key)))

/** Puts the preferences on `<html>`, where the style sheet reads them, and the row height where the style sheet and the list share it. */
export function applyAppearance(a: Appearance = appearance.get()): void {
  const root = document.documentElement
  for (const [name, value] of Object.entries(rootAttributes(a)))
    if (value === null) root.removeAttribute(name)
    else root.setAttribute(name, value)
  root.style.setProperty('--row', `${ROW_HEIGHT[a.density]}px`)
}

function show(a: Appearance): void {
  for (const key of APPEARANCE_KEYS) {
    const value = cacheValue(key, a[key])
    if (value === null) localStorage.removeItem(CACHE_KEYS[key])
    else localStorage.setItem(CACHE_KEYS[key], value)
  }
  appearance.set(a)
  applyAppearance(a)
}

/** Stores a choice in the account; set while the signed-in app runs and the server keeps settings. */
let save: ((patch: Partial<Appearance>) => void) | null = null

/** A choice of the person: shown at once, remembered by the device, and stored in the account. */
export function setAppearance(patch: Partial<Appearance>): void {
  show({ ...appearance.get(), ...patch })
  save?.(patch)
}

/** The pane to come back to when the reading pane is switched on again. */
let lastPane: Exclude<Pane, 'off'> = appearance.get().pane === 'bottom' ? 'bottom' : 'right'

export function togglePane(): void {
  const { pane } = appearance.get()
  if (pane !== 'off') lastPane = pane
  setAppearance({ pane: pane === 'off' ? lastPane : 'off' })
}

/**
 * Follows the account's preferences once `WebmailSettings` has loaded, also when another device changes them. What the
 * device holds and the account lacks goes to the account once, so a choice made before the account kept them is not lost.
 */
export function useAccountAppearance(images: RemoteImagesModel, notify: (message: string) => void): void {
  const account = useStore(images.store, (s) => s.settings.appearance)
  const loaded = useStore(images.store, (s) => s.loaded)
  useEffect(
    () => () => {
      save = null
    },
    [],
  )
  // `loaded` also means the server keeps settings: the session names its capabilities only once it has arrived
  useEffect(() => {
    if (!loaded) return
    save = (patch) => void images.saveAppearance(patch).catch((err) => notify(errorText(err)))
    const { effective, seed } = reconcile(account, appearance.get())
    show(effective)
    if (Object.keys(seed).length > 0) save(seed)
  }, [images, notify, loaded, account])
}
