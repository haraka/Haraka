import type { BadgeDevice } from '../../src/webmail/badge.ts'
import { idbRequest } from './idb.ts'

/**
 * The user's setting lives in IndexedDB: the service worker, which sets the badge on a push, cannot read localStorage.
 * An unwritten setting is on.
 */
async function readSetting(): Promise<boolean> {
  return (await idbRequest('webmail-prefs', 'prefs', 'readonly', (s) => s.get('appBadge'))) !== false
}

export async function writeSetting(on: boolean): Promise<void> {
  await idbRequest('webmail-prefs', 'prefs', 'readwrite', (s) => s.put(on, 'appBadge'))
}

interface BadgeNavigator {
  setAppBadge?(count?: number): Promise<void>
  clearAppBadge?(): Promise<void>
}

/** The app icon through `navigator` of a page or of the service worker. */
export function appIcon(nav: BadgeNavigator): BadgeDevice {
  return {
    supported: 'setAppBadge' in nav,
    enabled: readSetting,
    set: (count) => nav.setAppBadge?.(count) ?? Promise.resolve(),
    clear: () => nav.clearAppBadge?.() ?? Promise.resolve(),
  }
}
