/// <reference lib="webworker" />
import { pushAction } from '../../src/webmail/push.ts'

/**
 * The webmail's service worker: keeps the app shell for offline starts and turns Web Push messages (RFC 8030, JMAP
 * PushSubscription) into notifications. JMAP and sign-in requests are never cached.
 */
const sw = self as unknown as ServiceWorkerGlobalScope
const CACHE = 'webmail-shell-v1'
const scope = new URL(sw.registration.scope)

sw.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(['./', './config.json', './manifest.webmanifest', './icon.svg']))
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
  if (e.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return
  // Content-hashed files never change: cache first. Everything else: network first, the cache when offline.
  if (url.pathname.startsWith(`${scope.pathname}assets/`)) {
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
  e.waitUntil(
    sw.registration.showNotification(action.title, { body: action.body, tag: 'new-mail', data: { url: action.url } }),
  )
})

sw.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const url = (e.notification.data as { url?: string } | null)?.url ?? scope.href
  e.waitUntil(
    sw.clients.matchAll({ type: 'window' }).then((all) => {
      const open = all.find((c) => c.url.startsWith(scope.href))
      if (open) {
        open.navigate(url).catch(() => {})
        return open.focus()
      }
      return sw.clients.openWindow(url)
    }),
  )
})
