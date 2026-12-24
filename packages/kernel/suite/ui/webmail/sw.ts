/// <reference lib="webworker" />
import { AuthClient } from '../../src/webmail/auth.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { CAPABILITY } from '../../src/webmail/jmap/types.ts'
import {
  fetchNewMail,
  handleNotify,
  oneAtATime,
  openNotice,
  type PendingVerify,
  type PushIo,
  type PushMark,
  pushAction,
  showNotice,
} from '../../src/webmail/push.ts'
import type { RuntimeConfig } from '../../src/webmail/runtime-config.ts'
import { cacheRule, type LanguageChunks, prefetchCatalogs, SHELL } from '../../src/webmail/offline.ts'
import { LANGUAGE_PREF, workerLocale } from '../../src/webmail/sw-language.ts'
import { matchLocale, type Locale } from 'haraka/i18n'
import { swText } from '../../src/webmail/sw.i18n.ts'
import { appIcon } from './app-icon.ts'
import { idbRequest } from './idb.ts'
import { workerText } from './worker-text.ts'

/** The app script of this build (`build.ts` defines it). */
declare const BUILD: string
/** The French catalog chunks of this build (`build.ts` defines it). */
declare const CHUNKS: LanguageChunks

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
      .then((c) => c.addAll(SHELL.map((f) => `./${f}`)).then(() => keepCatalogs(c)))
      .then(() => sw.skipWaiting()),
  )
})

/** The catalogs of the language the page last wrote, kept for offline starts; a failure leaves the app in English offline. */
async function keepCatalogs(cache: Cache, locale?: Locale): Promise<void> {
  const stored = await idbRequest('webmail-prefs', 'prefs', 'readonly', (s) => s.get(LANGUAGE_PREF)).catch(() => null)
  await prefetchCatalogs(cache, locale ?? workerLocale(stored, sw.navigator.languages), CHUNKS).catch(() => {})
}

// the page tells the worker when the language changes: a worker already installed has not seen the new one
sw.addEventListener('message', (e) => {
  const m = e.data as { type?: unknown; locale?: unknown } | null
  const locale = typeof m?.locale === 'string' ? matchLocale(m.locale) : undefined
  if (m?.type === 'language' && locale) e.waitUntil(caches.open(CACHE).then((c) => keepCatalogs(c, locale)))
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
    // Only a page holds the JMAP session; it finishes the subscription. A page just installed is not yet controlled by
    // this worker. iOS treats a push that shows nothing as abuse, so the confirmation is a notice too.
    e.waitUntil(
      Promise.all([
        sw.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => {
          for (const c of all) c.postMessage({ type: 'push-verify', id: action.id, code: action.code })
        }),
        keepVerify({ id: action.id, code: action.code, at: Date.now() }),
        inTurn(async () => {
          const text = await workerText(swText, sw.navigator.languages)
          await showNotice(sw.registration, {
            title: text.t('verified.title'),
            body: text.t('verified.body'),
            tag: 'push-verified',
            url: `${scope.href}#/`,
          })
        }),
      ]),
    )
    return
  }
  if (action.kind === 'alert') {
    const { title, body, tag, url } = action
    e.waitUntil(inTurn(() => showNotice(sw.registration, { title, body, tag, url })))
    return
  }
  // iOS revokes the subscription of a web app that receives a push without showing a notification
  // (userVisibleOnly), so every failure still shows the generic one.
  e.waitUntil(
    inTurn(async () =>
      handleNotify(
        action,
        lookups,
        sw.registration,
        appIcon(sw.navigator),
        scope.href,
        await workerText(swText, sw.navigator.languages),
      ),
    ),
  )
})

/** The page may be closed or not listening when the push comes: it finds the verification here when it next looks. */
function keepVerify(pending: PendingVerify): Promise<void> {
  return idbRequest('webmail-prefs', 'prefs', 'readwrite', (store) => store.put(pending, 'pendingVerify')).then(
    () => {},
    () => {},
  )
}

/** The whole lookup's budget, well inside the push event's lifetime. */
const LOOKUP_MS = 4000

/**
 * The lookups of a push into the accounts of the push that the user can read. Signs in as the page does: the session
 * cookie, and the CSRF token `GET <authUrl>/session` returns for it.
 */
async function lookups(): Promise<PushIo> {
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
  return {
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
  }
}

/** One request on the store of push marks (PushMark by account id). */
const marks = (mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest) =>
  idbRequest('webmail-push', 'marks', mode, run)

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
