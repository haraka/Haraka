import type { JSX } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { type PushRegistration, needsHomeScreen, registerPush, vapidKey, verifyPush } from '../../src/webmail/push.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { appBadge } from './app-badge.ts'
import { useApp } from './hooks.ts'
import { onReturn } from './page-return.ts'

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

const REGISTERED_KEY = 'webmail.push'

function registered(): PushRegistration | null {
  return JSON.parse(localStorage.getItem(REGISTERED_KEY) ?? 'null') as PushRegistration | null
}

/** Makes the browser's push subscription this device's one subscription on the server; true when it is new. */
async function register(client: JmapClient, browser: PushSubscription): Promise<boolean> {
  const json = browser.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } }
  const { registration, created } = await registerPush(
    client,
    { endpoint: json.endpoint, keys: json.keys },
    deviceId(),
    registered(),
  )
  localStorage.setItem(REGISTERED_KEY, JSON.stringify(registration))
  return created
}

/** Told the outcome of each verification the page finishes: null, or what went wrong. */
const verified = new Set<(error: string | null) => void>()

/**
 * On load: finishes the verifications the service worker passes on, and keeps the server's subscription in step with
 * the browser's (a new endpoint, the types, the expiry); a failure waits for the next load. Returns the cleanup.
 */
export function refreshPush(client: JmapClient): () => void {
  if (!('serviceWorker' in navigator) || !('Notification' in window)) return () => {}
  const onMessage = (e: MessageEvent): void => {
    const m = e.data as { type?: string; id?: string; code?: string }
    if (m.type !== 'push-verify' || !m.id || !m.code) return
    verifyPush(client, m.id, m.code).then(
      () => {
        for (const tell of verified) tell(null)
      },
      (err) => {
        for (const tell of verified) tell(errorText(err))
      },
    )
  }
  navigator.serviceWorker.addEventListener('message', onMessage)
  let syncing = false
  const sync = (): void => {
    if (syncing || Notification.permission !== 'granted' || vapidKey(client) === null) return
    syncing = true
    navigator.serviceWorker.ready
      .then((reg) => reg.pushManager.getSubscription())
      .then((browser) => browser && register(client, browser))
      .catch(() => {})
      .finally(() => {
        syncing = false
      })
  }
  sync()
  // a home-screen app resumes without a load
  const stop = onReturn(sync)
  return () => {
    navigator.serviceWorker.removeEventListener('message', onMessage)
    stop()
  }
}

function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const b64 = base64url.replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

/** Settings → Notifications: opt in to new-mail notifications through Web Push and a JMAP PushSubscription. */
export function Notifications(): JSX.Element {
  const { model } = useApp()
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  const permission = supported ? Notification.permission : 'denied'
  const [status, setStatus] = useState(() =>
    permission === 'granted' && registered() !== null ? 'Notifications are on' : '',
  )
  const key = vapidKey(model.client)

  useEffect(() => {
    const tell = (error: string | null): void => setStatus(error ?? 'Notifications are on')
    verified.add(tell)
    return () => {
      verified.delete(tell)
    }
  }, [])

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
      setStatus((await register(model.client, sub)) ? 'Waiting for the server to confirm…' : 'Notifications are on')
      appBadge.again()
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
            Get a notification when new mail arrives or a calendar alert goes off, even when the webmail is closed.
            Selecting it opens the message or the event's day.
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
      <AppIconCount />
    </div>
  )
}

/** The setting for the unread count on the app icon; absent where the browser has no Badging API. */
function AppIconCount(): JSX.Element | null {
  const [on, setOn] = useState<boolean | null>(null)
  useEffect(() => {
    appBadge.enabled().then(setOn)
  }, [])
  if (!appBadge.supported) return null
  return (
    <>
      <label class="check">
        <input
          type="checkbox"
          checked={on === true}
          disabled={on === null}
          onChange={(e) => {
            const next = e.currentTarget.checked
            setOn(next)
            appBadge.enable(next)
          }}
        />{' '}
        Show unread count on the app icon
      </label>
      <p class="muted">iPhone needs notifications allowed for the app.</p>
    </>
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
