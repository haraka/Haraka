import { createHash } from 'node:crypto'
import type { Cancellable } from 'haraka/core'
import { type DisplayLocale, formatNumber } from 'haraka/i18n'
import type { DirectoryBackend } from '#auth'
import type { StoreService } from '#store'
import { type ArchivedMessage, ArchiveMailbox, type ArchiveThread, monthOf } from './archive.ts'
import { bodyHtml } from './archive-html.ts'
import { archiveScript } from './archive-script.ts'
import {
  article,
  type Frame,
  html,
  monthName,
  link,
  obscure,
  page,
  paragraph,
  sayIn,
  sayWith,
  searchResults,
  subjectOf,
  textIn,
  threadList,
} from './archive-render.ts'
import { archiveSegment, archiveUrl } from './archive-url.ts'
import type { ListEngine } from './engine.ts'
import { type PageLanguage, type PageLanguageOptions, pageLanguage } from './page-language.ts'
import type { ListSettings } from './settings.ts'
import type { ListStore } from './store.ts'

export interface ListsArchiveOptions extends PageLanguageOptions {
  readonly engine: Pick<ListEngine, 'member'>
  readonly store: ListStore
  readonly directory: Pick<DirectoryBackend, 'principal' | 'resolveAddress'>
  readonly mail: StoreService
  /** The signed-in reader's addresses (the `/auth` session cookie), else null; members-only archives ask for it. */
  readonly viewer?: (request: Request, signal: Cancellable) => Promise<readonly string[] | null>
  /** The archive script's bytes; default `archiveScript`, loaded on the first request for it. */
  readonly script?: () => Promise<Uint8Array<ArrayBuffer>>
}

/** Part of every ETag, so pages cached before a change to the markup are not served again. */
const MARKUP = '4'
const MAX_QUERY = 200
const MAX_RESULTS = 100
/** A longer thread shows its first posts in full and lists the rest. */
const MAX_THREAD_BODIES = 50
const MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/

const CSP =
  "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

function respond(
  body: string | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array> | null,
  status: number,
  headers: Record<string, string>,
) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      ...headers,
    },
  })
}

const plain = (language: PageLanguage, title: string, text: string, status: number) =>
  respond(page({ locale: language.locale, title, base: '' }, title, `<p>${text}</p>`), status, {
    ...language.headers,
    'cache-control': 'no-store',
  })

const notFound = (language: PageLanguage) =>
  plain(language, textIn(language.locale)('page.notFound'), sayIn(language.locale)('archive.notFound'), 404)

const asctime = (ms: number) => {
  const [day, , mon, year, time] = new Date(ms).toUTCString().replace(',', '').split(' ') as string[]
  return `${day} ${mon} ${String(new Date(ms).getUTCDate()).padStart(2, ' ')} ${time} ${year}`
}

/** Header fields whose `<id@host>` values are not addresses: obscuring them would break threading on import. */
const ID_FIELDS = /^(?:message-id|in-reply-to|references|resent-message-id|content-id):/i

/** One mboxrd entry (CRLF made LF, `From ` lines quoted); a public archive gets its addresses obscured. */
export function mboxEntry(date: number, bytes: Uint8Array, obscured: boolean): string {
  let text = Buffer.from(bytes).toString('latin1').replaceAll('\r\n', '\n')
  if (obscured) {
    const split = text.indexOf('\n\n')
    const head = split < 0 ? text : text.slice(0, split)
    const fields = head.split(/\n(?![ \t])/).map((f) => (ID_FIELDS.test(f) ? f : obscure(f, '...')))
    text = fields.join('\n') + (split < 0 ? '' : obscure(text.slice(split), '...'))
  }
  text = text.replace(/^(>*From )/gm, '>$1')
  return `From MAILER-DAEMON ${asctime(date)}\n${text}${text.endsWith('\n') ? '' : '\n'}\n`
}

/** A month's mbox, one entry per post; the mailbox closes when it ends, fails or is cancelled. */
async function* mbox(box: ArchiveMailbox, month: string, obscured: boolean, signal: Cancellable) {
  try {
    for await (const m of box.raw(month, signal)) yield Buffer.from(mboxEntry(m.date, m.bytes, obscured), 'latin1')
  } finally {
    await box.close()
  }
}

/**
 * The web archive under `/lists/<list address>/archive/`: months, a month's threads, a thread, a message by its
 * Message-ID, search, and a month as mbox. Server-rendered; a page with an HTML post loads `archive.js`, which shows
 * it sanitised in place of its text. Each page's ETag follows the mailbox's MODSEQ.
 */
export function listsArchiveHandler(o: ListsArchiveOptions) {
  // counting the months reads every post: once per change of the mailbox, as its status tells. One entry per list
  // with a web archive, so the operator's list count bounds it.
  const monthCounts = new Map<
    string,
    { readonly at: string; readonly months: Awaited<ReturnType<ArchiveMailbox['months']>> }
  >()
  const monthsOf = async (account: string, box: ArchiveMailbox, signal: Cancellable) => {
    const at = `${box.status.uidValidity}-${box.status.highestModseq}`
    const hit = monthCounts.get(account)
    if (hit?.at === at) return hit.months
    const counted = await box.months(signal)
    monthCounts.set(account, { at, months: counted })
    return counted
  }
  let script: Promise<{ body: Uint8Array<ArrayBuffer>; etag: string }> | undefined
  const serveScript = async (request: Request) => {
    script ??= (o.script ?? archiveScript)().then((body) => ({
      body,
      etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
    }))
    const { body, etag } = await script
    const headers = { etag, 'cache-control': 'public, no-cache', 'content-type': 'text/javascript; charset=utf-8' }
    if (request.headers.get('if-none-match') === etag) return respond(null, 304, headers)
    return respond(body, 200, headers)
  }
  return async (request: Request, signal: Cancellable): Promise<Response> => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { allow: 'GET' } })
    const url = new URL(request.url)
    const [, , rawList = '', , ...rest] = url.pathname.split('/')
    // a list that has no archive answers like one that does not exist, so its language must not show
    const visitor = await pageLanguage(o, request, null, signal)
    let address: string
    try {
      address = decodeURIComponent(rawList).toLowerCase()
    } catch {
      return notFound(visitor)
    }
    const r = await o.directory.resolveAddress(address, signal).catch(() => null)
    if (r?.type !== 'list' || !r.list.emails.includes(address)) return notFound(visitor)
    const settings = await o.store.settings(r.list.id, signal)
    if (!settings?.archive || settings.archiveAccess === 'off') return notFound(visitor)
    const language = await pageLanguage(o, request, { address, language: settings.language }, signal)
    const { locale } = language
    const say = sayIn(locale)
    const base = archiveUrl('', address)
    if (rest.length === 0) return new Response(null, { status: 301, headers: { location: base } })
    if (rest.length === 1 && rest[0] === 'archive.js') return serveScript(request)
    if (settings.archiveAccess === 'members') {
      const viewer = (await o.viewer?.(request, signal)) ?? null
      // the session cookie is SameSite=Strict: a link followed from a mail app arrives without it, a click here has it
      if (viewer === null) {
        const [signIn, reopen] = [say('members.signin.link'), say('members.reopen.link')]
        return plain(
          language,
          textIn(locale)('members.title'),
          sayWith(
            locale,
            'members.signin',
            { signIn: link('/webmail/', signIn), reopen: link(url.pathname, reopen) },
            { address },
          ),
          403,
        )
      }
      if (!(await o.engine.member(r.list.id, viewer, signal)))
        return plain(language, textIn(locale)('members.title'), say('members.closed', { address }), 403)
    }
    const account = r.list.account
    const box = account === null ? null : await ArchiveMailbox.open(o.mail, account, signal)
    if (!box) return notFound(visitor)
    let streaming = false
    try {
      const title = r.list.displayName || address
      const etag = `"${tag(box, settings, title, locale)}"`
      const caching = {
        etag,
        'cache-control': `${settings.archiveAccess === 'public' ? 'public' : 'private'}, no-cache`,
        'content-language': language.headers['content-language'],
        vary: settings.archiveAccess === 'members' ? 'Accept-Language, cookie, authorization' : 'Accept-Language',
      }
      if ((request.headers.get('if-none-match') ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === etag))
        return new Response(null, { status: 304, headers: caching })
      const query = url.searchParams.get('q')?.slice(0, MAX_QUERY).trim() ?? ''
      const f: Frame = { locale, title, base, query }
      let scripted = false
      const ok = (heading: string, body: string) =>
        respond(page({ ...f, script: scripted }, heading, body), 200, caching)
      const render = async (uid: ArchivedMessage['uid']) => {
        const body = await box.body(uid, signal)
        scripted ||= body.html.length > 0
        return bodyHtml(body, locale)
      }
      const [first = '', second] = rest
      if (first === '' && rest.length === 1) {
        const months = await monthsOf(account as string, box, signal)
        const description = settings.description ? paragraph(html(settings.description)) : ''
        const [month, posts, download] = [say('archive.month'), say('archive.posts'), say('archive.download')]
        const table = `<table><thead><tr><th>${month}</th><th class="n">${posts}</th><th>${download}</th></tr></thead>`
        const rows = months.map(
          (m) =>
            `<tr><td><a href="${base}${m.month}">${html(monthName(m.month, locale))}</a></td><td class="n">${formatNumber(locale, m.count)}</td>` +
            `<td><a href="${base}${m.month}.mbox">mbox</a></td></tr>`,
        )
        return ok(
          title,
          description +
            (months.length === 0
              ? paragraph(say('archive.empty'), 'muted')
              : `${table}<tbody>${rows.join('')}</tbody></table>`),
        )
      }
      if (rest.length === 1 && MONTH.test(first)) {
        const threads = await box.threads(first, signal)
        if (threads.length === 0) return notFound(visitor)
        const download = say('archive.month.download', { file: `${first}.mbox` })
        return ok(
          monthName(first, locale),
          paragraph(`<a href="${base}${first}.mbox">${download}</a>`, 'meta') + threadList(f, threads),
        )
      }
      if (rest.length === 1 && first.endsWith('.mbox') && MONTH.test(first.slice(0, -5))) {
        const month = first.slice(0, -5)
        const entries = mbox(box, month, settings.archiveAccess === 'public', signal)
        const body = new ReadableStream<Uint8Array>({
          async pull(c) {
            const next = await entries.next()
            if (next.done) c.close()
            else c.enqueue(next.value)
          },
          async cancel() {
            await entries.return(undefined)
          },
        })
        streaming = true
        const name = `${address.slice(0, address.indexOf('@'))}-${month}.mbox`
        return respond(body, 200, {
          ...caching,
          'content-type': 'application/mbox',
          'content-disposition': `attachment; filename="${name.replace(/[^\w.@-]/g, '_')}"`,
        })
      }
      if (first === 'search' && rest.length === 1) {
        if (!query) return ok(textIn(locale)('search.title'), paragraph(say('search.prompt'), 'muted'))
        const found = await box.search(query, MAX_RESULTS, signal)
        return ok(textIn(locale)('search.heading', { query }), searchResults(f, found))
      }
      if ((first === 'msg' || first === 'thread') && second !== undefined && rest.length === 2) {
        let id: string
        try {
          id = decodeURIComponent(second)
        } catch {
          return notFound(visitor)
        }
        const message = id && id.length <= 998 ? await box.find(id, signal) : null
        if (!message) return notFound(visitor)
        const month = monthOf(message.date)
        if (first === 'msg') {
          const whole = say('message.thread')
          const links = `<a href="${html(`${base}thread/${archiveSegment(id)}`)}">${whole}</a> · <a href="${base}${month}">${html(monthName(month, locale))}</a>`
          return ok(
            subjectOf(message, locale),
            article(f, message, await render(message.uid), 0, false) + paragraph(links, 'meta'),
          )
        }
        const threads = await box.thread(message, signal)
        let shown = 0
        let root: ArchivedMessage | null = null
        const posts: string[] = []
        const walk = async (nodes: readonly ArchiveThread[], depth: number) => {
          for (const t of nodes) {
            root ??= t.message
            if (t.message && shown++ < MAX_THREAD_BODIES)
              posts.push(article(f, t.message, await render(t.message.uid), depth))
            await walk(t.children, depth + 1)
          }
        }
        await walk(threads, 0)
        const cut = say('thread.truncated', { shown: MAX_THREAD_BODIES, total: shown })
        const more = shown > MAX_THREAD_BODIES ? paragraph(cut, 'muted') + threadList(f, threads) : ''
        return ok(subjectOf(root ?? message, locale), posts.join('') + more)
      }
      return notFound(visitor)
    } finally {
      if (!streaming) await box.close()
    }
  }
}

/** The page's language is part of the tag: a cache holds one copy per language, and a copy in another is never reused. */
function tag(box: ArchiveMailbox, s: ListSettings, title: string, locale: DisplayLocale): string {
  const { uidValidity, highestModseq } = box.status
  const page = createHash('sha256')
    .update(JSON.stringify([MARKUP, s, title, locale]))
    .digest('base64url')
    .slice(0, 16)
  return `${uidValidity}-${highestModseq}-${page}`
}
