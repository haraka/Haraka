import { createHash } from 'node:crypto'
import type { Cancellable } from 'haraka/core'
import type { DirectoryBackend } from '#auth'
import type { StoreService } from '#store'
import { type ArchivedMessage, ArchiveMailbox, type ArchiveThread, monthOf } from './archive.ts'
import { bodyHtml } from './archive-html.ts'
import { archiveScript } from './archive-script.ts'
import { article, type Frame, html, monthName, obscure, page, searchResults, threadList } from './archive-render.ts'
import { archiveSegment, archiveUrl } from './archive-url.ts'
import type { ListEngine } from './engine.ts'
import type { ListSettings } from './settings.ts'
import type { ListStore } from './store.ts'

export interface ListsArchiveOptions {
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
const MARKUP = '3'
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

const plain = (title: string, text: string, status: number) =>
  respond(page({ title, base: '' }, title, `<p>${text}</p>`), status, { 'cache-control': 'no-store' })

const notFound = () => plain('Not found', 'There is no archive here.', 404)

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
    let address: string
    try {
      address = decodeURIComponent(rawList).toLowerCase()
    } catch {
      return notFound()
    }
    const r = await o.directory.resolveAddress(address, signal).catch(() => null)
    if (r?.type !== 'list' || !r.list.emails.includes(address)) return notFound()
    const settings = await o.store.settings(r.list.id, signal)
    if (!settings?.archive || settings.archiveAccess === 'off') return notFound()
    const base = archiveUrl('', address)
    if (rest.length === 0) return new Response(null, { status: 301, headers: { location: base } })
    if (rest.length === 1 && rest[0] === 'archive.js') return serveScript(request)
    if (settings.archiveAccess === 'members') {
      const viewer = (await o.viewer?.(request, signal)) ?? null
      // the session cookie is SameSite=Strict: a link followed from a mail app arrives without it, a click here has it
      if (viewer === null)
        return plain(
          'Members only',
          `This archive is for members of ${html(address)}. <a href="/webmail/">Sign in</a>, then <a href="${html(url.pathname)}">open it again</a>.`,
          403,
        )
      if (!(await o.engine.member(r.list.id, viewer, signal)))
        return plain('Members only', `This archive is for members of ${html(address)}.`, 403)
    }
    const account = r.list.account
    const box = account === null ? null : await ArchiveMailbox.open(o.mail, account, signal)
    if (!box) return notFound()
    let streaming = false
    try {
      const title = r.list.displayName || address
      const etag = `"${tag(box, settings, title)}"`
      const caching = {
        etag,
        'cache-control': `${settings.archiveAccess === 'public' ? 'public' : 'private'}, no-cache`,
        ...(settings.archiveAccess === 'members' && { vary: 'cookie, authorization' }),
      }
      if ((request.headers.get('if-none-match') ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === etag))
        return new Response(null, { status: 304, headers: caching })
      const query = url.searchParams.get('q')?.slice(0, MAX_QUERY).trim() ?? ''
      const f: Frame = { title, base, query }
      let scripted = false
      const ok = (heading: string, body: string) =>
        respond(page({ ...f, script: scripted }, heading, body), 200, caching)
      const render = async (uid: ArchivedMessage['uid']) => {
        const body = await box.body(uid, signal)
        scripted ||= body.html.length > 0
        return bodyHtml(body)
      }
      const [first = '', second] = rest
      if (first === '' && rest.length === 1) {
        const months = await monthsOf(account as string, box, signal)
        const description = settings.description ? `<p>${html(settings.description)}</p>` : ''
        return ok(
          title,
          `${description}${
            months.length === 0
              ? '<p class="muted">No posts yet.</p>'
              : `<table><thead><tr><th>Month</th><th class="n">Posts</th><th>Download</th></tr></thead><tbody>${months
                  .map(
                    ({ month, count }) =>
                      `<tr><td><a href="${base}${month}">${monthName(month)}</a></td><td class="n">${count}</td>` +
                      `<td><a href="${base}${month}.mbox">mbox</a></td></tr>`,
                  )
                  .join('')}</tbody></table>`
          }`,
        )
      }
      if (rest.length === 1 && MONTH.test(first)) {
        const threads = await box.threads(first, signal)
        if (threads.length === 0) return notFound()
        return ok(
          monthName(first),
          `<p class="meta"><a href="${base}${first}.mbox">Download ${first}.mbox</a></p>${threadList(f, threads)}`,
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
        if (!query) return ok('Search', '<p class="muted">Type a word or phrase to look for.</p>')
        const found = await box.search(query, MAX_RESULTS, signal)
        return ok(`Search: ${query}`, searchResults(f, found))
      }
      if ((first === 'msg' || first === 'thread') && second !== undefined && rest.length === 2) {
        let id: string
        try {
          id = decodeURIComponent(second)
        } catch {
          return notFound()
        }
        const message = id && id.length <= 998 ? await box.find(id, signal) : null
        if (!message) return notFound()
        const month = monthOf(message.date)
        const subjectOf = (m: ArchivedMessage) => obscure(m.subject.trim() || '(no subject)')
        if (first === 'msg')
          return ok(
            subjectOf(message),
            `${article(f, message, await render(message.uid), 0, false)}` +
              `<p class="meta"><a href="${html(`${base}thread/${archiveSegment(id)}`)}">Whole thread</a> · ` +
              `<a href="${base}${month}">${monthName(month)}</a></p>`,
          )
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
        const more =
          shown > MAX_THREAD_BODIES
            ? `<p class="muted">The first ${MAX_THREAD_BODIES} of ${shown} posts are shown; all of them:</p>${threadList(f, threads)}`
            : ''
        return ok(subjectOf(root ?? message), posts.join('') + more)
      }
      return notFound()
    } finally {
      if (!streaming) await box.close()
    }
  }
}

function tag(box: ArchiveMailbox, s: ListSettings, title: string): string {
  const { uidValidity, highestModseq } = box.status
  const page = createHash('sha256')
    .update(JSON.stringify([MARKUP, s, title]))
    .digest('base64url')
    .slice(0, 16)
  return `${uidValidity}-${highestModseq}-${page}`
}
