export const pageVisible = (): boolean => document.visibilityState === 'visible'

/**
 * Calls `fn` when the user comes back to the page: Safari showing it from the back-forward cache (`fromCache`), the
 * tab visible again, or the network back. Returns the unsubscribe.
 */
export function onReturn(fn: (fromCache: boolean) => void): () => void {
  const shown = (e: PageTransitionEvent): void => {
    if (e.persisted) fn(true)
  }
  const visible = (): void => {
    if (pageVisible()) fn(false)
  }
  const online = (): void => fn(false)
  addEventListener('pageshow', shown)
  document.addEventListener('visibilitychange', visible)
  addEventListener('online', online)
  return () => {
    removeEventListener('pageshow', shown)
    document.removeEventListener('visibilitychange', visible)
    removeEventListener('online', online)
  }
}
