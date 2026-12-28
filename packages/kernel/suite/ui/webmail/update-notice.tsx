import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { watchUpdates } from '../../src/webmail/update-watch.ts'
import { dialogs } from './dialogs.i18n.ts'
import { useT } from './i18n.tsx'

/** Tells that a new version of the webmail is ready. It never reloads by itself: a draft may be open. */
export function UpdateNotice(): JSX.Element | null {
  const t = useT(dialogs)
  const [ready, setReady] = useState(false)
  useEffect(
    () => ('serviceWorker' in navigator ? watchUpdates(navigator.serviceWorker, () => setReady(true)) : undefined),
    [],
  )
  if (!ready) return null
  return (
    <div class="toast update-toast" role="status" aria-live="polite">
      <span>{t('update.ready')}</span>
      <button type="button" class="link" onClick={() => location.reload()}>
        {t('update.reload')}
      </button>
      <button type="button" class="link" aria-label={t('toast.dismiss')} onClick={() => setReady(false)}>
        ✕
      </button>
    </div>
  )
}
