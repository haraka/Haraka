import { type DisplayLocale, currentLocale, PSEUDO_LOCALE, resolveLocale } from 'haraka/i18n'
import { addressKey } from 'haraka/idna/display'
import { compose } from './compose.i18n.ts'
import { fullDate, htmlToText, safeDecode } from './format.ts'
import type { Email, EmailAddress, EmailBodyPart, Id, Identity } from './jmap/types.ts'

export interface DraftAttachment {
  readonly blobId: Id
  readonly type: string
  readonly name: string
  readonly size: number
  readonly cid?: string | null
  readonly disposition?: 'attachment' | 'inline'
}

/** The compose form. Addresses are kept as typed, so a half-typed address survives autosave. */
export interface Draft {
  readonly identityId: Id | null
  readonly to: string
  readonly cc: string
  readonly bcc: string
  readonly subject: string
  readonly body: string
  readonly attachments: readonly DraftAttachment[]
  readonly inReplyTo: readonly string[] | null
  readonly references: readonly string[] | null
  /** The email being replied to or forwarded: gets `$answered`/`$forwarded` once sent. */
  readonly replyOf: { readonly emailId: Id; readonly keyword: '$answered' | '$forwarded' } | null
  /**
   * Rich text: sanitised HTML from the editor, sent as text/html next to `body` (its text form) in a
   * multipart/alternative. `null` composes plain text.
   */
  readonly html?: string | null
  /** S/MIME for this message: sign with the sender's certificate, encrypt to every recipient's. */
  readonly smime?: { readonly sign: boolean; readonly encrypt: boolean }
}

export const emptyDraft = (identity?: Identity): Draft => ({
  identityId: identity?.id ?? null,
  to: '',
  cc: '',
  bcc: formatAddresses(identity?.bcc),
  subject: '',
  body: signatureBlock(identity),
  attachments: [],
  inReplyTo: null,
  references: null,
  replyOf: null,
})

/** RFC 3676 §4.3 signature separator. */
export function signatureBlock(identity: Identity | undefined): string {
  const sig = identity?.textSignature.trim()
  return sig ? `\n\n-- \n${sig}` : ''
}

/** Sanitises an identity's HTML signature (`cleanSignatureHtml`); a compose without one never uses HTML signatures. */
export type CleanHtml = (html: string) => string

/** The identity's HTML signature, cleaned; empty when it has none. */
function htmlSignature(identity: Identity | undefined, clean: CleanHtml | undefined): string {
  const html = identity === undefined || clean === undefined ? '' : clean(identity.htmlSignature).trim()
  return htmlToText(html).trim() === '' ? '' : html
}

/** What the text part of a rich message ends with for `identity`: the text of its HTML signature, else its plain one. */
export function signatureText(identity: Identity | undefined, clean?: CleanHtml): string {
  const html = htmlSignature(identity, clean)
  return html === '' ? signatureBlock(identity) : `\n\n-- \n${htmlToText(html).trim()}`
}

/** What the HTML of a rich message ends with for `identity`: its HTML signature, else its plain one. */
export function signatureHtml(identity: Identity | undefined, clean?: CleanHtml): string {
  const html = htmlSignature(identity, clean)
  return html === '' ? textToHtml(signatureBlock(identity)) : `<br><br>${html}`
}

/** Rich text from the draft's plain body; its plain signature at the end becomes the identity's HTML signature. */
export function richDraft(draft: Draft, identity: Identity | undefined, clean?: CleanHtml): Draft {
  const plain = signatureBlock(identity)
  const rich = signatureText(identity, clean)
  const unchanged = rich === plain || (plain === '' ? draft.body.endsWith(rich) : !draft.body.endsWith(plain))
  if (unchanged) return { ...draft, html: textToHtml(draft.body) }
  const head = draft.body.slice(0, draft.body.length - plain.length)
  return { ...draft, body: head + rich, html: textToHtml(head) + signatureHtml(identity, clean) }
}

/** `text` with its end `from` replaced by `to`; a text that does not end with `from` is left alone. */
export function swapTail(text: string, from: string, to: string): string {
  if (from !== '') return text.endsWith(from) ? text.slice(0, text.length - from.length) + to : text
  return text + to
}

/** The Bcc field after the sender changes: the old identity's Bcc addresses go, the new one's come in. */
export function swapBcc(bcc: string, from: Identity | undefined, to: Identity | undefined): string {
  if (!from?.bcc?.length && !to?.bcc?.length) return bcc
  const gone = new Set((from?.bcc ?? []).map(lower))
  const kept = parseAddresses(bcc).filter((a) => !gone.has(lower(a)))
  const have = new Set(kept.map(lower))
  return formatAddresses([...kept, ...(to?.bcc ?? []).filter((a) => !have.has(lower(a)))])
}

/** A draft from a `mailto:` link (RFC 6068): the address in the path; `to`, `cc`, `bcc`, `subject` and `body` in the query. */
export function mailtoDraft(href: string, identity?: Identity): Draft {
  const rest = href.replace(/^mailto:/i, '')
  const q = rest.indexOf('?')
  const fields = new Map<string, string>()
  for (const pair of q < 0 ? [] : rest.slice(q + 1).split('&')) {
    const eq = pair.indexOf('=')
    if (eq > 0) fields.set(pair.slice(0, eq).toLowerCase(), safeDecode(pair.slice(eq + 1)))
  }
  const draft = emptyDraft(identity)
  const to = [safeDecode(q < 0 ? rest : rest.slice(0, q)), fields.get('to') ?? '']
  return {
    ...draft,
    to: parseAddresses(to.join(',')).map(formatAddress).join(', '),
    cc: fields.get('cc') ?? '',
    bcc: [draft.bcc, fields.get('bcc') ?? ''].filter(Boolean).join(', '),
    subject: fields.get('subject') ?? '',
    body: (fields.get('body') ?? '').replace(/\r\n?/g, '\n') + draft.body,
  }
}

const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:.]+(?:\.[^\s@<>()",;:.]+)+$/

export const isEmail = (s: string): boolean => EMAIL_RE.test(s)

/** Reads `Name <a@b>, "Last, First" <c@d>; e@f` (RFC 5322 §3.4, the forms people type). */
export function parseAddresses(input: string): EmailAddress[] {
  const parts: string[] = []
  let current = ''
  let quoted = false
  let angle = false
  for (const c of input) {
    if (c === '"' && !angle) quoted = !quoted
    else if (c === '<' && !quoted) angle = true
    else if (c === '>' && !quoted) angle = false
    if ((c === ',' || c === ';') && !quoted && !angle) {
      parts.push(current)
      current = ''
    } else current += c
  }
  parts.push(current)
  const out: EmailAddress[] = []
  for (const raw of parts) {
    const part = raw.trim()
    if (part === '') continue
    // `name <email>`: the `<` after any earlier `>`, the email up to a final `>` (string steps keep this linear)
    const end = part.endsWith('>') ? part.length - 1 : part.length
    const lt = part.indexOf('<', part.lastIndexOf('>', end - 1) + 1)
    if (lt < 0) out.push({ name: null, email: part })
    else {
      const name = part
        .slice(0, lt)
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/\\(.)/g, '$1')
      out.push({ name: name || null, email: part.slice(lt + 1, end).trim() })
    }
  }
  return out
}

export function formatAddress(a: EmailAddress): string {
  if (!a.name) return a.email
  return /[",;<>@()]/.test(a.name) ? `"${a.name.replace(/(["\\])/g, '\\$1')}" <${a.email}>` : `${a.name} <${a.email}>`
}

export const formatAddresses = (list: readonly EmailAddress[] | null | undefined): string =>
  (list ?? []).map(formatAddress).join(', ')

/** The addresses in `input` that cannot be sent to. */
export function invalidAddresses(input: string): string[] {
  return parseAddresses(input)
    .filter((a) => !isEmail(a.email))
    .map((a) => a.email)
}

/** The prefixes stay ASCII in every language (RFC 5322 §3.6.5 names `Re:`); the other forms are recognised, never written. */
const REPLY_PREFIX = 'Re:'
const FORWARD_PREFIX = 'Fwd:'

/** `TR :` is Outlook French for a forward; it is kept as it stands when replying too. */
export function replySubject(subject: string | null): string {
  const s = (subject ?? '').trim()
  return /^(re|aw|sv|antw|tr|réf)\s*:/i.test(s) ? s : `${REPLY_PREFIX} ${s}`
}

export function forwardSubject(subject: string | null): string {
  const s = (subject ?? '').trim()
  return /^(fwd?|wg|tr)\s*:/i.test(s) ? s : `${FORWARD_PREFIX} ${s}`
}

/** The original message text for quoting: its text/plain parts, else its HTML as text. */
export function bodyText(email: Email): string {
  const values = email.bodyValues ?? {}
  const text = (parts: readonly EmailBodyPart[] | undefined): string =>
    (parts ?? [])
      .map((p) => (p.partId === null ? '' : (values[p.partId]?.value ?? '')))
      .filter(Boolean)
      .join('\n')
  const plain = (email.textBody ?? []).some((p) => p.type === 'text/plain') ? text(email.textBody) : ''
  return plain || htmlToText(text(email.htmlBody))
}

const quote = (text: string): string =>
  text
    .trimEnd()
    .split('\n')
    .map((l) => (l.startsWith('>') ? `>${l}` : `> ${l}`))
    .join('\n')

const lower = (a: EmailAddress): string => addressKey(a.email)

export interface ReplyOptions {
  readonly identities: readonly Identity[]
  readonly timeZone?: string
  /** The sender's language writes the text; default the language on screen. */
  readonly locale?: string
}

/** The catalog language of the text written into a message: the options' tag, else the language on screen. */
function writerLocale(opts: ReplyOptions): DisplayLocale {
  if (opts.locale === undefined) return currentLocale()
  return opts.locale === PSEUDO_LOCALE ? PSEUDO_LOCALE : resolveLocale(opts.locale)
}

/** The identity a reply goes out from: the one the message was addressed to, else the first. */
export function pickIdentity(email: Email, identities: readonly Identity[]): Identity | undefined {
  for (const a of [...(email.to ?? []), ...(email.cc ?? []), ...(email.bcc ?? [])]) {
    const found = identities.find((i) => addressKey(i.email) === lower(a))
    if (found !== undefined) return found
  }
  return identities[0]
}

const threadHeaders = (email: Email): Pick<Draft, 'inReplyTo' | 'references'> => {
  const ids = email.messageId ?? []
  return {
    inReplyTo: ids.length ? ids : null,
    references: [...(email.references ?? email.inReplyTo ?? []), ...ids].length
      ? [...(email.references ?? email.inReplyTo ?? []), ...ids]
      : null,
  }
}

export function replyDraft(email: Email, all: boolean, opts: ReplyOptions): Draft {
  const identity = pickIdentity(email, opts.identities)
  const mine = new Set(opts.identities.map((i) => addressKey(i.email)))
  const fromMe = (email.from ?? []).some((a) => mine.has(lower(a)))
  const to = fromMe ? (email.to ?? []) : email.replyTo?.length ? email.replyTo : (email.from ?? [])
  const seen = new Set(to.map(lower))
  const cc = all
    ? [...(fromMe ? [] : (email.to ?? [])), ...(email.cc ?? [])].filter((a) => {
        const k = lower(a)
        if (mine.has(k) || seen.has(k)) return false
        seen.add(k)
        return true
      })
    : []
  const who = email.from?.[0]
  const when = email.sentAt ?? email.receivedAt
  const text = compose.in(writerLocale(opts))
  const intro = text.t('reply.intro', {
    date: fullDate(when, opts),
    sender: who === undefined ? text.t('reply.someone') : formatAddress(who),
  })
  return {
    ...emptyDraft(identity),
    to: formatAddresses(to),
    cc: formatAddresses(cc),
    subject: replySubject(email.subject),
    body: `\n\n${intro}\n${quote(bodyText(email))}${signatureBlock(identity)}`,
    ...threadHeaders(email),
    replyOf: { emailId: email.id, keyword: '$answered' },
  }
}

export function forwardDraft(email: Email, opts: ReplyOptions): Draft {
  const identity = pickIdentity(email, opts.identities)
  const text = compose.in(writerLocale(opts))
  // other clients read these header names
  const header = [
    text.t('forward.banner'),
    `From: ${formatAddresses(email.from)}`,
    `Date: ${fullDate(email.sentAt ?? email.receivedAt, opts)}`,
    `Subject: ${email.subject ?? ''}`,
    `To: ${formatAddresses(email.to)}`,
    ...(email.cc?.length ? [`Cc: ${formatAddresses(email.cc)}`] : []),
  ].join('\n')
  return {
    ...emptyDraft(identity),
    subject: forwardSubject(email.subject),
    body: `\n\n${header}\n\n${bodyText(email)}${signatureBlock(identity)}`,
    attachments: (email.attachments ?? [])
      .filter((p) => p.blobId !== null)
      .map((p) => ({
        blobId: p.blobId as Id,
        type: p.type,
        name: p.name ?? text.t('attachment.default'),
        size: p.size,
        cid: p.cid ?? null,
        disposition: p.disposition === 'inline' ? 'inline' : 'attachment',
      })),
    references: email.messageId?.length ? [...(email.references ?? []), ...email.messageId] : null,
    replyOf: { emailId: email.id, keyword: '$forwarded' },
  }
}

/** A saved draft (an Email in Drafts) back into the compose form. */
export function draftFromEmail(email: Email): Draft {
  return {
    identityId: null,
    to: formatAddresses(email.to),
    cc: formatAddresses(email.cc),
    bcc: formatAddresses(email.bcc),
    subject: email.subject ?? '',
    body: bodyText(email),
    attachments: (email.attachments ?? [])
      .filter((p) => p.blobId !== null)
      .map((p) => ({
        blobId: p.blobId as Id,
        type: p.type,
        name: p.name ?? compose.t('attachment.default'),
        size: p.size,
      })),
    inReplyTo: email.inReplyTo ?? null,
    references: email.references ?? null,
    replyOf: null,
    html: htmlPart(email),
  }
}

/** The draft's own text/html part, or `null` for a plain-text draft. */
function htmlPart(email: Email): string | null {
  const part = (email.htmlBody ?? []).find((p) => p.type === 'text/html' && p.partId !== null)
  return part === undefined ? null : (email.bodyValues?.[part.partId as string]?.value ?? null)
}

/** The `Email/set` create object for a draft (RFC 8621 §4.6). */
export function draftEmail(draft: Draft, identity: Identity | undefined, draftsId: Id): Record<string, unknown> {
  const from: EmailAddress[] = identity === undefined ? [] : [{ name: identity.name || null, email: identity.email }]
  const rich = draft.html !== undefined && draft.html !== null
  return {
    mailboxIds: { [draftsId]: true },
    keywords: { $draft: true, $seen: true },
    from,
    to: parseAddresses(draft.to),
    cc: parseAddresses(draft.cc),
    bcc: parseAddresses(draft.bcc),
    ...(identity?.replyTo?.length ? { replyTo: identity.replyTo } : {}),
    subject: draft.subject,
    ...(draft.inReplyTo === null ? {} : { inReplyTo: draft.inReplyTo }),
    ...(draft.references === null ? {} : { references: draft.references }),
    bodyValues: rich ? { body: { value: draft.body }, html: { value: draft.html } } : { body: { value: draft.body } },
    textBody: [{ partId: 'body', type: 'text/plain' }],
    ...(rich ? { htmlBody: [{ partId: 'html', type: 'text/html' }] } : {}),
    attachments: draft.attachments.map((a) => ({
      blobId: a.blobId,
      type: a.type,
      name: a.name,
      disposition: a.disposition ?? 'attachment',
      ...(a.cid ? { cid: a.cid } : {}),
    })),
  }
}

/** RFC 5321 envelope recipients: every To, Cc and Bcc address, once. */
export function recipients(draft: Draft): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const a of [...parseAddresses(draft.to), ...parseAddresses(draft.cc), ...parseAddresses(draft.bcc)]) {
    const k = addressKey(a.email)
    if (seen.has(k)) continue
    seen.add(k)
    out.push(a.email)
  }
  return out
}

/** Nothing the user wrote: `signature` and `bcc` are what the identity puts in a new message. */
export const isDraftEmpty = (d: Draft, signature = '', bcc = ''): boolean =>
  d.to.trim() === '' &&
  d.cc.trim() === '' &&
  d.bcc.trim() === bcc.trim() &&
  d.subject.trim() === '' &&
  d.attachments.length === 0 &&
  d.body.trim() === signature.trim()

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** Plain text to editor HTML: `>` quotes become `<blockquote type="cite">` (RFC 3676 §4.5), lines become breaks. */
export function textToHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let depth = 0
  let out = ''
  for (const [i, raw] of lines.entries()) {
    const m = /^((?:>[ \t]?)*)([\s\S]*)$/.exec(raw) as RegExpExecArray
    const level = ((m[1] as string).match(/>/g) ?? []).length
    while (depth < level) {
      out += '<blockquote type="cite">'
      depth++
    }
    while (depth > level) {
      out += '</blockquote>'
      depth--
    }
    out += escapeHtml(m[2] as string)
    const next = lines[i + 1]
    const nextLevel =
      next === undefined ? -1 : ((/^((?:>\s?)*)/.exec(next) as RegExpExecArray)[1]?.match(/>/g) ?? []).length
    if (next !== undefined && nextLevel === level) out += '<br>'
  }
  return out + '</blockquote>'.repeat(depth)
}

/** The JMAP property of the RFC 2369 unsubscribe methods (RFC 8621 §4.1.2.7). */
export const LIST_UNSUBSCRIBE = 'header:List-Unsubscribe:asURLs'

/** How to leave the list a message came from: its HTTPS page, or a message to its unsubscribe address. */
export type Unsubscribe =
  | { readonly kind: 'web'; readonly url: string }
  | { readonly kind: 'mail'; readonly draft: Draft }

/**
 * The first usable List-Unsubscribe method, HTTPS before mailto. Other schemes (`http:`, `javascript:`) are never
 * offered: the URL comes from whoever sent the message. The page is opened, not POSTed to: an RFC 8058 one-click POST
 * from the browser would go to an arbitrary origin, and the page asks before it unsubscribes.
 */
export function unsubscribeOf(email: Email, opts: ReplyOptions): Unsubscribe | null {
  const urls = email[LIST_UNSUBSCRIBE] ?? []
  for (const raw of urls) {
    let u: URL
    try {
      u = new URL(raw.trim())
    } catch {
      continue
    }
    if (u.protocol === 'https:') return { kind: 'web', url: u.href }
  }
  for (const raw of urls) {
    if (!/^mailto:/i.test(raw.trim())) continue
    const [path = '', query = ''] = raw.trim().slice(7).split('?')
    let to: string
    try {
      to = decodeURIComponent(path)
    } catch {
      continue
    }
    if (!/^[^\s@]+@[^\s@]+$/.test(to)) continue
    const params = new URLSearchParams(query)
    return {
      kind: 'mail',
      draft: {
        ...emptyDraft(pickIdentity(email, opts.identities)),
        to,
        subject: params.get('subject') ?? 'unsubscribe',
        body: params.get('body') ?? '',
      },
    }
  }
  return null
}
