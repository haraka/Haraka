// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
// biome-ignore-all lint/complexity/noBannedTypes: v3 hooks are plain functions of any arity
import util from 'node:util'

import { addLogMethods } from './logger.ts'
import { newTxn, stateAccessors, type TxnState } from './state.ts'
import { v3Module } from './v3-modules.ts'

type Cfg =
  | {
      headers: { max_lines: number }
      main?: { spool_after?: number | string | null; spool_dir?: string; [k: string]: unknown }
      [k: string]: unknown
    }
  | undefined

// haraka-email-message prints its "iconv-lite only" notice while it loads, so the first message loads it: the CLI's
// help, version and queue flags print nothing of the sort
const emailMessage = () => v3Module('haraka-email-message') as typeof import('@haraka/email-message')

function isBlankLine(line: Buffer): boolean {
  let i = 0
  while (line[i] === 0x0d) i++
  return line[i] === 0x0a && i === line.length - 1
}
type BodyFilter = { ct_match: unknown; filter: (ct: string, enc: string, buf: Buffer) => unknown }
/** haraka-email-message's filter shape: the replacement bytes, or nothing to keep them. */
export type V3BodyFilter = (ct: string, enc: string, buf: Buffer, cd: string) => unknown

/** v3's `ct_match`: a RegExp tested against the lower-cased Content-Type, else a case-insensitive prefix. */
const matches = (ctMatch: unknown, ct: string): boolean =>
  (util.types.isRegExp(ctMatch) && ctMatch.test(ct.toLowerCase())) ||
  ct.toLowerCase().startsWith(String(ctMatch).toLowerCase())

/** The legacy transaction: a view over TxnState. Named Transaction because the logger finds it by constructor name. */
export class Transaction {
  readonly state: TxnState
  cfg: Cfg
  header_lines: string[] = []
  data_lines: unknown[] = []
  attachment_start_hooks: Function[] = []
  body_filters: BodyFilter[] = []
  header_pos = 0
  found_hb_sep = false
  resetting = false
  data_post_start: unknown = null
  data_post_delay = 0
  encoding: BufferEncoding = 'utf8'

  declare uuid: string
  declare mail_from: any
  declare rcpt_to: any[]
  declare notes: any
  declare results: any
  declare header: any
  declare message_stream: any
  /** A plain own property: bounce's tests `delete transaction.body`, which an accessor would ignore. */
  body: any = null
  declare parse_body: boolean | number
  declare data_bytes: number
  declare discard_data: boolean
  declare msg_status: unknown
  declare rcpt_count: TxnState['rcptCount']
  declare banner: [string, string] | null
  declare mime_part_count: number
  declare _relaying: boolean | undefined

  constructor(uuid?: string, cfg?: Cfg) {
    const id = uuid || '111111-222222-333-4444444'
    const message = emailMessage()
    const header = new message.Header()
    this.state = newTxn(id, header, new message.stream(cfg, id, header.header_list))
    this.cfg = cfg
  }

  /** `filters` false: the live server applied the banner and body filters to the message before parsing it. */
  ensure_body(filters = true) {
    if (this.body) return
    const { Body } = emailMessage()
    this.body = new Body(this.header)
    for (const hook of this.attachment_start_hooks) this.body.on('attachment_start', hook)
    if (!filters) return
    if (this.banner) this.body.set_banner(this.banner)
    for (const o of this.body_filters) {
      this.body.add_filter((ct: string, enc: string, buf: Buffer) => {
        if (matches(o.ct_match, ct)) return o.filter(ct, enc, buf)
      })
    }
  }

  /** The banner and the `add_body_filter`s that apply to a part with Content-Type `ct`, in the order v3 ran them. */
  body_filters_for(ct: string): V3BodyFilter[] {
    const out: V3BodyFilter[] = []
    if (this.banner && /^text\//i.test(ct)) {
      const banner = new (emailMessage().Body)()
      banner.set_banner(this.banner)
      for (const f of banner.filters as V3BodyFilter[]) out.push(f)
    }
    for (const o of this.body_filters) if (matches(o.ct_match, ct)) out.push((c, enc, buf) => o.filter(c, enc, buf))
    return out
  }

  remove_final_cr(data: Buffer | string) {
    if (data.length < 2) return data
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (buf[buf.length - 2] === 0x0d && buf[buf.length - 1] === 0x0a) {
      buf[buf.length - 2] = 0x0a
      return buf.subarray(0, buf.length - 1)
    }
    return buf
  }

  add_dot_stuffing_and_ensure_crlf_newlines(data: Buffer | string) {
    if (!data.length) return data
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    // At most one byte is added per input byte.
    const out = Buffer.allocUnsafe(buf.length * 2)
    let o = 0
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i] as number
      const lineStart = i === 0 || buf[i - 1] === 0x0a
      if (c === 0x2e && lineStart) out[o++] = 0x2e
      else if (c === 0x0a && (i === 0 || buf[i - 1] !== 0x0d)) out[o++] = 0x0d
      out[o++] = c
    }
    return out.subarray(0, o)
  }

  add_data(input: Buffer | string) {
    let line = typeof input === 'string' ? Buffer.from(input, this.encoding) : input
    if (this.header_pos === 0 && isBlankLine(line)) {
      if (line.length > 2) line = Buffer.from('\r\n')
      this.header.parse(this.header_lines)
      this.header_pos = this.header_lines.length
      this.found_hb_sep = true
      if (this.parse_body) this.ensure_body()
    } else if (this.header_pos === 0) {
      if (this.header_lines.length < (this.cfg as NonNullable<Cfg>).headers.max_lines) {
        if (line[0] === 0x2e) line = line.subarray(1)
        this.header_lines.push(line.toString(this.encoding).replace(/\r\n$/, '\n'))
      }
    } else if (this.parse_body) {
      const unstuffed = line[0] === 0x2e ? line.subarray(1) : line
      line = this.add_dot_stuffing_and_ensure_crlf_newlines(
        this.body.parse_more(this.remove_final_cr(unstuffed)),
      ) as Buffer
      if (!line.length) return
    }
    if (!this.discard_data) this.message_stream.add_line(line)
  }

  /** Resolves once the message is stored (@haraka/test-fixtures 3.1); a v3 callback still runs then. */
  end_data(cb?: () => void): Promise<void> {
    if (!this.found_hb_sep && this.header_lines.length) {
      // No header/body separator: treat the leading header-shaped lines as headers, the rest as body.
      let headerPos = 0
      for (let i = 0; i < this.header_lines.length; i++) {
        if (!/^(?:([^\s:]*):\s*([\s\S]*)$|[ \t])/.test(this.header_lines[i] as string)) break
        headerPos = i
      }
      const bodyLines = this.header_lines.splice(headerPos + 1)
      this.header.parse(this.header_lines)
      this.header_pos = headerPos
      if (this.parse_body) {
        this.ensure_body()
        for (const bodyLine of bodyLines) this.body.parse_more(bodyLine)
      }
    }
    if (this.header_pos && this.parse_body) {
      const line = this.add_dot_stuffing_and_ensure_crlf_newlines(this.body.parse_end())
      if (line.length) {
        this.body.force_end()
        if (!this.discard_data) this.message_stream.add_line(line)
      }
    }
    const stored: Promise<void> = this.discard_data ? Promise.resolve() : this.message_stream.add_line_end()
    if (cb) stored.then(cb, () => {})
    return stored
  }

  add_header(key: string, value: string) {
    this.header.add_end(key, value)
    if (this.header_pos > 0) this.reset_headers()
  }

  add_leading_header(key: string, value: string) {
    this.header.add(key, value)
    if (this.header_pos > 0) this.reset_headers()
  }

  reset_headers() {
    this.header_pos = this.header.lines().length
  }

  remove_header(key: string) {
    this.header.remove(key)
    if (this.header_pos > 0) this.reset_headers()
  }

  attachment_hooks(start: Function) {
    this.parse_body = 1
    this.attachment_start_hooks.push(start)
  }

  set_banner(text: string, html?: string) {
    this.parse_body = true
    this.banner = [text, html ?? text.replace(/\n/g, '<br/>\n')]
  }

  add_body_filter(ct_match: unknown, filter: BodyFilter['filter']) {
    this.parse_body = true
    this.body_filters.push({ ct_match, filter })
  }

  incr_mime_count() {
    this.mime_part_count++
  }
}

stateAccessors(Transaction, 'state', {
  uuid: 'uuid',
  mail_from: 'mailFrom',
  rcpt_to: 'rcptTo',
  notes: 'notes',
  results: 'results',
  header: 'header',
  message_stream: 'messageStream',
  parse_body: 'parseBody',
  data_bytes: 'dataBytes',
  discard_data: 'discardData',
  msg_status: 'msgStatus',
  rcpt_count: 'rcptCount',
  banner: 'banner',
  mime_part_count: 'mimePartCount',
  _relaying: 'relaying',
})
addLogMethods(Transaction, 'transaction')

// A function declaration, not an arrow: suites call `new fixtures.transaction.createTransaction()`, as core's
// connection.js once did, and an arrow function is not constructible.
export function createTransaction(uuid?: string, cfg?: Cfg) {
  return new Transaction(uuid, cfg)
}
