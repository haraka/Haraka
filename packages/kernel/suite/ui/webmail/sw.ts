/// <reference lib="webworker" />
import { AuthClient } from '../../src/webmail/auth.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { CAPABILITY } from '../../src/webmail/jmap/types.ts'
import {
  fetchNewMail,
  type MailNotice,
  type PushAction,
  oneAtATime,
  openNotice,
  type PushMark,
  pushAction,
  pushNotices,
} from '../../src/webmail/push.ts'
import type { RuntimeConfig } from '../../src/webmail/runtime-config.ts'
import { cacheRule, SHELL } from '../../src/webmail/offline.ts'

/** The app script of this build (`build.ts` defines it). */
declare const BUILD: string

/**
 * The webmail's service worker: keeps the app shell for offline starts and turns Web Push messages (RFC 8030, JMAP
 * PushSubscription) into notifications.
 */
const sw = self as unknown as ServiceWorkerGlobalScope
const CACHE = `webmail-shell-${BUILD}`
const scope = new URL(sw.registration.scope)

sw.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL.map((f) => `./${f}`)))
      .then(() => sw.skipWaiting()),
  )
})

sw.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim()),
  )
})

sw.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  const rule = cacheRule(scope.pathname, url.pathname)
  if (e.request.method !== 'GET' || url.origin !== scope.origin || rule === null) return
  // Content-hashed files never change: cache first. The shell: network first, the cache when offline.
  if (rule === 'asset') {
    e.respondWith(
      caches.match(e.request).then(
        (hit) =>
          hit ??
          fetch(e.request).then((res) => {
            const copy = res.clone()
            if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, copy))
            return res
          }),
      ),
    )
    return
  }
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        const copy = res.clone()
        if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, copy))
        return res
      })
      .catch(async () => (await caches.match(e.request)) ?? (await caches.match('./')) ?? Response.error()),
  )
})

const inTurn = oneAtATime()

sw.addEventListener('push', (e) => {
  const action = pushAction(e.data?.text() ?? '', scope.href)
  if (action === null) return
  if (action.kind === 'verify') {
    // Only a page holds the JMAP session; it finishes the subscription.
    e.waitUntil(
      sw.clients.matchAll({ type: 'window' }).then((all) => {
        for (const c of all) c.postMessage({ type: 'push-verify', id: action.id, code: action.code })
      }),
    )
    return
  }
  // iOS revokes the subscription of a web app that receives a push without showing a notification
  // (userVisibleOnly), so every failure still shows the generic one. renotify false: a notice shown again replaces
  // the one with its tag silently.
  e.waitUntil(
    inTurn(() =>
      notices(action)
        .catch(() => [action])
        .then((shown) =>
          Promise.all(
            shown.map((n) =>
              sw.registration.showNotification(n.title, {
                body: n.body,
                tag: n.tag,
                renotify: false,
                data: n,
              } as RenotifyOptions),
            ),
          ),
        ),
    ),
  )
})

/** TypeScript's DOM types dropped `renotify` (Notifications API); Chromium still reads it. */
type RenotifyOptions = NotificationOptions & { readonly renotify: boolean }

/** The whole lookup's budget, well inside the push event's lifetime. */
const LOOKUP_MS = 4000

/**
 * The notifications for the new mail in the accounts of the push that the user can read. Signs in as the page does:
 * the session cookie, and the CSRF token `GET <authUrl>/session` returns for it.
 */
async function notices(action: Extract<PushAction, { kind: 'notify' }>): Promise<MailNotice[]> {
  const signal = AbortSignal.timeout(LOOKUP_MS)
  const config = (await (
    (await caches.match('./config.json')) ?? (await fetch('./config.json', { signal }))
  ).json()) as RuntimeConfig
  // Basic sign-in keeps its credentials in the page's memory only.
  if (config.auth !== 'cookie') throw new Error('no session in the worker')
  const auth = new AuthClient(config.authUrl, { fetch: (url, init) => fetch(url, { ...init, signal }) })
  const client = new JmapClient({ sessionUrl: config.sessionUrl, headers: auth.headers })
  const [user] = await Promise.all([auth.session(signal), client.connect(signal)])
  if (user === null) throw new Error('signed out')
  return pushNotices(
    action,
    {
      lookUp: async (account) => {
        const shared = client.session.accounts[account]
        if (shared === undefined || !(CAPABILITY.mail in shared.accountCapabilities)) return null
        const [mail, mark] = await Promise.all([
          fetchNewMail(client.forAccount(account), signal),
          marks('readonly', (s) => s.get(account)),
        ])
        return {
          mail,
          mark: (mark as PushMark | undefined) ?? null,
          name: account === client.ownAccountId ? null : shared.name,
        }
      },
      keep: async (account, mark) => {
        await marks('readwrite', (s) => s.put(mark, account))
      },
      shown: async (tag) => {
        const [shown] = await sw.registration.getNotifications({ tag })
        return (shown?.data as MailNotice | undefined) ?? null
      },
    },
    scope.href,
  )
}

/** One request on the IndexedDB store of push marks (PushMark, with its notice, by account id), settled when its transaction is. */
function marks(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('webmail-push', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('marks')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('marks', mode)
      const req = run(tx.objectStore('marks'))
      tx.oncomplete = () => {
        db.close()
        resolve(req.result)
      }
      tx.onerror = tx.onabort = () => {
        db.close()
        reject(tx.error)
      }
    }
  })
}

sw.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const url = (e.notification.data as { url?: string } | null)?.url ?? scope.href
  e.waitUntil(
    openNotice(url, scope.href, {
      matchAll: () => sw.clients.matchAll({ type: 'window', includeUncontrolled: true }),
      openWindow: (to) => sw.clients.openWindow(to),
    }),
  )
})
