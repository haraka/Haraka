import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { needsHomeScreen, registerPush, updatePushTypes, vapidKey, verifyPush } from '../../src/webmail/push.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { useApp } from './hooks.ts'

const DEVICE_KEY = 'webmail.device'

/** A random id for this browser, so the server can tell its push subscriptions apart; not a secret. */
function deviceId(): string {
  let id = localStorage.getItem(DEVICE_KEY)
  if (id === null) {
    id = crypto.randomUUID()
    localStorage.setItem(DEVICE_KEY, id)
  }
  return id
}

/** Moves this browser's push subscriptions to the current types; a failure waits for the next load. */
export function refreshPush(client: JmapClient): void {
  const id = localStorage.getItem(DEVICE_KEY)
  if (id === null || !('Notification' in window) || Notification.permission !== 'granted') return
  updatePushTypes(client, id).catch(() => {})
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

/** Settings → Notifications: opt in to new-mail notifications through Web Push and a JMAP PushSubscription. */
export function Notifications(): JSX.Element {
  const { model } = useApp()
  const [status, setStatus] = useState('')
  const key = vapidKey(model.client)
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  const permission = supported ? Notification.permission : 'denied'

  useEffect(() => {
    if (!supported) return
    const onMessage = (e: MessageEvent): void => {
      const m = e.data as { type?: string; id?: string; code?: string }
      if (m.type !== 'push-verify' || !m.id || !m.code) return
      verifyPush(model.client, m.id, m.code).then(
        () => setStatus('Notifications are on'),
        (err) => setStatus(errorText(err)),
      )
    }
    navigator.serviceWorker.addEventListener('message', onMessage)
    return () => navigator.serviceWorker.removeEventListener('message', onMessage)
  }, [model, supported])

  const enable = async (): Promise<void> => {
    if (key === null) return
    setStatus('Asking…')
    try {
      if ((await Notification.requestPermission()) !== 'granted') {
        setStatus('Notifications are blocked in this browser')
        return
      }
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
      const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } }
      await registerPush(model.client, { endpoint: json.endpoint, keys: json.keys }, deviceId())
      setStatus('Waiting for the server to confirm…')
    } catch (err) {
      setStatus(errorText(err))
    }
  }

  return (
    <div class="card">
      <h2>Notifications</h2>
      {!supported ? <p>{unsupported()}</p> : null}
      {supported && key === null ? <p>This server does not offer Web Push.</p> : null}
      {supported && key !== null ? (
        <>
          <p>
            Get a notification when new mail arrives, even when the webmail is closed. Selecting it opens the message.
          </p>
          <div class="form-foot">
            <button type="button" class="primary" disabled={permission === 'denied'} onClick={() => enable()}>
              Turn on notifications
            </button>
            <span class="muted" aria-live="polite">
              {permission === 'denied' ? 'Notifications are blocked in this browser' : status}
            </span>
          </div>
        </>
      ) : null}
    </div>
  )
}

function unsupported(): string {
  const env = {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: (navigator as { standalone?: boolean }).standalone === true,
    displayStandalone: matchMedia('(display-mode: standalone)').matches,
  }
  return needsHomeScreen(env)
    ? 'On iPhone and iPad, add this page to your Home Screen (Share → Add to Home Screen) and open it from there to get notifications.'
    : 'This browser cannot show push notifications.'
}
