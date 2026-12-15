import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import type { FiredAlert } from '../../src/webmail/state/calendar.ts'
import { useApp, useStore } from './hooks.ts'
import { linkTo } from './menu.tsx'

const when = (a: FiredAlert): string => {
  if (a.start === null) return ''
  const f = new Intl.DateTimeFormat(undefined, {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(a.allDay ? {} : { hour: 'numeric', minute: '2-digit' }),
  })
  return f.format(a.start)
}

/**
 * Calendar alerts (draft-35 §6.4, pushed on the event source): a system notification when Settings → Notifications
 * has the browser's permission, and always an in-page list with Dismiss, which acknowledges the alert.
 */
export function CalendarAlerts(): JSX.Element | null {
  const { calendar } = useApp()
  const alerts = useStore(calendar.store, (s) => s.alerts)
  const shown = useRef(new Set<string>())
  useEffect(() => {
    for (const a of alerts) {
      if (shown.current.has(a.key)) continue
      shown.current.add(a.key)
      if (!('Notification' in window) || Notification.permission !== 'granted') continue
      // phones and home-screen apps have no Notification constructor; the worker's notificationclick opens the day
      navigator.serviceWorker.ready
        .then((reg) =>
          reg.showNotification(a.title, {
            body: when(a),
            tag: `alert-${a.alert.calendarEventId}-${a.alert.alertId}`,
            data: { url: linkTo('#/calendar/day') },
          }),
        )
        .catch(() => {})
    }
  }, [alerts])
  if (alerts.length === 0) return null
  return (
    <div class="cal-alerts" role="alert" aria-label="Calendar alerts">
      {alerts.map((a) => (
        <div key={a.key} class="cal-alert">
          <div>
            <strong>{a.title}</strong>
            <div class="muted">{when(a)}</div>
          </div>
          <button type="button" class="link" onClick={() => calendar.dismissAlert(a.key)}>
            Dismiss
          </button>
        </div>
      ))}
    </div>
  )
}
