import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { calendarText as cal } from '../../src/webmail/cal/calendar.i18n.ts'
import { alertWhen } from '../../src/webmail/cal/dates.ts'
import type { FiredAlert } from '../../src/webmail/state/calendar.ts'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { linkTo } from './menu.tsx'
import { pushOff } from './push-off.ts'

const when = (a: FiredAlert): string => (a.start === null ? '' : alertWhen(a.start, a.allDay))

/**
 * Calendar alerts (draft-35 §6.4, pushed on the event source): a system notification when the browser's permission is
 * given and Settings → Notifications was not turned off, and always an in-page list with Dismiss, which acknowledges the alert.
 */
export function CalendarAlerts(): JSX.Element | null {
  const t = useT(cal)
  const { calendar } = useApp()
  const alerts = useStore(calendar.store, (s) => s.alerts)
  const shown = useRef(new Set<string>())
  useEffect(() => {
    for (const a of alerts) {
      if (shown.current.has(a.key)) continue
      shown.current.add(a.key)
      if (!('Notification' in window) || Notification.permission !== 'granted' || pushOff()) continue
      // phones and home-screen apps have no Notification constructor; the worker's notificationclick opens the event's day
      navigator.serviceWorker.ready
        .then((reg) =>
          reg.showNotification(a.title, {
            body: when(a),
            tag: `alert-${a.alert.calendarEventId}-${a.alert.alertId}`,
            data: { url: linkTo(calendar.alertHash(a)) },
          }),
        )
        .catch(() => {})
    }
  }, [alerts])
  if (alerts.length === 0) return null
  return (
    <div class="cal-alerts" role="alert" aria-label={t('alerts.label')}>
      {alerts.map((a) => (
        <div key={a.key} class="cal-alert">
          <div>
            <strong>{a.title}</strong>
            <div class="muted">{when(a)}</div>
          </div>
          <button type="button" class="link" onClick={() => calendar.dismissAlert(a.key)}>
            {t('action.dismiss')}
          </button>
        </div>
      ))}
    </div>
  )
}
