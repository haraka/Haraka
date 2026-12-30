import { gunzipSync, inflateRawSync } from 'node:zlib'
import { parseXml, type XmlElement, XmlError } from '#dav'

/**
 * dmarcagg.py's `dmagg`, transcribed statement by statement over the DAV module's XML reader (a different reader from
 * the parser's): what it would insert for an XML report, or null where it stops (a missing required element, a bogus
 * end date, XML ElementTree refuses). Names are his. Values carry the parser's normalisations (text trimmed, domains,
 * addresses and policy tags lower case, times in ms) and its refusal to store a record with an unusable count.
 */
export interface Inserted {
  report: Record<string, unknown>
  records: Record<string, unknown>[]
}

const NS = 'urn:ietf:params:xml:ns:dmarc-2.0'

class Stop extends Error {}

const elements = (e: XmlElement) => e.children.filter((c): c is XmlElement => typeof c !== 'string')

function elf(e: XmlElement, a: string, noneok = false): XmlElement | null {
  const m = elements(e).find((c) => c.name === `{}${a}`) ?? elements(e).find((c) => c.name === `{${NS}}${a}`)
  if (m || noneok) return m ?? null
  throw new Stop(`No attribute ${a}`)
}

const elfall = (e: XmlElement, a: string) => {
  const plain = elements(e).filter((c) => c.name === `{}${a}`)
  return plain.length ? plain : elements(e).filter((c) => c.name === `{${NS}}${a}`)
}

/** ElementTree's `.text`: the text before the first child element; null when none. */
const text = (e: XmlElement | null): string | null => {
  const first = e?.children[0]
  return typeof first === 'string' ? first : null
}
const tx = (e: XmlElement | null) => text(e)?.trim() ?? null
const isdecimal = (s: string | null) => s !== null && /^[0-9]+$/.test(s)

export function oracle(xml: Uint8Array, fallbackReportId: string | null = null): Inserted | null {
  try {
    return dmagg(xml, fallbackReportId)
  } catch (err) {
    if (err instanceof Stop || err instanceof XmlError) return null
    throw err
  }
}

function dmagg(xml: Uint8Array, fallbackReportId: string | null): Inserted {
  const label = /^\s*<\?xml[^>]*?encoding\s*=\s*["']([\w.-]+)["']/.exec(
    Buffer.from(xml.subarray(0, 200)).toString('latin1'),
  )?.[1]
  const xp = parseXml(new TextDecoder(label ?? 'utf-8').decode(xml))
  const metadata = elf(xp, 'report_metadata') as XmlElement
  const daterange = elf(metadata, 'date_range') as XmlElement
  let efrom = tx(elf(daterange, 'begin')) ?? ''
  if (!isdecimal(efrom) || efrom === '0') efrom = '1328176549'
  const eto = tx(elf(daterange, 'end')) ?? ''
  if (!isdecimal(eto) || eto === '0') throw new Stop('bogus to date')
  const eorg = tx(elf(metadata, 'org_name'))
  const eid = tx(elf(metadata, 'report_id')) || fallbackReportId
  const eemail = tx(elf(metadata, 'email', true))
  const polpub = elf(xp, 'policy_published') as XmlElement
  const domain = tx(elf(polpub, 'domain'))
  const policy_adkim = tx(elf(polpub, 'adkim', true))
  const policy_aspf = tx(elf(polpub, 'aspf', true))
  const policy_p = tx(elf(polpub, 'p'))
  const policy_sp = tx(elf(polpub, 'sp', true))
  let policy_pct = tx(elf(polpub, 'pct', true))
  if (policy_pct !== null && !isdecimal(policy_pct)) policy_pct = null
  if (!eorg || !eid || !domain || !policy_p) throw new Stop('null in a NOT NULL column')
  const lower = (s: string | null) => s?.toLowerCase() || null
  const report = {
    org: eorg,
    reportId: eid,
    email: eemail || null,
    begin: Number(efrom) * 1000,
    end: Number(eto) * 1000,
    domain: domain.toLowerCase().replace(/\.$/, ''),
    adkim: lower(policy_adkim),
    aspf: lower(policy_aspf),
    p: policy_p.toLowerCase(),
    sp: lower(policy_sp),
    pct: policy_pct === null ? null : Number(policy_pct),
  }
  const records: Record<string, unknown>[] = []
  for (const rec of elfall(xp, 'record')) {
    const row = elf(rec, 'row') as XmlElement
    const ip = tx(elf(row, 'source_ip'))
    if (!ip) continue
    const count = tx(elf(row, 'count'))
    const polval = elf(row, 'policy_evaluated') as XmlElement
    let disp = tx(elf(polval, 'disposition'))
    if (!['none', 'quarantine', 'reject'].includes(disp as string)) disp = null
    const align = (e: XmlElement | null) => {
      const v = tx(e)
      return v === 'pass' ? true : v === 'fail' ? false : null
    }
    const dkim_align = align(elf(polval, 'dkim', true))
    const spf_align = align(elf(polval, 'spf', true))
    let reason: string | null = null
    const preason = elf(polval, 'reason', true)
    if (preason !== null) {
      const type = elf(preason, 'type', true)
      if (type !== null) {
        reason = tx(type) ?? ''
        const prc = tx(elf(preason, 'comment', true))
        if (prc !== null) reason += `/${prc}`
      }
    }
    let ids = elf(rec, 'identifiers', true)
    if (ids === null) ids = elf(rec, 'identities', true)
    const identifier_hfrom = ids === null ? null : tx(elf(ids, 'header_from'))
    const envelope_from = ids === null ? null : tx(elf(ids, 'envelope_from', true))
    if (ip.includes(':') ? false : !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) continue
    if (!/^[0-9]+$/.test(count ?? '')) continue
    const auth: Record<string, unknown>[] = []
    const authres = elf(rec, 'auth_results', true)
    if (authres !== null) {
      for (const dkim of elfall(authres, 'dkim')) {
        const dkdomain = tx(elf(dkim, 'domain', true))
        if (!dkdomain) continue
        let dkresult = tx(elf(dkim, 'result'))
        if (!['none', 'neutral', 'pass', 'fail', 'temperror', 'permerror'].includes(dkresult as string)) dkresult = null
        auth.push({
          kind: 'dkim',
          domain: dkdomain.toLowerCase(),
          selector: tx(elf(dkim, 'selector', true)),
          result: dkresult,
        })
      }
      for (const spf of elfall(authres, 'spf')) {
        const spfdomain = tx(elf(spf, 'domain', true))
        if (!spfdomain) continue
        let spfresult = tx(elf(spf, 'result'))
        if (spfresult === 'hardfail') spfresult = 'fail'
        if (!['none', 'neutral', 'pass', 'fail', 'softfail', 'temperror', 'permerror'].includes(spfresult as string))
          spfresult = null
        auth.push({ kind: 'spf', domain: spfdomain.toLowerCase(), selector: null, result: spfresult })
      }
    }
    records.push({
      sourceIp: ip.toLowerCase(),
      count: Number(count),
      disposition: disp,
      dkimAligned: dkim_align,
      spfAligned: spf_align,
      reason,
      headerFrom: lower(identifier_hfrom),
      envelopeFrom: lower(envelope_from),
      auth,
    })
  }
  return { report, records }
}

/** The first entry of a zip: end of central directory, first central entry, its local header, its data. */
function firstEntry(zip: Buffer): Buffer {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  const cd = zip.readUInt32LE(eocd + 16)
  const method = zip.readUInt16LE(cd + 10)
  const size = zip.readUInt32LE(cd + 20)
  const local = zip.readUInt32LE(cd + 42)
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
  const data = zip.subarray(start, start + size)
  return method === 0 ? data : inflateRawSync(data)
}

/** The XML in a mail's first base64 part that is gzip, zip or XML; null when there is none. */
export function extractXml(raw: Uint8Array): Buffer | null {
  const mail = Buffer.from(raw).toString('latin1')
  const boundary = /boundary="?([^"\r\n;]+)"?/i.exec(mail)?.[1]
  const parts = boundary ? mail.split(`--${boundary}`).slice(1, -1) : [mail]
  for (const part of parts) {
    const [head = '', ...body] = part.split(/\r?\n\r?\n/)
    if (!/content-transfer-encoding:\s*base64/i.test(head)) continue
    const data = Buffer.from(body.join('\n\n'), 'base64')
    if (data[0] === 0x1f && data[1] === 0x8b) return gunzipSync(data)
    if (data[0] === 0x50 && data[1] === 0x4b) return firstEntry(data)
    if (data.toString('latin1').trimStart().startsWith('<')) return data
  }
  return null
}
