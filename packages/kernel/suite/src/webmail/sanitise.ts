import type { Config, DOMPurify } from 'dompurify'
import { safeDecode } from './format.ts'

/**
 * Hostile-mail rendering (07 §8). The message HTML is sanitised with DOMPurify, then shown in an iframe with
 * `sandbox` (no scripts) whose document carries its own CSP; this module builds that document. Remote images load only
 * through the server's image proxy, once the reader allows them: DOMPurify removes or rewrites the URLs here, and the
 * frame CSP blocks anything missed.
 */
export interface SanitiseOptions {
  /** Rewrites remote images to the proxy; without it they are removed and counted. */
  readonly proxy?: ProxiedImages
  /** Resolves a `cid:` reference (RFC 2392) to a URL the frame may load (a `blob:` URL of the part). */
  readonly cid?: (contentId: string) => string | undefined
}

export interface ProxiedImages {
  /** The proxy as a CSP source (`https://host/webmail/image/`): the frame's only image source besides `data:`, `blob:`. */
  readonly source: string
  /** The proxy URL of a remote image; undefined keeps it blocked. */
  url(remote: string): string | undefined
}

export interface SanitisedMessage {
  /** The complete `srcdoc` for the sandboxed frame. */
  readonly document: string
  /** Remote images, backgrounds, style URLs and imports removed. */
  readonly remoteBlocked: number
  /** The removed remote image URLs, each once: what the proxy would fetch. */
  readonly remoteUrls: readonly string[]
  readonly missingCids: readonly string[]
}

/** The sandbox tokens for the message frame. Scripts never run; links open outside it. */
export const FRAME_SANDBOX = 'allow-same-origin allow-popups allow-popups-to-escape-sandbox'

const FORBID_TAGS = [
  'audio',
  'base',
  'button',
  'embed',
  'form',
  'frame',
  'frameset',
  'iframe',
  'input',
  'link',
  'meta',
  'object',
  'option',
  'select',
  'source',
  'textarea',
  'track',
  'video',
]

const CONFIG: Config = {
  USE_PROFILES: { html: true },
  WHOLE_DOCUMENT: true,
  FORBID_TAGS,
  FORBID_ATTR: ['srcset', 'ping', 'formaction', 'action'],
  ADD_ATTR: ['target'],
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|cid):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
}

/**
 * Everything but `data:` and `blob:` (a resolved `cid:`) is fetched from a server: a remote URL. A pattern for
 * `https://` misses spellings browsers still load (`http:host/x`, `\\host/x`, a relative URL of this origin).
 */
const isRemote = (url: string): boolean => !/^\s*(?:data|blob):/i.test(url)
const CSS_URL = /url\(\s*(?=\S)(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^"'()\s]*))\s*\)/gi
const CSS_IMAGE_SET = /(?:-webkit-)?image-set\(\s*(?=\S)([^()]*)\)/gi

/** The first remote URL of an `image-set()`, unescaped; undefined when all are local. */
function imageSetRemote(inner: string): string | undefined {
  let i = 0
  while (i < inner.length) {
    const q = inner[i]
    if (q !== '"' && q !== "'") {
      i += 1
      continue
    }
    let url = ''
    i += 1
    while (i < inner.length && inner[i] !== q) {
      if (inner[i] === '\\' && i + 1 < inner.length) {
        url += inner[i + 1]
        i += 2
      } else {
        url += inner[i]
        i += 1
      }
    }
    i += 1
    if (isRemote(url)) return url
  }
  return undefined
}

/** One pass, so a url() inside a removed @import is not counted twice. */
const CSS_BLOCKABLE = new RegExp(`(@import\\b[^;]*;?)|${CSS_URL.source}|${CSS_IMAGE_SET.source}`, 'gi')
/** CSS Syntax §4.3.7: unescapes `\<1-6 hex>[ws]` and `\<char>` so obfuscated `@\69 mport` / `\75 rl()` cannot hide. */
const CSS_ESCAPE = /\\([0-9a-f]{1,6})[ \t\r\n\f]?|\\([^\r\n\f0-9a-f])/gi

/**
 * The CSS with its escapes decoded, for matching only: the output keeps the original text, where an escaped selector
 * (`.md\:flex`) or string (`"\3c/style\3e"`) must stay escaped. `at[i]` is where unit `i` starts in the original.
 */
function unescapeCss(css: string): { text: string; at: number[] } {
  let text = ''
  const at: number[] = []
  let last = 0
  const copy = (from: number, to: number) => {
    text += css.slice(from, to)
    for (let i = from; i < to; i++) at.push(i)
  }
  for (const m of css.matchAll(CSS_ESCAPE)) {
    copy(last, m.index)
    last = m.index + m[0].length
    const [whole, hex, ch] = m
    let decoded: string
    if (ch !== undefined) decoded = ch === '"' || ch === "'" || ch === '\\' ? whole : ch
    else {
      const cp = Number.parseInt(hex as string, 16)
      decoded = cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? '\ufffd' : String.fromCodePoint(cp)
      if (decoded === '"' || decoded === "'" || decoded === '\\') decoded = whole
    }
    text += decoded
    for (let i = 0; i < decoded.length; i++) at.push(m.index)
  }
  copy(last, css.length)
  at.push(css.length)
  return { text, at }
}

export function frameCsp(proxySource?: string): string {
  const img = proxySource === undefined ? 'data: blob:' : `data: blob: ${proxySource}`
  return `default-src 'none'; img-src ${img}; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'`
}

const FRAME_STYLE =
  'html{color-scheme:light}body{margin:0;padding:16px;font:14px/1.5 system-ui,sans-serif;color:#1d1d1f;background:#fff;' +
  'word-wrap:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}' +
  'blockquote[type=cite]{margin:0 0 0 .5em;padding-left:.8em;border-left:2px solid #c7c7cc;color:#555}pre{white-space:pre-wrap}'

const escapeAttr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

interface Pass {
  opts: SanitiseOptions
  blocked: number
  remote: Set<string>
  missing: string[]
}

export type Sanitiser = (html: string, opts: SanitiseOptions) => SanitisedMessage

/** Binds the hooks to one DOMPurify instance: `DOMPurify(window)` in the browser, a jsdom window in tests. */
export function createSanitiser(purify: DOMPurify): Sanitiser {
  let pass: Pass | undefined

  /** What replaces a blockable CSS match: undefined keeps it, else the replacement text. */
  const replace = (p: Pass, [, imported, dq, sq, bare, imageSet]: RegExpExecArray): string | undefined => {
    if (imported !== undefined) {
      p.blocked += 1
      return ''
    }
    const url = imageSet === undefined ? (dq ?? sq ?? bare ?? '') : imageSetRemote(imageSet)
    if (url === undefined || !isRemote(url)) return undefined
    const proxied = p.opts.proxy?.url(url)
    if (proxied !== undefined) return `url('${proxied}')`
    p.blocked += 1
    p.remote.add(url)
    return 'none'
  }

  const cleanCss = (css: string, p: Pass): string => {
    const { text, at } = unescapeCss(css)
    let out = ''
    let last = 0
    for (const m of text.matchAll(CSS_BLOCKABLE)) {
      const replacement = replace(p, m)
      if (replacement === undefined) continue
      out += css.slice(last, at[m.index]) + replacement
      last = at[m.index + m[0].length] as number
    }
    return out + css.slice(last)
  }

  purify.addHook('uponSanitizeElement', (node, data) => {
    if (pass === undefined || data.tagName !== 'style') return
    node.textContent = cleanCss(String(node.textContent), pass)
  })

  purify.addHook('afterSanitizeAttributes', (node) => {
    const p = pass
    if (p === undefined) return
    for (const attr of ['src', 'background', 'poster']) {
      const value = node.getAttribute(attr)
      if (value === null) continue
      if (/^cid:/i.test(value)) {
        const id = safeDecode(value.slice(4)).replace(/^<|>$/g, '')
        const url = p.opts.cid?.(id)
        if (url === undefined) {
          node.removeAttribute(attr)
          p.missing.push(id)
        } else node.setAttribute(attr, url)
      } else if (isRemote(value)) {
        const proxied = p.opts.proxy?.url(value)
        if (proxied !== undefined) node.setAttribute(attr, proxied)
        else {
          node.removeAttribute(attr)
          node.setAttribute(`data-remote-${attr}`, value)
          p.blocked += 1
          p.remote.add(value)
        }
      }
    }
    const style = node.getAttribute('style')
    if (style !== null) node.setAttribute('style', cleanCss(style, p))
    if (node.tagName === 'HEAD') for (const attr of [...node.attributes]) node.removeAttribute(attr.name)
    if ((node.tagName === 'A' || node.tagName === 'AREA') && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener noreferrer')
    } else if (node.hasAttribute('target')) node.removeAttribute('target')
  })

  return (html, opts) => {
    const p: Pass = { opts, blocked: 0, remote: new Set(), missing: [] }
    pass = p
    let doc: string
    try {
      doc = purify.sanitize(html, CONFIG) as string
    } finally {
      pass = undefined
    }
    // WHOLE_DOCUMENT output always has a head (stripped of attributes above) and a body.
    const head = (/<head>([\s\S]*?)<\/head>/i.exec(doc) as RegExpExecArray)[1] as string
    const styles = head.match(/<style[\s\S]*?<\/style>/gi)?.join('') ?? ''
    const body = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(doc) as RegExpExecArray)[1] as string
    return {
      document: frameDocument(`${styles}`, body, opts.proxy?.source),
      remoteBlocked: p.blocked,
      remoteUrls: [...p.remote],
      missingCids: p.missing,
    }
  }
}

/** A frame document: the CSP meta comes first, so it governs everything after it. */
export function frameDocument(headHtml: string, bodyHtml: string, proxySource?: string): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(frameCsp(proxySource))}">` +
    `<base target="_blank"><style>${FRAME_STYLE}</style>${headHtml}</head><body>${bodyHtml}</body></html>`
  )
}

const COMPOSE_CONFIG: Config = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [...FORBID_TAGS, 'style', 'script'],
  FORBID_ATTR: ['srcset', 'ping', 'formaction', 'action', 'id', 'class'],
  ALLOWED_URI_REGEXP: CONFIG.ALLOWED_URI_REGEXP,
}

/**
 * The rich-text editor's HTML before it is saved or sent: what the user typed or pasted, without active content,
 * forms, embedded frames or page styling.
 */
export function cleanComposeHtml(purify: DOMPurify, html: string): string {
  return purify.sanitize(html, COMPOSE_CONFIG) as string
}

/**
 * An identity's HTML signature as a message may carry it: through the reader's sanitiser (no remote images,
 * backgrounds or style URLs, no scripts or forms), then the composer's (no page styling). `html` is untrusted: any
 * JMAP client can set it.
 */
export function cleanSignatureHtml(sanitise: Sanitiser, purify: DOMPurify, html: string): string {
  if (html.trim() === '') return ''
  const { document } = sanitise(html, {})
  const body = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(document) as RegExpExecArray)[1] as string
  // the reader keeps a blocked URL in a data-remote-* attribute so it can be shown later; a signature has no later
  return (purify.sanitize(body, { ...COMPOSE_CONFIG, ALLOW_DATA_ATTR: false }) as string).replace(/<img>/g, '')
}
