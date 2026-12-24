import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { type PendingSend, type PendingSends, shownSends } from '../../src/webmail/state/pending-sends.ts'
import { compose } from '../../src/webmail/compose.i18n.ts'
import { useStore } from './hooks.ts'
import { useT } from './i18n.tsx'

/** The time now; re-renders once a second while a countdown shows. */
function useClock(running: boolean): number {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [running])
  return Date.now()
}

/**
 * One toast per message on its way out, newest at the bottom. Phones get the height it takes as `--sends-h` on the
 * app, which pads the screen's bottom so the toasts never cover its content.
 */
export function PendingSendToasts({ pending }: { pending: PendingSends }): JSX.Element | null {
  const t = useT(compose)
  const items = useStore(pending.store, (s) => s.items)
  const now = useClock(items.some((i) => i.phase === 'scheduled'))
  const stack = useRef<HTMLDivElement>(null)
  const empty = items.length === 0
  useEffect(() => {
    const el = stack.current
    const app = el?.closest<HTMLElement>('.app')
    if (el === null || el === undefined || app === null || app === undefined) return
    const measure = new ResizeObserver(() => app.style.setProperty('--sends-h', `${el.offsetHeight}px`))
    measure.observe(el)
    return () => {
      measure.disconnect()
      app.style.removeProperty('--sends-h')
    }
  }, [empty])
  if (empty) return null
  const { shown, hidden } = shownSends(items)
  return (
    <div class="pending-sends" ref={stack}>
      {hidden > 0 ? <p class="pending-more">{t('pending.more', { count: hidden })}</p> : null}
      {shown.map((item) => (
        <PendingSendToast key={item.id} item={item} left={secondsLeft(item, now)} pending={pending} />
      ))}
    </div>
  )
}

const secondsLeft = (item: PendingSend, now: number): number =>
  item.sendAt === null ? 0 : Math.max(0, Math.ceil((item.sendAt - now) / 1000))

function PendingSendToast({
  item,
  left,
  pending,
}: {
  item: PendingSend
  left: number
  pending: PendingSends
}): JSX.Element {
  const t = useT(compose)
  const { phase } = item
  const failed = phase === 'failed'
  const sending = phase === 'preparing' || phase === 'scheduled'
  return (
    <div class={`pending-send ${phase}`} role={failed ? 'alert' : 'status'} aria-live={failed ? undefined : 'polite'}>
      <div class="pending-text">
        {sending ? (
          <>
            {/* the countdown stays out of the live region: it would be read out every second */}
            <span class="vh">{t('pending.assistive')}</span>
            <span class="pending-state" aria-hidden="true">
              {phase === 'scheduled' && left > 0 ? t('pending.countdown', { seconds: left }) : t('pending.sending')}
            </span>
          </>
        ) : (
          <span class="pending-state">
            {failed ? t('pending.failed', { error: item.error ?? '' }) : t('message.sent')}
          </span>
        )}
        <span class="pending-summary">{item.summary}</span>
      </div>
      {phase === 'scheduled' && left > 0 ? (
        <button type="button" class="link pending-action" onClick={() => pending.undo(item.id)}>
          {t('pending.undo')}
        </button>
      ) : null}
      {failed ? (
        <>
          <button type="button" class="link pending-action" onClick={() => pending.openDraft(item.id)}>
            {t('pending.open-draft')}
          </button>
          <button
            type="button"
            class="link pending-action"
            aria-label={t('pending.dismiss')}
            onClick={() => pending.dismiss(item.id)}
          >
            ✕
          </button>
        </>
      ) : null}
    </div>
  )
}
