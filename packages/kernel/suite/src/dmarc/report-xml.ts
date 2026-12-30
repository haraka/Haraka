/*
 * A port of the report handling of dmarcagg.py (https://github.com/jrlevine/dmarcanal, commit
 * be5a295f3167dc61c15e275acdc40f2d2a83d3ac): the same lookups in the same order (`elf`, `elfall`), the same repairs and
 * the same refusals. Reports are checked and read here; the database, the retry loop and the mail handling are not
 * ported (see parse.ts and store.ts).
 *
 * BSD 2-Clause License
 *
 * Copyright (c) 2026, John L
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are met:
 *
 * 1. Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
 * AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
 * IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
 * FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
 * DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
 * CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
 * OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
 * OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */
import { isIP } from 'node:net'

/** Why a report mail did not become a report; the stable part of a `dmarc_failures` row. */
export type ParseFailureReason =
  | 'not-a-report'
  | 'no-attachment'
  | 'too-large'
  | 'bad-gzip'
  | 'bad-zip'
  | 'bad-xml'
  | 'not-dmarc'
  | 'missing-field'
  | 'bad-date'
  | 'too-many-records'

export class ReportFailure extends Error {
  readonly reason: ParseFailureReason
  constructor(reason: ParseFailureReason, detail: string) {
    super(detail)
    this.reason = reason
  }
}

export interface DmarcReport {
  readonly org: string
  readonly reportId: string
  readonly email: string | null
  /** ms since the epoch */
  readonly begin: number
  readonly end: number
  /** The policy domain, lower case. */
  readonly domain: string
  readonly adkim: string | null
  readonly aspf: string | null
  readonly p: string
  readonly sp: string | null
  readonly pct: number | null
}

export interface DmarcAuthResult {
  readonly kind: 'dkim' | 'spf'
  readonly domain: string
  readonly selector: string | null
  readonly result: string | null
}

export interface DmarcRecord {
  readonly sourceIp: string
  readonly count: number
  readonly disposition: 'none' | 'quarantine' | 'reject' | null
  readonly dkimAligned: boolean | null
  readonly spfAligned: boolean | null
  readonly reason: string | null
  readonly headerFrom: string | null
  readonly envelopeFrom: string | null
  readonly auth: readonly DmarcAuthResult[]
}

export interface ParsedReport {
  readonly report: DmarcReport
  readonly records: readonly DmarcRecord[]
  /** Records dropped for an unusable source IP or count. */
  readonly skipped: number
}

export const MAX_RECORDS = 200_000
/** dmarcagg.py's "a long time ago", for a begin date that is not a number or is zero. */
const LONG_AGO = 1328176549
const MAX_DEPTH = 16
/** Elements alive at once: a record is read and dropped when it ends, so only the header and extensions count. */
const MAX_LIVE_ELEMENTS = 100_000
/** Every field is a name, an address or a short comment. */
const MAX_TEXT = 4096
const NS = 'urn:ietf:params:xml:ns:dmarc-2.0'
const PREDEFINED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }
const NAME_START = /[A-Za-z_]/
const NAME_REST = /[\w.:-]/

const bad = (detail: string): never => {
  throw new ReportFailure('bad-xml', detail)
}

function decodeEntities(s: string): string {
  if (!s.includes('&')) return s
  return s.replace(/&([^;&]*);?/g, (all, ref: string) => {
    if (!all.endsWith(';')) return bad('unterminated entity reference')
    const predefined = PREDEFINED[ref]
    if (predefined !== undefined) return predefined
    const m = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/.exec(ref)
    const code = m ? (m[1] === undefined ? Number(m[2]) : Number.parseInt(m[1], 16)) : -1
    if (code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return bad(`entity &${ref}; is not allowed`)
    return String.fromCodePoint(code)
  })
}

type Namespaced = 'plain' | 'dmarc2' | 'other'

interface El {
  readonly name: string
  readonly ns: Namespaced
  /** The text before the first child element (ElementTree's `.text`); null when there is none. */
  text: string | null
  readonly children: El[]
}

interface Scope {
  readonly declared: ReadonlyMap<string, string>
  readonly parent: Scope | null
}

const lookup = (scope: Scope | null, prefix: string): string | undefined => {
  for (let s = scope; s !== null; s = s.parent) {
    const ns = s.declared.get(prefix)
    if (ns !== undefined) return ns
  }
  return undefined
}

interface Events {
  open(qname: string, declarations: ReadonlyMap<string, string>): void
  text(text: string): void
  close(): void
}

/**
 * A strict reader of one XML 1.0 document, as events. A DOCTYPE with an internal subset is refused, as is every entity
 * but the five predefined ones and character references: an entity bomb or an external entity is not expanded.
 */
function walk(s: string, events: Events): void {
  const stack: string[] = []
  let i = s.charCodeAt(0) === 0xfeff ? 1 : 0
  let rooted = false
  const space = (j: number) => {
    while (/\s/.test(s[j] ?? '')) j++
    return j
  }
  const name = (j: number) => {
    if (!NAME_START.test(s[j] ?? '')) bad('bad name')
    while (NAME_REST.test(s[j] ?? '')) j++
    return j
  }
  const text = (raw: string, literal: boolean) => {
    if (stack.length > 0) events.text(literal ? raw : decodeEntities(raw))
    else if (raw.trim() !== '') bad('text outside the root element')
  }
  while (i < s.length) {
    const lt = s.indexOf('<', i)
    const stop = lt === -1 ? s.length : lt
    if (stop > i) text(s.slice(i, stop), false)
    if (lt === -1) break
    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      if (end === -1) bad('unterminated comment')
      i = end + 3
    } else if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9)
      if (end === -1) bad('unterminated CDATA section')
      text(s.slice(lt + 9, end), true)
      i = end + 3
    } else if (s.startsWith('<?', lt)) {
      const end = s.indexOf('?>', lt + 2)
      if (end === -1) bad('unterminated processing instruction')
      i = end + 2
    } else if (s.startsWith('<!DOCTYPE', lt)) {
      const end = s.indexOf('>', lt)
      if (end === -1 || s.slice(lt, end).includes('[')) bad('a DOCTYPE with an internal subset is not allowed')
      i = end + 1
    } else if (s.startsWith('<!', lt)) {
      bad('declarations are not allowed')
    } else if (s.startsWith('</', lt)) {
      const end = s.indexOf('>', lt)
      if (end === -1) bad('unterminated end tag')
      const qname = s.slice(lt + 2, end).trim()
      if (stack.pop() !== qname) bad(`mismatched end tag </${qname}>`)
      events.close()
      i = end + 1
    } else {
      let j = name(lt + 1)
      const qname = s.slice(lt + 1, j)
      const declarations = new Map<string, string>()
      for (;;) {
        j = space(j)
        const c = s[j]
        if (c === undefined) bad('unterminated tag')
        if (c === '>' || c === '/') break
        const start = j
        j = name(j)
        const attribute = s.slice(start, j)
        j = space(j)
        if (s[j] !== '=') bad('attribute without a value')
        j = space(j + 1)
        const quote = s[j]
        const close = quote === '"' || quote === "'" ? s.indexOf(quote, j + 1) : -1
        if (close === -1) bad('attribute value not quoted')
        const value = s.slice(j + 1, close)
        if (value.includes('<')) bad('"<" in an attribute value')
        if (attribute === 'xmlns' || attribute.startsWith('xmlns:'))
          declarations.set(attribute === 'xmlns' ? '' : attribute.slice(6), decodeEntities(value))
        j = close + 1
      }
      const selfClosing = s[j] === '/'
      if (selfClosing) j++
      if (s[j] !== '>') bad('bad tag')
      if (stack.length === 0) {
        if (rooted) bad('more than one root element')
        rooted = true
      }
      if (stack.length >= MAX_DEPTH) bad('elements nested too deeply')
      stack.push(qname)
      events.open(qname, declarations)
      if (selfClosing) {
        stack.pop()
        events.close()
      }
      i = j + 1
    }
  }
  if (!rooted) bad('no root element')
  if (stack.length > 0) bad('unterminated element')
}

/** `find(a)`, then `find('a:a')` with the namespace `a` names: the element as dmarcagg.py's `elf` looks for it. */
function find(e: El, a: string): El | null {
  return (
    e.children.find((c) => c.ns === 'plain' && c.name === a) ??
    e.children.find((c) => c.ns === 'dmarc2' && c.name === a) ??
    null
  )
}

/** The element `a` of `e`. A required element that is missing refuses the report, naming it. */
function elf(e: El, a: string, noneok = false): El | null {
  const m = find(e, a)
  if (m !== null || noneok) return m
  throw new ReportFailure('missing-field', `no <${a}> in <${e.name}>`)
}

/** Every `a` of `e`: the plain ones, else the namespaced ones. */
function elfall(e: El, a: string): El[] {
  const plain = e.children.filter((c) => c.ns === 'plain' && c.name === a)
  return plain.length > 0 ? plain : e.children.filter((c) => c.ns === 'dmarc2' && c.name === a)
}

const clip = (s: string, max = 255) => (s.length > max ? s.slice(0, max) : s)
const text = (e: El | null): string | null => (e?.text == null ? null : e.text.trim())
const isdecimal = (s: string | null): s is string => s !== null && /^[0-9]{1,12}$/.test(s)

const DISPOSITIONS = ['none', 'quarantine', 'reject']
const DKIM_RESULTS = ['none', 'neutral', 'pass', 'fail', 'temperror', 'permerror']
const SPF_RESULTS = ['none', 'neutral', 'pass', 'fail', 'softfail', 'temperror', 'permerror']
const oneOf = <T extends string>(value: string | null, allowed: readonly T[]): T | null =>
  allowed.includes(value as T) ? (value as T) : null
const alignment = (value: string | null): boolean | null => (value === 'pass' ? true : value === 'fail' ? false : null)

function authResults(rec: El): DmarcAuthResult[] {
  const out: DmarcAuthResult[] = []
  const authres = elf(rec, 'auth_results', true)
  if (authres === null) return out
  for (const dkim of elfall(authres, 'dkim')) {
    const domain = elf(dkim, 'domain', true)
    const dkdomain = text(domain)
    if (!dkdomain) continue
    const dkresult = text(elf(dkim, 'result'))
    const dksel = elf(dkim, 'selector', true)
    out.push({
      kind: 'dkim',
      domain: clip(dkdomain.toLowerCase()),
      selector: dksel === null ? null : text(dksel),
      result: oneOf(dkresult, DKIM_RESULTS),
    })
  }
  for (const spf of elfall(authres, 'spf')) {
    const spfdomain = text(elf(spf, 'domain', true))
    if (!spfdomain) continue
    let spfresult = text(elf(spf, 'result'))
    if (spfresult === 'hardfail') spfresult = 'fail'
    out.push({
      kind: 'spf',
      domain: clip(spfdomain.toLowerCase()),
      selector: null,
      result: oneOf(spfresult, SPF_RESULTS),
    })
  }
  return out
}

/** One `record`; null when its source IP or count is unusable. */
function readRecord(rec: El): DmarcRecord | null {
  const row = elf(rec, 'row') as El
  const ip = text(elf(row, 'source_ip'))?.toLowerCase()
  if (!ip) return null
  const count = text(elf(row, 'count'))
  const polval = elf(row, 'policy_evaluated') as El
  const disp = oneOf(text(elf(polval, 'disposition')), DISPOSITIONS)
  const dkim_align = alignment(text(elf(polval, 'dkim', true)))
  const spf_align = alignment(text(elf(polval, 'spf', true)))
  let reason: string | null = null
  const preason = elf(polval, 'reason', true)
  if (preason !== null) {
    const type = elf(preason, 'type', true)
    if (type !== null) {
      reason = text(type) ?? ''
      const prc = text(elf(preason, 'comment', true))
      if (prc !== null) reason += `/${prc}`
    }
  }
  const ids = elf(rec, 'identifiers', true) ?? elf(rec, 'identities', true)
  const identifier_hfrom = ids === null ? null : text(elf(ids, 'header_from'))
  const envelope_from = ids === null ? null : text(elf(ids, 'envelope_from', true))
  const valid = ip.includes(':') ? isIP(ip) === 6 : /^\d+\.\d+\.\d+\.\d+$/.test(ip) && isIP(ip) === 4
  if (!valid || count === null || !/^[0-9]{1,10}$/.test(count)) return null
  return {
    sourceIp: ip,
    count: Number(count),
    disposition: disp as DmarcRecord['disposition'],
    dkimAligned: dkim_align,
    spfAligned: spf_align,
    reason: reason === null ? null : clip(reason),
    headerFrom: identifier_hfrom ? clip(identifier_hfrom.toLowerCase()) : null,
    envelopeFrom: envelope_from ? clip(envelope_from.toLowerCase()) : null,
    auth: authResults(rec),
  }
}

interface RecordList {
  readonly records: DmarcRecord[]
  skipped: number
  /** The refusal at the first record that could not be read: dmarcagg.py stops there. */
  failure: ReportFailure | null
}

/** The root element, and its `record` children read one by one so a large report never sits in memory as a tree. */
function readDocument(s: string, maxRecords: number): { root: El; plain: RecordList; namespaced: RecordList } {
  const plain: RecordList = { records: [], skipped: 0, failure: null }
  const namespaced: RecordList = { records: [], skipped: 0, failure: null }
  const open: { el: El; scope: Scope; liveBefore: number }[] = []
  let root: El | null = null
  let live = 0
  walk(s, {
    open(qname, declarations) {
      const parent = open.at(-1)
      const scope: Scope = { declared: declarations, parent: parent?.scope ?? null }
      const colon = qname.indexOf(':')
      const prefix = colon < 0 ? '' : qname.slice(0, colon)
      const uri = lookup(scope, prefix) ?? (prefix === '' ? '' : bad(`undeclared prefix ${prefix}`))
      const el: El = {
        name: qname.slice(colon + 1),
        ns: uri === '' ? 'plain' : uri === NS ? 'dmarc2' : 'other',
        text: null,
        children: [],
      }
      if (++live > MAX_LIVE_ELEMENTS) bad('too many elements')
      parent?.el.children.push(el)
      root ??= el
      open.push({ el, scope, liveBefore: live - 1 })
    },
    text(chunk) {
      const top = (open.at(-1) as (typeof open)[number]).el
      if (top.children.length === 0) top.text = clip(`${top.text ?? ''}${chunk}`, MAX_TEXT)
    },
    close() {
      const done = open.pop() as (typeof open)[number]
      const parent = open.at(-1)
      if (open.length !== 1 || done.el.name !== 'record' || done.el.ns === 'other' || !parent) return
      parent.el.children.pop()
      live = done.liveBefore
      const list = done.el.ns === 'plain' ? plain : namespaced
      if (list.failure) return
      try {
        const record = readRecord(done.el)
        if (record === null) list.skipped++
        else if (list.records.length >= maxRecords)
          throw new ReportFailure('too-many-records', `more than ${maxRecords} records`)
        else list.records.push(record)
      } catch (err) {
        if (!(err instanceof ReportFailure) || err.reason === 'too-many-records') throw err
        list.failure = err
      }
    },
  })
  return { root: root as unknown as El, plain, namespaced }
}

/**
 * The report in `xml`, as dmarcagg.py's `dmagg` reads it. Throws `ReportFailure`: for an element it requires and the
 * report lacks (it names it), a bogus end date, or XML that is not well formed or not safe to read. Repairs: a begin date
 * that is not a number or is `0` is dmarcagg.py's "a long time ago", a `pct` that is not a number is null, an
 * unknown disposition, alignment or result is null, `hardfail` is `fail`, and a record without a source IP, a dotted-quad
 * or IPv6 address or a count, or an auth result without a domain, is dropped. A missing report id is `fallbackReportId`
 * (the one in the mail's subject).
 */
export function parseReportXml(
  xml: Uint8Array,
  { maxRecords = MAX_RECORDS, fallbackReportId = null }: { maxRecords?: number; fallbackReportId?: string | null } = {},
): ParsedReport {
  const { root: xp, plain, namespaced } = readDocument(new TextDecoder(encodingOf(xml)).decode(xml), maxRecords)
  if (find(xp, 'report_metadata') === null)
    throw new ReportFailure('not-dmarc', 'no <report_metadata>: not a DMARC report')
  const metadata = elf(xp, 'report_metadata') as El
  const daterange = elf(metadata, 'date_range') as El
  const efrom = text(elf(daterange, 'begin')) ?? ''
  const begin = !isdecimal(efrom) || efrom === '0' ? LONG_AGO : Number(efrom)
  const eto = text(elf(daterange, 'end')) ?? ''
  if (!isdecimal(eto) || eto === '0') throw new ReportFailure('bad-date', `end date ${eto}`)
  const eorg = text(elf(metadata, 'org_name'))
  if (!eorg) throw new ReportFailure('missing-field', 'empty <org_name>')
  const eid = text(elf(metadata, 'report_id', true)) || fallbackReportId
  if (!eid) throw new ReportFailure('missing-field', 'no <report_id>')
  const eemail = text(elf(metadata, 'email', true))
  const polpub = elf(xp, 'policy_published') as El
  const domain = text(elf(polpub, 'domain'))
  if (!domain) throw new ReportFailure('missing-field', 'empty <domain> in <policy_published>')
  const lower = (e: El | null) => text(e)?.toLowerCase() || null
  const policy_p = lower(elf(polpub, 'p'))
  if (!policy_p) throw new ReportFailure('missing-field', 'empty <p> in <policy_published>')
  const policy_pct = text(elf(polpub, 'pct', true))
  const list = plain.records.length + plain.skipped > 0 || plain.failure ? plain : namespaced
  if (list.failure) throw list.failure
  return {
    report: {
      org: clip(eorg),
      reportId: clip(eid),
      email: eemail ? clip(eemail) : null,
      begin: begin * 1000,
      end: Number(eto) * 1000,
      domain: clip(domain.toLowerCase().replace(/\.$/, '')),
      adkim: lower(elf(polpub, 'adkim', true)),
      aspf: lower(elf(polpub, 'aspf', true)),
      p: policy_p,
      sp: lower(elf(polpub, 'sp', true)),
      pct: isdecimal(policy_pct) ? Number(policy_pct) : null,
    },
    records: list.records,
    skipped: list.skipped,
  }
}

/** The encoding the XML declaration names when the platform knows it; UTF-8 otherwise. */
function encodingOf(xml: Uint8Array): string {
  const head = new TextDecoder('latin1').decode(xml.subarray(0, 200))
  const label = /^\s*<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._-]{1,40})["']/.exec(head)?.[1]
  if (label === undefined) return 'utf-8'
  try {
    return new TextDecoder(label).encoding
  } catch {
    return 'utf-8'
  }
}
