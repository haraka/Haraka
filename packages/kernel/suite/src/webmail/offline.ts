/** What the service worker stores for offline starts, below its scope: the page, its config, the manifest and icons. */
export const SHELL: readonly string[] = [
  '',
  'config.json',
  'manifest.webmanifest',
  'favicon.svg',
  'icon.svg',
  'icon-maskable.svg',
  'icon-192.png',
  'icon-512.png',
  'apple-touch-icon.png',
]

/**
 * How the service worker treats a GET below its scope: `asset` (content-hashed, cache first), `shell` (network first,
 * the cache offline) or null (never stored). Mail, sign-in and anything else private is never kept on disk, wherever
 * the app is mounted.
 */
export function cacheRule(scopePath: string, pathname: string): 'asset' | 'shell' | null {
  if (!pathname.startsWith(scopePath)) return null
  const rest = pathname.slice(scopePath.length)
  if (rest.startsWith('assets/')) return 'asset'
  return SHELL.includes(rest) ? 'shell' : null
}
