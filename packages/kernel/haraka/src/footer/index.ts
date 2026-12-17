import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { schema } from '@haraka/config/schema'
import type { MimePart } from '@haraka/message-index'
import iconv from 'iconv-lite'
import { definePluginFor, type StandardSchemaV1, type Transaction } from '#core'
import type { MimeBody, SmtpHooks } from '../smtp/hooks.ts'

/** One section of footer.ini: `[main]`, or `[domain:<sender domain>]` for mail from that envelope sender domain. */
export const footerShape = {
  /** Add the footer. Unset: on in `[main]`; `[main]`'s in a domain section. */
  enabled: 'bool?',
  /** Added to text/plain parts after a blank line; `\n` starts a new line. */
  text: 'string?',
  /** Inserted before `</body>` (else `</html>`, else at the end) of text/html parts. Unset: `text`, escaped, in a `<p>`. */
  html: 'string?',
  /** A file for `text`, relative to the config dir, read when footer.ini loads. */
  text_file: 'path?',
  /** A file for `html`, relative to the config dir, read when footer.ini loads. */
  html_file: 'path?',
} as const

export interface Footer {
  readonly text: string
  readonly html: string
}

/** null: no footer. A domain section that sets a text or html replaces `[main]`'s pair. */
export interface FooterConfig {
  readonly main: Footer | null
  readonly domains: ReadonlyMap<string, Footer | null>
}

interface Section {
  readonly enabled?: boolean
  readonly text?: string
  readonly html?: string
  readonly text_file?: string
  readonly html_file?: string
}

const sectionSchema = schema(footerShape)
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** footer.ini, with `text_file` and `html_file` read relative to `configDir`. */
export function footerSchema(configDir: string): StandardSchemaV1<unknown, FooterConfig> {
  /** The section's own footer; undefined when it sets none (a domain section then takes `[main]`'s). */
  async function footerOf(name: string, s: Section): Promise<Footer | undefined> {
    const read = (key: 'text_file' | 'html_file', file: string) =>
      readFile(path.resolve(configDir, file), 'utf8').then(
        (t) => t.trimEnd(),
        (err: Error) => Promise.reject(new Error(`footer.ini [${name}] ${key}: ${err.message}`)),
      )
    const text = s.text_file ? await read('text_file', s.text_file) : s.text?.replace(/\\n/g, '\n')
    const html = s.html_file ? await read('html_file', s.html_file) : s.html
    if (!text && !html) return undefined
    return { text: text ?? '', html: html || `<p>${escapeHtml(text ?? '').replace(/\n/g, '<br>')}</p>` }
  }
  return {
    '~standard': {
      version: 1,
      vendor: 'haraka',
      async validate(input) {
        const sections = new Map<string, Section>()
        for (const [name, raw] of Object.entries((input ?? {}) as Record<string, unknown>)) {
          if (name !== 'main' && !name.startsWith('domain:')) continue
          const result = await sectionSchema['~standard'].validate(raw)
          if (result.issues) return { issues: result.issues.map((i) => ({ ...i, path: [name, ...(i.path ?? [])] })) }
          sections.set(name, result.value as Section)
        }
        try {
          const m = sections.get('main') ?? {}
          const enabled = m.enabled ?? true
          const own = (await footerOf('main', m)) ?? null
          const domains = new Map<string, Footer | null>()
          for (const [name, s] of sections) {
            if (name === 'main') continue
            const footer = (await footerOf(name, s)) ?? own
            domains.set(name.slice('domain:'.length).toLowerCase(), (s.enabled ?? enabled) ? footer : null)
          }
          return { value: { main: enabled ? own : null, domains } }
        } catch (err) {
          return { issues: [{ message: (err as Error).message }] }
        }
      },
    },
  }
}

/** The text/* parts a reader sees as the message: the first part of a mixed or related multipart, every alternative. */
function mainParts(part: MimePart, out = new Set<string>()): Set<string> {
  if (part.contentType.type !== 'multipart') {
    if (part.contentType.type === 'text') out.add(part.section)
  } else if (part.contentType.subtype === 'alternative') {
    for (const child of part.children) mainParts(child, out)
  } else if (part.children[0]) {
    mainParts(part.children[0], out)
  }
  return out
}

/** Encoded in the part's charset; without one, UTF-8, as v3's banner (haraka-email-message insert_banner). */
const encode = (text: string, charset: string | null): Buffer => {
  const label = charset ?? 'utf-8'
  return iconv.encodingExists(label) ? iconv.encode(text, label) : Buffer.from(text)
}

const LF = 0x0a

function addText(bytes: Uint8Array, footer: string, charset: string | null): Buffer {
  const ends = bytes.at(-1) === LF
  const added = `${ends ? '' : '\r\n'}\r\n${footer.replace(/\r?\n/g, '\r\n')}${ends ? '\r\n' : ''}`
  return Buffer.concat([bytes, encode(added, charset)])
}

/** Before the last `</body>`, else the last `</html>`, else at the end. */
function addHtml(bytes: Uint8Array, footer: string, charset: string | null): Buffer {
  const buf = Buffer.from(bytes)
  const lower = buf.toString('latin1').toLowerCase()
  let at = lower.lastIndexOf('</body')
  if (at < 0) at = lower.lastIndexOf('</html')
  if (at < 0) at = buf.length
  return Buffer.concat([buf.subarray(0, at), encode(footer, charset), buf.subarray(at)])
}

const FOOTER_HEADER = 'X-Haraka-Footer'

/**
 * Adds a footer to relayed and submitted mail (the session relays, or authenticated): `text` to the text/plain and
 * `html` to the text/html parts of the message body, once per message (`X-Haraka-Footer`), never to inbound mail.
 */
export function footerPlugin(opts: { readonly configDir?: string } = {}) {
  // per transaction: the footer, null for none; decided at its first part, before the header this plugin adds
  const chosen = new WeakMap<Transaction, Promise<{ footer: Footer; parts: Set<string> } | null>>()
  const choose = async (txn: Transaction<MimeBody>, cfg: FooterConfig) => {
    if (!txn.relaying || txn.headers.has(FOOTER_HEADER)) return null
    const domain = txn.mailFrom?.host?.toLowerCase()
    const footer = domain !== undefined && cfg.domains.has(domain) ? cfg.domains.get(domain) : cfg.main
    if (!footer) return null
    return { footer, parts: mainParts((await (txn.body as MimeBody).mime()).root) }
  }
  return definePluginFor<SmtpHooks<MimeBody>>()<FooterConfig>({
    name: 'footer',
    config: { file: 'footer.ini', schema: footerSchema(opts.configDir ?? 'config') },
    hooks: {
      async body_filter(ctx, bytes, part) {
        let pending = chosen.get(ctx.txn)
        if (pending === undefined) {
          pending = choose(ctx.txn, ctx.config)
          chosen.set(ctx.txn, pending)
        }
        const use = await pending
        if (use === null || !use.parts.has(part.part)) return
        const { text, html } = use.footer
        let out: Buffer
        if (part.contentType === 'text/plain' && text) out = addText(bytes, text, part.charset)
        else if (part.contentType === 'text/html' && html) out = addHtml(bytes, html, part.charset)
        else return
        if (!ctx.txn.headers.has(FOOTER_HEADER)) ctx.txn.headers.add(FOOTER_HEADER, ctx.session.local.host)
        return out
      },
    },
  })
}
