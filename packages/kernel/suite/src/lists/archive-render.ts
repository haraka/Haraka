import { type DisplayLocale, formatDateWith, intlTag, type Part, type Translator } from 'haraka/i18n'
import type { ArchivedMessage, ArchiveThread } from './archive.ts'
import { archiveSegment } from './archive-url.ts'
import { listPages } from './pages.i18n.ts'

export const html = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)

type PageText = Translator<typeof listPages.en>['t']

/** The text of a page message in `locale`, as plain text. */
export const textIn = (locale: DisplayLocale): PageText => listPages.in(locale).t

/** The text of a page message, escaped whole: a value from outside needs no escaping of its own. */
export function sayIn(locale: DisplayLocale): PageText {
  const t = textIn(locale) as (...args: unknown[]) => string
  return ((...args: unknown[]) => html(t(...args))) as PageText
}

/** A message with elements in it: its text is escaped, each slot takes the HTML of its element. */
export function sayWith(
  locale: DisplayLocale,
  key: 'home.post' | 'members.signin',
  slots: Readonly<Record<string, string>>,
  values: Readonly<Record<string, string>> = {},
): string {
  return (listPages.in(locale).parts as (key: string, values: object) => Part[])(key, values)
    .map((part) => (typeof part === 'string' ? html(part) : (slots[part.slot] ?? '')))
    .join('')
}

export const paragraph = (inner: string, cls = '') => `<p${cls ? ` class="${cls}"` : ''}>${inner}</p>`

/** `text` is HTML already: a catalog text, escaped. */
export const link = (href: string, text: string) => `<a href="${html(href)}">${text}</a>`

const LOCAL = /[A-Za-z0-9._%+=-]/
const DOMAIN = /[A-Za-z0-9.-]/

/**
 * Addresses in `text` with most of the local part cut (`al…@example.com`): readers still see whose mail it is,
 * harvesters get no address. One forward scan; a scan back stops at the previous `@`.
 */
export function obscure(text: string, mark = '…'): string {
  let out = ''
  let last = 0
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    let start = at
    while (start > last && LOCAL.test(text[start - 1] as string)) start--
    let end = at + 1
    while (end < text.length && DOMAIN.test(text[end] as string)) end++
    while (text[end - 1] === '.') end--
    if (start === at || !text.slice(at + 1, end).includes('.')) continue
    const local = text.slice(start, at)
    out += `${text.slice(last, start)}${local.slice(0, Math.min(2, local.length - 1))}${mark}`
    last = at
  }
  return out + text.slice(last)
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"]+/g

function linkify(line: string): string {
  let out = ''
  let last = 0
  for (const m of line.matchAll(URL_IN_TEXT)) {
    let url = m[0]
    while (/[.,;:!?)\]'*]$/.test(url)) url = url.slice(0, -1)
    out += `${html(line.slice(last, m.index))}<a href="${html(url)}" rel="nofollow noopener noreferrer">${html(url)}</a>`
    last = m.index + url.length
  }
  return out + html(line.slice(last))
}

/** A text/plain body: addresses obscured, links made, quoted lines (`>`) set apart. */
export function textHtml(text: string): string {
  const lines = obscure(text).replace(/\r\n?/g, '\n').trimEnd().split('\n')
  return `<div class="text">${lines
    .map((l) => (l.startsWith('>') ? `<span class="q">${linkify(l)}</span>` : linkify(l)))
    .join('\n')}</div>`
}

/** Dates in the archive are UTC: the server does not know where a reader is. */
export const when = (ms: number, locale: DisplayLocale): string =>
  formatDateWith(locale, ms, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  })

export function monthName(month: string, locale: DisplayLocale): string {
  const [y, m] = month.split('-').map(Number) as [number, number]
  return formatDateWith(locale, Date.UTC(y, m - 1), { month: 'long', year: 'numeric', timeZone: 'UTC' })
}

export const author = (m: ArchivedMessage, locale: DisplayLocale) =>
  obscure(m.from.name ?? m.from.address ?? textIn(locale)('message.author.unknown'))

/** Levels of reply indent; deeper replies line up with the last level so a long thread fits a phone. */
const MAX_INDENT = 8

const CSS = `
:root{color-scheme:light dark;--fg:#1d1d1f;--muted:#5f6368;--bg:#fff;--line:#d8dadf;--link:#0b57d0;--quote:#6b5f00;--soft:#f4f5f7}
@media (prefers-color-scheme:dark){:root{--fg:#e8e8ea;--muted:#a0a4ab;--bg:#17181a;--line:#383a3f;--link:#8ab4f8;--quote:#d6c56b;--soft:#222326}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
a{color:var(--link)}
header,main,footer{max-width:52rem;margin:0 auto;padding:0 1rem}
body.wide header,body.wide main,body.wide footer{max-width:64rem}
header{display:flex;flex-wrap:wrap;gap:.5rem 1rem;align-items:center;justify-content:space-between;padding-top:1rem;padding-bottom:.75rem;border-bottom:1px solid var(--line)}
header .list{font-weight:600;text-decoration:none}
form.search{display:flex;gap:.4rem}
input,button{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:.3rem .6rem}
button{background:var(--soft);cursor:pointer}
h1{font-size:1.5rem;line-height:1.25;margin:1.25rem 0 .5rem;overflow-wrap:anywhere}
.muted,.meta{color:var(--muted)}
.meta{font-size:.9rem}
table{border-collapse:collapse;width:100%}
td,th{text-align:left;padding:.45rem .5rem;border-bottom:1px solid var(--line)}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}
ul.threads,ul.threads ul{list-style:none;margin:0;padding:0}
ul.threads ul{margin-left:1.1rem;padding-left:.7rem;border-left:2px solid var(--line)}
ul.threads ul.flat{margin-left:0;padding-left:0;border-left:0}
ul.threads li{margin:.35rem 0}
ul.threads>li{padding:.5rem 0;border-bottom:1px solid var(--line)}
article{border-bottom:1px solid var(--line);padding:1rem 0}
article.reply{margin-left:calc(var(--depth) * 1.1rem);padding-left:.8rem;border-left:2px solid var(--line)}
article h2{font-size:1.05rem;margin:0 0 .25rem}
.text{white-space:pre-wrap;overflow-wrap:anywhere;font:15px/1.5 ui-monospace,"SF Mono",Menlo,Consolas,monospace;margin-top:.75rem}
.text .q{color:var(--quote)}
iframe.html{display:block;width:100%;margin-top:.75rem;border:1px solid var(--line);border-radius:6px;background:#fff}
ul.files{margin:.75rem 0 0;padding-left:1.2rem;color:var(--muted)}
footer{padding-top:1rem;padding-bottom:2rem;font-size:.85rem;color:var(--muted)}
`.replace(/\n/g, '')

export interface Frame {
  /** The language of the page's text, dates and `<html lang>`. */
  readonly locale: DisplayLocale
  /** The list's name, shown in every page header. */
  readonly title: string
  /** `/lists/<address>/archive/`; '' for an error page, which links nowhere. */
  readonly base: string
  readonly query?: string
  /** The page has an HTML post: it loads the archive script. */
  readonly script?: boolean
  /** A short page (the list's homepage): wider, and its own addresses are shown in full. */
  readonly wide?: boolean
}

const nav = (f: Frame) => {
  const say = sayIn(f.locale)
  const [name, label, button] = [say('archive.name', { title: f.title }), say('search.label'), say('search.button')]
  return (
    `<a class="list" href="${html(f.base)}">${name}</a>` +
    `<form class="search" method="get" action="${html(f.base)}search" role="search">` +
    `<input type="search" name="q" value="${html(f.query ?? '')}" aria-label="${label}" maxlength="200">` +
    `<button type="submit">${button}</button></form>`
  )
}

/** An error page (no `base`) is titled by its heading; the archive's front page by the archive's name. */
function titleOf(f: Frame, heading: string): string {
  if (!f.base) return heading
  return heading === f.title ? textIn(f.locale)('archive.name', { title: f.title }) : `${heading} · ${f.title}`
}

export function page(f: Frame, heading: string, body: string, title = titleOf(f, heading)): string {
  const footer = f.wide ? '' : sayIn(f.locale)('archive.footer')
  return (
    `<!doctype html><html lang="${intlTag(f.locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
    `<meta name="color-scheme" content="light dark"><title>${html(title)}</title>` +
    `<style>${CSS}</style>${f.script ? `<script src="${html(f.base)}archive.js" defer></script>` : ''}</head>` +
    `<body${f.wide ? ' class="wide"' : ''}><header>${f.base ? nav(f) : ''}</header>` +
    `<main><h1>${html(heading)}</h1>${body}</main>` +
    `<footer>${footer}</footer></body></html>`
  )
}

export const messageHref = (f: Frame, m: ArchivedMessage) =>
  m.messageId === null ? null : `${f.base}msg/${archiveSegment(m.messageId)}`

export const subjectOf = (m: ArchivedMessage, locale: DisplayLocale) =>
  obscure(m.subject.trim() || textIn(locale)('message.subject.none'))

function entry(f: Frame, m: ArchivedMessage): string {
  const href = messageHref(f, m)
  const subject = html(subjectOf(m, f.locale))
  return `${href ? `<a href="${html(href)}">${subject}</a>` : subject} <span class="meta">${html(author(m, f.locale))}, ${html(when(m.date, f.locale))}</span>`
}

/** Nested lists of a thread tree; a missing parent shows as such. */
export function threadList(f: Frame, threads: readonly ArchiveThread[], depth = 0): string {
  if (threads.length === 0) return ''
  const cls = depth === 0 ? ' class="threads"' : depth > MAX_INDENT ? ' class="flat"' : ''
  return `<ul${cls}>${threads
    .map(
      (t) =>
        `<li>${t.message ? entry(f, t.message) : `<span class="muted">${sayIn(f.locale)('message.earlier')}</span>`}${threadList(f, t.children, depth + 1)}</li>`,
    )
    .join('')}</ul>`
}

export const searchResults = (f: Frame, found: readonly ArchivedMessage[]) =>
  found.length === 0
    ? paragraph(sayIn(f.locale)('search.none'), 'muted')
    : `<ul class="threads">${found.map((m) => `<li>${entry(f, m)}</li>`).join('')}</ul>`

/** One message with its rendered body (`archive-html.ts`). */
export function article(f: Frame, m: ArchivedMessage, body: string, depth = 0, heading = true): string {
  const href = messageHref(f, m)
  const from = m.from.name && m.from.address ? `${m.from.name} <${m.from.address}>` : author(m, f.locale)
  const permalink = href ? link(href, sayIn(f.locale)('message.permalink')) : ''
  return (
    `<article${depth ? ` class="reply" style="--depth:${Math.min(depth, MAX_INDENT)}"` : ''}>` +
    (heading ? `<h2>${html(subjectOf(m, f.locale))}</h2>` : '') +
    `<div class="meta">${html(obscure(from))} · ${html(when(m.date, f.locale))}` +
    (permalink ? ` · ${permalink}` : '') +
    `</div>${body}</article>`
  )
}
