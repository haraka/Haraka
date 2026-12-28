import type { JSX } from 'preact'
import type { Translator } from 'haraka/i18n'
import { useEffect, useState } from 'preact/hooks'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import {
  finishPendingVerify,
  type PushRegistration,
  needsHomeScreen,
  registerPush,
  unregisterPush,
  vapidKey,
  type VerifyStore,
  verifyPush,
} from '../../src/webmail/push.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { appBadge } from './app-badge.ts'
import { useApp } from './hooks.ts'
import { idbRequest } from './idb.ts'
import { useT } from './i18n.tsx'
import { notificationsText } from './notifications.i18n.ts'
import { onReturn } from './page-return.ts'
import { pushOff, setPushOff } from './push-off.ts'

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

/** Told how each verification the page finishes goes: under way, done (null), or what went wrong. */
type Progress =
  | { readonly kind: 'confirming' }
  | { readonly kind: 'done' }
  | { readonly kind: 'failed'; readonly error: string }
const verified = new Set<(p: Progress) => void>()
const tellAll = (p: Progress): void => {
  for (const tell of verified) tell(p)
}

/** The verification push the service worker kept for this page (sw.ts `keepVerify`). */
const keptVerify: VerifyStore = {
  read: async () =>
    ((await idbRequest('webmail-prefs', 'prefs', 'readonly', (s) => s.get('pendingVerify'))) as never) ?? null,
  clear: async () => {
    await idbRequest('webmail-prefs', 'prefs', 'readwrite', (s) => s.delete('pendingVerify'))
  },
}

/** After a subscription is made, looks for the kept verification every two seconds for two minutes. */
function awaitKept(client: JmapClient): void {
  const until = Date.now() + 120_000
  const timer = setInterval(() => {
    if (Date.now() > until) return clearInterval(timer)
    checkKept(client).then(
      (done) => done && clearInterval(timer),
      () => {},
    )
  }, 2000)
}

/** Finishes a verification the worker kept, when the message to the page was lost; true when one was finished. */
async function checkKept(client: JmapClient): Promise<boolean> {
  try {
    if (!(await finishPendingVerify(client, keptVerify))) return false
    tellAll({ kind: 'done' })
    return true
  } catch (err) {
    tellAll({ kind: 'failed', error: errorText(err) })
    return false
  }
}

/**
 * On load: finishes the verifications the service worker passes on, and keeps the server's subscription in step with
 * the browser's (a new endpoint, the types, the expiry); a failure waits for the next load. Returns the cleanup.
 */
export function refreshPush(client: JmapClient): () => void {
  if (!('serviceWorker' in navigator) || !('Notification' in window)) return () => {}
  const onMessage = (e: MessageEvent): void => {
    const m = e.data as { type?: string; id?: string; code?: string }
    if (m.type !== 'push-verify' || !m.id || !m.code) return
    tellAll({ kind: 'confirming' })
    verifyPush(client, m.id, m.code).then(
      () => tellAll({ kind: 'done' }),
      (err) => tellAll({ kind: 'failed', error: errorText(err) }),
    )
  }
  navigator.serviceWorker.addEventListener('message', onMessage)
  // WebKit holds a page's messages from its worker until it is told to start: addEventListener does not do it.
  navigator.serviceWorker.startMessages?.()
  checkKept(client).catch(() => {})
  let syncing = false
  const sync = (): void => {
    if (syncing || pushOff() || Notification.permission !== 'granted' || vapidKey(client) === null) return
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
  const stop = onReturn(() => {
    sync()
    checkKept(client).catch(() => {})
  })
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

/** What the status line shows: a message of the catalog, or the text of an error. */
type Status =
  | ''
  | 'on'
  | 'off'
  | 'confirming'
  | 'asking'
  | 'turningOff'
  | 'blocked'
  | 'waiting'
  | { readonly error: string }

/** Settings → Notifications: opt in to new-mail notifications through Web Push and a JMAP PushSubscription. */
export function Notifications(): JSX.Element {
  const { model } = useApp()
  const t = useT(notificationsText)
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  const permission = supported ? Notification.permission : 'denied'
  const [status, setStatus] = useState<Status>(() =>
    permission === 'granted' && registered() !== null ? 'on' : pushOff() ? 'off' : '',
  )
  const key = vapidKey(model.client)

  useEffect(() => {
    const tell = (p: Progress): void =>
      setStatus(p.kind === 'failed' ? { error: p.error } : p.kind === 'confirming' ? 'confirming' : 'on')
    verified.add(tell)
    return () => {
      verified.delete(tell)
    }
  }, [])

  const enable = async (): Promise<void> => {
    if (key === null) return
    setStatus('asking')
    try {
      const answer = await Notification.requestPermission()
      if (answer !== 'granted') {
        // a closed prompt answers 'default': a later click asks again
        setStatus(answer === 'denied' ? 'blocked' : '')
        return
      }
      const reg = await navigator.serviceWorker.ready
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
      const created = await register(model.client, sub)
      setPushOff(false)
      if (created) {
        setStatus('waiting')
        awaitKept(model.client)
      } else setStatus('on')
      appBadge.again()
    } catch (err) {
      setStatus({ error: errorText(err) })
    }
  }

  const disable = async (): Promise<void> => {
    setStatus('turningOff')
    try {
      await unregisterPush(model.client, deviceId())
      // a verification the worker kept names the subscription just destroyed
      await keptVerify.clear()
      localStorage.removeItem(REGISTERED_KEY)
      setPushOff(true)
      const reg = await navigator.serviceWorker.ready
      await (await reg.pushManager.getSubscription())?.unsubscribe()
      setStatus('off')
    } catch (err) {
      setStatus({ error: errorText(err) })
    }
  }

  const shown = permission === 'denied' ? 'blocked' : status
  const subscribed = permission === 'granted' && registered() !== null
  return (
    <div class="card">
      <h2>{t('title')}</h2>
      {!supported ? <p>{unsupported(t)}</p> : null}
      {supported && key === null ? <p>{t('unavailable')}</p> : null}
      {supported && key !== null ? (
        <>
          <p>{t('intro')}</p>
          <div class="form-foot">
            {subscribed ? (
              <button type="button" onClick={() => disable()}>
                {t('disable')}
              </button>
            ) : (
              <button type="button" class="primary" disabled={permission === 'denied'} onClick={() => enable()}>
                {t('enable')}
              </button>
            )}
            <span class="muted" aria-live="polite">
              {typeof shown === 'object' ? shown.error : shown === '' ? '' : t(STATUS_KEYS[shown])}
            </span>
          </div>
        </>
      ) : null}
      <AppIconCount />
    </div>
  )
}

const STATUS_KEYS = {
  on: 'status.on',
  off: 'status.off',
  turningOff: 'status.turningOff',
  confirming: 'status.confirming',
  asking: 'status.asking',
  blocked: 'status.blocked',
  waiting: 'status.waiting',
} as const

/** The setting for the unread count on the app icon; absent where the browser has no Badging API. */
function AppIconCount(): JSX.Element | null {
  const t = useT(notificationsText)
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
        {t('badge.label')}
      </label>
      <p class="muted">{t('badge.help')}</p>
    </>
  )
}

function unsupported(t: Translator<typeof notificationsText.en>['t']): string {
  const env = {
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    standalone: (navigator as { standalone?: boolean }).standalone === true,
    displayStandalone: matchMedia('(display-mode: standalone)').matches,
  }
  return needsHomeScreen(env) ? t('unsupported.homeScreen') : t('unsupported.browser')
}
