import type { Cancellable, PrincipalId } from 'haraka/core'
import { HarakaError } from 'haraka/core'
import { type DisplayLocale, intlTag } from 'haraka/i18n'
import type { DirectoryBackend } from '#auth'
import { link, page as renderPage, paragraph, sayIn, sayWith, textIn } from './archive-render.ts'
import { archiveUrl, homepageUrl } from './archive-url.ts'
import type { ListEngine } from './engine.ts'
import type { RequestLimiter } from './limits.ts'
import type { ListArchive } from './list-archive.ts'
import { heldSummary, heldView } from './held-view.ts'
import { type PageLanguage, type PageLanguageOptions, pageLanguage } from './page-language.ts'
import { invalid, listAddress, listSettings, listSettingsDefaults } from './settings.ts'
import type { ListStore, SubscriberStatus } from './store.ts'

export interface ListsHttpOptions extends PageLanguageOptions {
  readonly engine: ListEngine
  readonly store: ListStore
  readonly directory: Pick<DirectoryBackend, 'principal' | 'resolveAddress'>
  /** Bounds the subscribe form; without it only the per-address cooldown holds. */
  readonly limiter?: RequestLimiter
  /** The pages' public origin (lists.ini `[main] url`), for the homepage URL the operator API gives. */
  readonly url: string
  /** Serves `/lists/<address>/archive/` (`listsArchiveHandler`); without it those pages are 404. */
  readonly archive?: (request: Request, signal: Cancellable) => Promise<Response>
  /** The archives in the lists' own accounts; without it `archive` cannot be turned on. */
  readonly listArchive?: Pick<ListArchive, 'setup' | 'posts'>
}

const html = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

const respond = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
      ...headers,
    },
  })

const page = (
  language: PageLanguage,
  title: string,
  body: string,
  status = 200,
  headers: Record<string, string> = {},
) =>
  respond(
    `<!doctype html><html lang="${intlTag(language.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
      `<title>${html(title)}</title></head><body style="font-family:system-ui;max-width:32rem;margin:3rem auto;padding:0 1rem">` +
      `<h1>${html(title)}</h1>${body}</body></html>`,
    status,
    { ...language.headers, ...headers },
  )

const form = (action: string, button: string, fields = '') =>
  `<form method="post" action="${html(action)}">${fields}<button type="submit">${html(button)}</button></form>`

/** Fields of a urlencoded or multipart form body; RFC 8058 clients send either. */
async function formOf(request: Request): Promise<URLSearchParams> {
  const type = request.headers.get('content-type') ?? ''
  if (/^multipart\/form-data/i.test(type) || /^application\/x-www-form-urlencoded/i.test(type)) {
    const data = await request.formData()
    const out = new URLSearchParams()
    for (const [k, v] of data) if (typeof v === 'string') out.append(k, v)
    return out
  }
  return new URLSearchParams()
}

/**
 * A form this site served, as the sign-in form checks it: a browser posting from another site (a page that makes each
 * visitor submit the form, so the requests come from many IPs) sends a foreign Origin or `Sec-Fetch-Site`.
 */
function sameOrigin(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin')
  if (origin) return origin === url.origin
  const site = request.headers.get('sec-fetch-site')
  return site === null || site === 'same-origin' || site === 'none'
}

/** This URL with `?lang=` set: a form posts back in the language of the page that carries it, as the post has no list to take one from. */
function withLanguage(url: URL, locale: DisplayLocale): string {
  const query = new URLSearchParams(url.search)
  query.set('lang', locale)
  return `${url.pathname}?${query}`
}

const ARCHIVE_PATH = /^\/lists\/[^/]+\/archive(?:\/|$)/
const HOME_PATH = /^\/lists\/([^/@]*@[^/]*)(\/?)$/

/**
 * `/lists/<list address>/`, in the archive's look: name, description, the posting address in full (the list's own
 * address is public: every post carries it in List-Post), the archive
 * and a subscribe form for the double opt-in at `/lists/subscribe`. A list is public when its archive is: any other
 * list, known or not, gets the same 404.
 */
async function homepage(o: ListsHttpOptions, request: Request, raw: string, signal: Cancellable): Promise<Response> {
  // a list that is not public answers like one that does not exist, so its language must not show
  const visitor = await pageLanguage(o, request, null, signal)
  const notFound = () => page(visitor, textIn(visitor.locale)('page.notFound'), '', 404)
  let address: string
  try {
    address = decodeURIComponent(raw).toLowerCase()
  } catch {
    return notFound()
  }
  const r = await o.directory.resolveAddress(address, signal).catch(() => null)
  if (r?.type !== 'list' || !r.list.emails.includes(address)) return notFound()
  const settings = await o.store.settings(r.list.id, signal)
  if (settings?.archiveAccess !== 'public') return notFound()
  const language = await pageLanguage(o, request, { address, language: settings.language }, signal)
  const { locale } = language
  const say = sayIn(locale)
  const title = r.list.displayName || address
  const posts = o.archive && settings.archive ? ((await o.listArchive?.posts(r.list, signal)) ?? 0) : 0
  const archive = posts > 0 ? archiveUrl('', address) : ''
  const label = say('home.address')
  const subscribe =
    settings.subscription === 'open'
      ? form(
          `/lists/subscribe?lang=${locale}`,
          textIn(locale)('subscribe.button'),
          `<input type="hidden" name="l" value="${html(address)}"><label>${label} <input type="email" name="email" required></label> `,
        )
      : paragraph(say('home.closed'), 'muted')
  const posting = sayWith(locale, 'home.post', { address: `<strong>${html(address)}</strong>` })
  const read = say('home.archive')
  const heading = say('home.subscribe')
  return respond(
    renderPage(
      { locale, title, base: archive, wide: true },
      title,
      (settings.description ? paragraph(html(settings.description)) : '') +
        paragraph(posting) +
        (archive ? paragraph(link(archive, read)) : '') +
        `<h2>${heading}</h2>${subscribe}`,
      title,
    ),
    200,
    { ...language.headers, 'cache-control': 'no-cache' },
  )
}

/**
 * The public pages under `/lists`: RFC 8058 one-click unsubscribe (`POST`), confirmation links and a subscribe
 * form. A `GET` never changes anything: mail scanners and link previews fetch URLs from messages.
 */
export function listsPublicHandler(o: ListsHttpOptions) {
  return async (request: Request, signal: Cancellable, client?: { readonly ip: string }): Promise<Response> => {
    const url = new URL(request.url)
    if (o.archive && ARCHIVE_PATH.test(url.pathname)) return o.archive(request, signal)
    const home = request.method === 'GET' ? HOME_PATH.exec(url.pathname) : null
    if (home)
      return home[2]
        ? homepage(o, request, home[1] as string, signal)
        : new Response(null, { status: 301, headers: { location: `${url.pathname}/` } })
    const q = url.searchParams
    const post = request.method === 'POST'
    if (request.method !== 'GET' && !post) return new Response(null, { status: 405, headers: { allow: 'GET, POST' } })
    const visitor = await pageLanguage(o, request, null, signal)
    // RFC 8058 §3.2: one-click unsubscribe POSTs come from the mail provider, so only the forms served here are checked
    if (post && url.pathname !== '/lists/unsubscribe' && !sameOrigin(request, url)) {
      const t = textIn(visitor.locale)
      return page(visitor, t('page.forbidden'), paragraph(sayIn(visitor.locale)('page.forbidden.body')), 403)
    }
    const fields = post ? await formOf(request) : new URLSearchParams()
    const param = (k: string) => q.get(k) ?? fields.get(k) ?? ''
    switch (url.pathname) {
      case '/lists/unsubscribe': {
        const [list, address, mac] = [param('l'), param('a'), param('t')]
        // the link carries the list's id, which only the mail it came in names
        const principal = post ? null : await o.directory.principal(list as PrincipalId, signal).catch(() => null)
        const settings = principal?.kind === 'list' ? await o.store.settings(principal.id, signal) : null
        const language = settings
          ? await pageLanguage(o, request, { address: principal?.emails[0] ?? '', language: settings.language }, signal)
          : visitor
        const { locale } = language
        const t = textIn(locale)
        const say = sayIn(locale)
        if (!post)
          return page(
            language,
            t('unsubscribe.title'),
            paragraph(say('unsubscribe.ask', { address })) + form(withLanguage(url, locale), t('unsubscribe.button')),
          )
        const done = await o.engine.unsubscribe(list as PrincipalId, address, mac, signal)
        return done
          ? page(language, t('unsubscribe.done.title'), paragraph(say('unsubscribe.done', { address })))
          : page(language, t('unsubscribe.title'), paragraph(say('unsubscribe.invalid')), 400)
      }
      case '/lists/confirm': {
        const token = param('t')
        const valid = /^[0-9a-f]{32}$/i.test(token)
        // the token names the list, as the mail it came in did
        const pending = !post && valid ? await o.engine.peek(token, signal) : null
        const listed = pending ? await o.directory.principal(pending.list, signal).catch(() => null) : null
        const language = pending
          ? await pageLanguage(o, request, { address: listed?.emails[0] ?? '', language: pending.language }, signal)
          : visitor
        const { locale } = language
        const t = textIn(locale)
        const say = sayIn(locale)
        if (!post) return page(language, t('confirm.title'), form(withLanguage(url, locale), t('confirm.button')))
        const found = valid ? await o.engine.confirm(token, signal) : null
        const done = found?.action === 'subscribe' ? 'confirm.done.subscribe' : 'confirm.done.unsubscribe'
        return found
          ? page(language, t('confirm.done.title'), paragraph(say(done, { address: found.address })))
          : page(language, t('confirm.title'), paragraph(say('confirm.invalid')), 400)
      }
      case '/lists/subscribe': {
        const list = param('l')
        const email = param('email')
        // the form does not tell which lists exist: only a list with a public page lends it its language
        const r = post ? null : await o.directory.resolveAddress(list, signal).catch(() => null)
        const settings = r?.type === 'list' ? await o.store.settings(r.list.id, signal) : null
        const language =
          settings?.archiveAccess === 'public'
            ? await pageLanguage(o, request, { address: list.toLowerCase(), language: settings.language }, signal)
            : visitor
        const { locale } = language
        const t = textIn(locale)
        const say = sayIn(locale)
        const title = t('subscribe.title', { list })
        const label = say('subscribe.address')
        const input = `<input type="hidden" name="l" value="${html(list)}"><label>${label} <input type="email" name="email" required></label> `
        const button = t('subscribe.button')
        const action = `${url.pathname}?lang=${locale}`
        if (!post) return page(language, title, form(action, button, input))
        let address: string
        try {
          address = listAddress(email)
        } catch {
          return page(language, title, paragraph(say('subscribe.invalid')) + form(action, button, input), 400)
        }
        if (o.limiter && !(await o.limiter.admit({ ip: client?.ip ?? null, address }, signal)))
          return page(language, title, paragraph(say('subscribe.limit')), 429, {
            'retry-after': String(Math.ceil(o.limiter.windowMs / 1000)),
          })
        const target = await o.directory.resolveAddress(list, signal).catch(() => null)
        if (target?.type === 'list') await o.engine.request(target.list.id, address, 'subscribe', signal)
        // the same answer either way: the form does not tell who is subscribed or which lists exist
        return page(language, title, paragraph(say('subscribe.sent', { address })))
      }
    }
    return page(visitor, textIn(visitor.locale)('page.notFound'), '', 404)
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status })
const problem = (status: number, detail: string) => json({ type: 'about:blank', status, detail }, status)

/** The operator API under `/api/v1/lists` (the admin UI's Lists screens). */
export function listsAdminHandler(o: ListsHttpOptions) {
  let origin = o.url
  while (origin.endsWith('/')) origin = origin.slice(0, -1)
  return async (request: Request, signal: Cancellable): Promise<Response> => {
    const path = new URL(request.url).pathname.replace(/^\/api\/v1\/lists\/?/, '')
    const m = request.method
    try {
      const [rawId, sub, key, action] = path.split('/').map(decodeURIComponent)
      if (!rawId) {
        if (m !== 'GET') return problem(405, 'GET only')
        const [all, held] = await Promise.all([o.store.lists(signal), o.store.heldCounts(signal)])
        const items = []
        for (const s of all) {
          const p = await o.directory.principal(s.list, signal)
          items.push({
            ...s,
            address: p?.emails[0] ?? null,
            name: p?.displayName ?? p?.name ?? s.list,
            held: held.get(s.list) ?? 0,
          })
        }
        return json({ items })
      }
      const id = rawId as PrincipalId
      const principal = await o.directory.principal(id, signal)
      if (principal?.kind !== 'list') return problem(404, `no list principal ${id}`)
      if (sub === undefined) {
        if (m === 'GET') {
          const settings = await o.store.settings(id, signal)
          if (!settings) return problem(404, `${id} is not a mailing list`)
          const address = principal.emails[0] ?? ''
          const r = await o.directory.resolveAddress(address, signal)
          return json({
            settings,
            homepage: settings.archiveAccess === 'public' ? homepageUrl(origin, address) : null,
            members: r.type === 'list' ? r.members : [],
            subscribers: await o.store.subscribers(id, signal),
            held: (await o.store.held(id, signal)).map(heldSummary),
          })
        }
        if (m === 'PUT') {
          const body = (await request.json()) as Record<string, unknown>
          const base = (await o.store.settings(id, signal)) ?? listSettingsDefaults(id)
          const settings = listSettings(body ?? {}, base)
          if (settings.archive || base.archive) {
            if (!o.listArchive) throw invalid('archive: the mail store is not running')
            await o.listArchive.setup(principal, settings, signal)
          }
          await o.store.putSettings(settings, signal)
          return json(settings)
        }
        if (m === 'DELETE') {
          const settings = await o.store.settings(id, signal)
          // the subscribers go with the list, so does every share of its archive
          if (settings?.archive) await o.listArchive?.setup(principal, { ...settings, archive: false }, signal)
          return (await o.store.deleteList(id, signal))
            ? new Response(null, { status: 204 })
            : problem(404, 'not a mailing list')
        }
        return problem(405, 'GET, PUT or DELETE')
      }
      if (!(await o.store.settings(id, signal))) return problem(404, `${id} is not a mailing list`)
      if (sub === 'subscribers' && key) {
        const address = listAddress(key)
        if (m === 'PUT') {
          const status = ((await request.json()) as { status?: unknown })?.status ?? 'active'
          if (!['active', 'unsubscribed', 'disabled'].includes(status as string))
            return problem(400, 'status: active, unsubscribed or disabled')
          await o.store.setStatus(id, address, status as SubscriberStatus, signal)
          return new Response(null, { status: 204 })
        }
        if (m === 'DELETE')
          return (await o.store.removeSubscriber(id, address, signal))
            ? new Response(null, { status: 204 })
            : problem(404, 'no such subscriber')
        return problem(405, 'PUT or DELETE')
      }
      if (sub === 'held' && key && action === undefined && m === 'GET') {
        const post = await o.store.getHeld(id, key, signal)
        return post ? json(heldView(post)) : problem(404, 'no such held post')
      }
      if (sub === 'held' && key && (action === 'approve' || action === 'reject') && m === 'POST') {
        const done =
          action === 'approve' ? await o.engine.approve(id, key, signal) : await o.engine.reject(id, key, signal)
        return done ? new Response(null, { status: 204 }) : problem(404, 'no such held post')
      }
      return problem(404, 'not found')
    } catch (err) {
      if (err instanceof HarakaError && err.code === 'LIST_INVALID') return problem(400, err.message)
      if (err instanceof SyntaxError) return problem(400, 'the body is not JSON')
      if (err instanceof URIError) return problem(400, 'a malformed escape in the path')
      throw err
    }
  }
}
