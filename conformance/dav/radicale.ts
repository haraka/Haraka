import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { parseXml, textOf, type XmlElement } from '#suite/dav/index'
import type { Writer } from '../../tools/lib/process.ts'
import { type Container, runDetached } from '../lib/docker.ts'
import { startDavServer } from './server.ts'

/** Radicale (GPL) runs only as a black-box container; its source is never read (07 §10a.3). */
export const RADICALE_IMAGE = 'tomsquest/docker-radicale:latest'

/** One server under comparison: where its root, the test user's principal and address book home are. */
export interface DiffTarget {
  readonly name: string
  /** `http://host:port` */
  readonly origin: string
  readonly root: string
  readonly principal: string
  readonly home: string
  readonly calendarHome: string
}

interface Ctx {
  readonly t: DiffTarget
  readonly book: string
  readonly calendar: string
  readonly etags: Map<string, string>
  token: string
}

export interface DiffStep {
  readonly name: string
  readonly method: string
  readonly path: (c: Ctx) => string
  readonly headers?: (c: Ctx) => Record<string, string>
  readonly body?: string | ((c: Ctx) => string)
}

const card = (uid: string, fn: string) =>
  `BEGIN:VCARD\r\nVERSION:4.0\r\nUID:${uid}\r\nFN:${fn}\r\nEMAIL:${uid}@example.com\r\nEND:VCARD\r\n`
const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"'
const propfind = (...props: string[]) =>
  `<d:propfind ${NS}><d:prop>${props.map((p) => `<${p}/>`).join('')}</d:prop></d:propfind>`
const sync = (token: string) =>
  `<d:sync-collection ${NS}><d:sync-token>${token}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`

/** The request sequence both servers get: discovery, address book CRUD, conditions, sync, reports, MOVE/COPY. */
export const STEPS: readonly DiffStep[] = [
  {
    name: 'principal discovery',
    method: 'PROPFIND',
    path: (c) => c.t.root,
    headers: () => ({ depth: '0' }),
    body: propfind('d:current-user-principal'),
  },
  {
    name: 'home discovery',
    method: 'PROPFIND',
    path: (c) => c.t.principal,
    headers: () => ({ depth: '0' }),
    body: propfind('c:addressbook-home-set', 'd:resourcetype'),
  },
  {
    name: 'extended MKCOL',
    method: 'MKCOL',
    path: (c) => c.book,
    body: `<d:mkcol ${NS}><d:set><d:prop><d:resourcetype><d:collection/><c:addressbook/></d:resourcetype><d:displayname>Diff</d:displayname></d:prop></d:set></d:mkcol>`,
  },
  { name: 'MKCOL on an existing book', method: 'MKCOL', path: (c) => c.book },
  {
    name: 'book properties',
    method: 'PROPFIND',
    path: (c) => c.book,
    headers: () => ({ depth: '0' }),
    body: propfind(
      'd:resourcetype',
      'd:displayname',
      'c:supported-address-data',
      'd:sync-token',
      'd:current-user-privilege-set',
      'd:supported-report-set',
    ),
  },
  {
    name: 'PUT new card',
    method: 'PUT',
    path: (c) => `${c.book}a.vcf`,
    headers: () => ({ 'content-type': 'text/vcard', 'if-none-match': '*' }),
    body: card('a', 'Ann Alpha'),
  },
  {
    name: 'PUT If-None-Match * on existing',
    method: 'PUT',
    path: (c) => `${c.book}a.vcf`,
    headers: () => ({ 'content-type': 'text/vcard', 'if-none-match': '*' }),
    body: card('a', 'Ann'),
  },
  {
    name: 'PUT stale If-Match',
    method: 'PUT',
    path: (c) => `${c.book}a.vcf`,
    headers: () => ({ 'content-type': 'text/vcard', 'if-match': '"stale"' }),
    body: card('a', 'Ann'),
  },
  {
    name: 'PUT matching If-Match',
    method: 'PUT',
    path: (c) => `${c.book}a.vcf`,
    headers: (c) => ({ 'content-type': 'text/vcard', 'if-match': c.etags.get('a.vcf') ?? '' }),
    body: card('a', 'Ann A'),
  },
  {
    name: 'PUT second card',
    method: 'PUT',
    path: (c) => `${c.book}b.vcf`,
    headers: () => ({ 'content-type': 'text/vcard' }),
    body: card('b', 'Bob Beta'),
  },
  {
    name: 'PUT duplicate UID',
    method: 'PUT',
    path: (c) => `${c.book}dup.vcf`,
    headers: () => ({ 'content-type': 'text/vcard' }),
    body: card('a', 'Again'),
  },
  {
    name: 'PUT into a missing book',
    method: 'PUT',
    path: (c) => `${c.t.home}nobook/x.vcf`,
    headers: () => ({ 'content-type': 'text/vcard' }),
    body: card('x', 'X'),
  },
  { name: 'GET card', method: 'GET', path: (c) => `${c.book}a.vcf` },
  {
    name: 'GET If-None-Match current',
    method: 'GET',
    path: (c) => `${c.book}a.vcf`,
    headers: (c) => ({ 'if-none-match': c.etags.get('a.vcf') ?? '' }),
  },
  { name: 'GET missing', method: 'GET', path: (c) => `${c.book}missing.vcf` },
  {
    name: 'PROPFIND Depth 1',
    method: 'PROPFIND',
    path: (c) => c.book,
    headers: () => ({ depth: '1' }),
    body: propfind('d:getetag', 'd:getcontenttype'),
  },
  {
    name: 'PROPFIND Depth infinity',
    method: 'PROPFIND',
    path: (c) => c.book,
    headers: () => ({ depth: 'infinity' }),
    body: propfind('d:getetag'),
  },
  { name: 'initial sync', method: 'REPORT', path: (c) => c.book, body: () => sync('') },
  {
    name: 'DELETE stale If-Match',
    method: 'DELETE',
    path: (c) => `${c.book}b.vcf`,
    headers: () => ({ 'if-match': '"stale"' }),
  },
  { name: 'DELETE card', method: 'DELETE', path: (c) => `${c.book}b.vcf` },
  {
    name: 'PUT third card',
    method: 'PUT',
    path: (c) => `${c.book}c.vcf`,
    headers: () => ({ 'content-type': 'text/vcard' }),
    body: card('c', 'Cy Gamma'),
  },
  { name: 'delta sync', method: 'REPORT', path: (c) => c.book, body: (c) => sync(c.token) },
  {
    name: 'sync with a foreign token',
    method: 'REPORT',
    path: (c) => c.book,
    body: () => sync('http://example.com/not-a-token'),
  },
  {
    name: 'addressbook-query FN contains',
    method: 'REPORT',
    path: (c) => c.book,
    headers: () => ({ depth: '1' }),
    body: `<c:addressbook-query ${NS}><d:prop><d:getetag/></d:prop><c:filter><c:prop-filter name="FN"><c:text-match match-type="contains">gamma</c:text-match></c:prop-filter></c:filter></c:addressbook-query>`,
  },
  {
    name: 'addressbook-multiget',
    method: 'REPORT',
    path: (c) => c.book,
    body: (c) =>
      `<c:addressbook-multiget ${NS}><d:prop><d:getetag/><c:address-data/></d:prop><d:href>${c.book}a.vcf</d:href><d:href>${c.book}missing.vcf</d:href></c:addressbook-multiget>`,
  },
  {
    name: 'PROPPATCH displayname and a dead property',
    method: 'PROPPATCH',
    path: (c) => c.book,
    body: `<d:propertyupdate ${NS} xmlns:x="urn:x"><d:set><d:prop><d:displayname>Renamed</d:displayname><x:colour>blue</x:colour></d:prop></d:set></d:propertyupdate>`,
  },
  {
    name: 'PROPPATCH a protected property',
    method: 'PROPPATCH',
    path: (c) => c.book,
    body: `<d:propertyupdate ${NS}><d:set><d:prop><d:getetag>x</d:getetag></d:prop></d:set></d:propertyupdate>`,
  },
  {
    name: 'MOVE card',
    method: 'MOVE',
    path: (c) => `${c.book}c.vcf`,
    headers: (c) => ({ destination: `${c.t.origin}${c.book}moved.vcf` }),
  },
  {
    name: 'MOVE without Overwrite onto existing',
    method: 'MOVE',
    path: (c) => `${c.book}moved.vcf`,
    headers: (c) => ({ destination: `${c.t.origin}${c.book}a.vcf`, overwrite: 'F' }),
  },
  { name: 'unknown REPORT', method: 'REPORT', path: (c) => c.book, body: `<d:expand-property ${NS}/>` },
  { name: 'DELETE book', method: 'DELETE', path: (c) => c.book },
  {
    name: 'PROPFIND deleted book',
    method: 'PROPFIND',
    path: (c) => c.book,
    headers: () => ({ depth: '0' }),
    body: propfind('d:resourcetype'),
  },
]

const CNS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"'
const ics = (uid: string, body: readonly string[], comp = 'VEVENT') =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//diff//EN',
    `BEGIN:${comp}`,
    `UID:${uid}`,
    'DTSTAMP:20260101T000000Z',
    ...body,
    `END:${comp}`,
    'END:VCALENDAR',
    '',
  ].join('\r\n')
const calQuery = (filter: string) =>
  `<c:calendar-query ${CNS}><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR">${filter}</c:comp-filter></c:filter></c:calendar-query>`

/** The CalDAV half: MKCALENDAR, component restrictions, time-range and text queries, multiget, free-busy, sync. */
export const CALDAV_STEPS: readonly DiffStep[] = [
  {
    name: 'MKCALENDAR',
    method: 'MKCALENDAR',
    path: (c) => c.calendar,
    body: `<c:mkcalendar ${CNS}><d:set><d:prop><d:displayname>Diff</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`,
  },
  { name: 'MKCALENDAR on an existing calendar', method: 'MKCALENDAR', path: (c) => c.calendar },
  {
    name: 'calendar properties',
    method: 'PROPFIND',
    path: (c) => c.calendar,
    headers: () => ({ depth: '0' }),
    body: `<d:propfind ${CNS}><d:prop><d:resourcetype/><d:displayname/><c:supported-calendar-component-set/></d:prop></d:propfind>`,
  },
  {
    name: 'PUT event',
    method: 'PUT',
    path: (c) => `${c.calendar}m.ics`,
    headers: () => ({ 'content-type': 'text/calendar' }),
    body: ics('m', ['DTSTART:20260302T090000Z', 'DTEND:20260302T100000Z', 'SUMMARY:Morning meeting']),
  },
  {
    name: 'PUT second event',
    method: 'PUT',
    path: (c) => `${c.calendar}l.ics`,
    headers: () => ({ 'content-type': 'text/calendar' }),
    body: ics('l', ['DTSTART:20260302T120000Z', 'DTEND:20260302T130000Z', 'SUMMARY:Lunch', 'STATUS:TENTATIVE']),
  },
  {
    name: 'PUT a VTODO into a VEVENT calendar',
    method: 'PUT',
    path: (c) => `${c.calendar}t.ics`,
    headers: () => ({ 'content-type': 'text/calendar' }),
    body: ics('t', ['SUMMARY:Task'], 'VTODO'),
  },
  {
    name: 'PUT duplicate calendar UID',
    method: 'PUT',
    path: (c) => `${c.calendar}dup.ics`,
    headers: () => ({ 'content-type': 'text/calendar' }),
    body: ics('m', ['DTSTART:20260303T090000Z']),
  },
  {
    name: 'calendar-query time range',
    method: 'REPORT',
    path: (c) => c.calendar,
    headers: () => ({ depth: '1' }),
    body: calQuery(
      '<c:comp-filter name="VEVENT"><c:time-range start="20260302T000000Z" end="20260302T110000Z"/></c:comp-filter>',
    ),
  },
  {
    name: 'calendar-query text-match',
    method: 'REPORT',
    path: (c) => c.calendar,
    headers: () => ({ depth: '1' }),
    body: calQuery(
      '<c:comp-filter name="VEVENT"><c:prop-filter name="SUMMARY"><c:text-match>LUNCH</c:text-match></c:prop-filter></c:comp-filter>',
    ),
  },
  {
    name: 'calendar-query is-not-defined',
    method: 'REPORT',
    path: (c) => c.calendar,
    headers: () => ({ depth: '1' }),
    body: calQuery(
      '<c:comp-filter name="VEVENT"><c:prop-filter name="STATUS"><c:is-not-defined/></c:prop-filter></c:comp-filter>',
    ),
  },
  {
    name: 'calendar-multiget',
    method: 'REPORT',
    path: (c) => c.calendar,
    body: (c) =>
      `<c:calendar-multiget ${CNS}><d:prop><d:getetag/></d:prop><d:href>${c.calendar}m.ics</d:href><d:href>${c.calendar}none.ics</d:href></c:calendar-multiget>`,
  },
  {
    name: 'free-busy-query',
    method: 'REPORT',
    path: (c) => c.calendar,
    headers: () => ({ depth: '1' }),
    body: `<c:free-busy-query ${CNS}><c:time-range start="20260302T000000Z" end="20260303T000000Z"/></c:free-busy-query>`,
  },
  { name: 'calendar sync', method: 'REPORT', path: (c) => c.calendar, body: () => sync('') },
  { name: 'DELETE calendar', method: 'DELETE', path: (c) => c.calendar },
]

/** Server-specific paths and values replaced by placeholders, so two servers' answers compare. */
function normaliseText(s: string, c: Ctx): string {
  return s
    .replaceAll(c.t.origin, '{origin}')
    .replaceAll(c.book, '{book}/')
    .replaceAll(c.calendar, '{calendar}/')
    .replaceAll(c.t.home, '{home}/')
    .replaceAll(c.t.principal, '{principal}/')
    .replace(/\/+$/, '/')
    .trim()
}

const VOLATILE = new Set([
  '{DAV:}getetag',
  '{DAV:}sync-token',
  '{http://calendarserver.org/ns/}getctag',
  '{urn:ietf:params:xml:ns:carddav}address-data',
  '{DAV:}supported-report-set',
  '{DAV:}current-user-privilege-set',
  '{urn:ietf:params:xml:ns:carddav}supported-address-data',
])

/** A multistatus as sorted `href status` and `href prop status [value]` lines. */
export function normaliseMultistatus(body: string, c: Ctx): string[] {
  let doc: XmlElement
  try {
    doc = parseXml(body)
  } catch {
    return ['<not XML>']
  }
  const lines: string[] = []
  const els = (e: XmlElement, name: string) =>
    e.children.filter((x): x is XmlElement => typeof x !== 'string' && x.name === name)
  const status = (e: XmlElement) => textOf(els(e, '{DAV:}status')[0] ?? e).match(/HTTP\/1\.\d (\d+)/)?.[1] ?? '?'
  for (const r of els(doc, '{DAV:}response')) {
    const href = normaliseText(decodeURIComponent(textOf(els(r, '{DAV:}href')[0] ?? r)), c)
    if (els(r, '{DAV:}status').length) lines.push(`${href} ${status(r)}`)
    for (const ps of els(r, '{DAV:}propstat')) {
      const st = status(ps)
      for (const prop of els(ps, '{DAV:}prop'))
        for (const p of prop.children) {
          if (typeof p === 'string') continue
          const value =
            st === '200' && !VOLATILE.has(p.name)
              ? ` ${normaliseText(textOf(p).replace(/\s+/g, ' '), c)}`.trimEnd()
              : ''
          lines.push(`${href} ${p.name} ${st}${value}`)
        }
    }
  }
  return lines.sort()
}

/** The FREEBUSY lines of a text/calendar answer, unfolded, with FBTYPE quoting normalised. */
export const freeBusyLines = (text: string): string[] =>
  text
    .replace(/\r?\n[ \t]/g, '')
    .split(/\r?\n/)
    .filter((l) => l.startsWith('FREEBUSY'))
    .map((l) => l.replace(/"/g, ''))

export interface StepResult {
  readonly step: string
  readonly status: number
  readonly body: readonly string[]
}

/** Runs every step against one server as `user`. */
export async function runSteps(
  t: DiffTarget,
  user: string,
  steps: readonly DiffStep[] = [...STEPS, ...CALDAV_STEPS],
): Promise<StepResult[]> {
  const c: Ctx = { t, book: `${t.home}diff-book/`, calendar: `${t.calendarHome}diff-cal/`, etags: new Map(), token: '' }
  const auth = `Basic ${Buffer.from(`${user}:${user}`).toString('base64')}`
  const out: StepResult[] = []
  for (const s of steps) {
    const body = typeof s.body === 'function' ? s.body(c) : s.body
    const res = await fetch(`${t.origin}${s.path(c)}`, {
      method: s.method,
      redirect: 'manual',
      headers: {
        authorization: auth,
        ...(body !== undefined && { 'content-type': 'application/xml; charset=utf-8' }),
        ...s.headers?.(c),
      },
      ...(body !== undefined && { body }),
    })
    const text = await res.text()
    const etag = res.headers.get('etag')
    if (s.method === 'PUT' && etag) c.etags.set(s.path(c).slice(c.book.length), etag)
    if (s.method === 'GET' && etag) c.etags.set(s.path(c).slice(c.book.length), etag)
    const token = text.match(/<(?:\w+:)?sync-token>([^<]+)</)?.[1]
    if (token && s.name === 'initial sync') c.token = token
    out.push({
      step: s.name,
      status: res.status,
      body: res.status === 207 ? normaliseMultistatus(text, c) : freeBusyLines(text),
    })
  }
  return out
}

export interface Difference {
  readonly step: string
  readonly ours: StepResult
  readonly theirs: StepResult
}

export function differences(ours: readonly StepResult[], theirs: readonly StepResult[]): Difference[] {
  const out: Difference[] = []
  ours.forEach((o, i) => {
    const r = theirs[i] as StepResult
    if (o.status !== r.status || JSON.stringify(o.body) !== JSON.stringify(r.body))
      out.push({ step: o.step, ours: o, theirs: r })
  })
  return out
}

/** Radicale with no authentication (any login is a user) and owner-only rights, on 127.0.0.1:`port`. */
export async function startRadicale(work: string, port: number, bin = 'docker'): Promise<Container> {
  const config = path.join(work, 'radicale')
  fs.mkdirSync(config, { recursive: true })
  fs.writeFileSync(
    path.join(config, 'config'),
    '[server]\nhosts = 0.0.0.0:5232\n[auth]\ntype = none\n[storage]\nfilesystem_folder = /data/collections\n[rights]\ntype = owner_only\n',
  )
  return runDetached(
    'haraka-v4-radicale',
    ['-p', `127.0.0.1:${port}:5232`, '-v', `${path.resolve(config)}:/config:ro`, RADICALE_IMAGE],
    bin,
  )
}

export async function waitFor(url: string, tries = 50, delayMs = 200): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      await fetch(url, { method: 'OPTIONS' })
      return
    } catch {
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
  throw new Error(`${url} did not answer`)
}

/**
 * usage: node conformance/dav/radicale.ts [--radicale http://127.0.0.1:40232 | --start-radicale --radicale-port 40232]
 *   [--expected conformance/dav/radicale-expected.json] [--output file]
 * Runs the same steps against this server (started here) and Radicale, prints the differences; an undocumented
 * difference fails the run.
 */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      radicale: { type: 'string' },
      'start-radicale': { type: 'boolean', default: false },
      'radicale-port': { type: 'string', default: '40232' },
      work: { type: 'string', default: 'conformance/work/radicale' },
      expected: { type: 'string', default: path.join(import.meta.dirname, 'radicale-expected.json') },
      output: { type: 'string' },
    },
  })
  const container = values['start-radicale']
    ? await startRadicale(values.work, Number(values['radicale-port']), bin)
    : null
  const server = await startDavServer()
  try {
    const radicaleOrigin = values.radicale ?? `http://127.0.0.1:${values['radicale-port']}`
    await waitFor(`${radicaleOrigin}/`)
    const user = 'user01'
    const ours = await runSteps(
      {
        name: 'haraka',
        origin: server.url,
        root: '/dav/',
        principal: `/dav/principals/${user}/`,
        home: `/dav/addressbooks/${user}/`,
        calendarHome: `/dav/calendars/${user}/`,
      },
      user,
    )
    const theirs = await runSteps(
      {
        name: 'radicale',
        origin: radicaleOrigin,
        root: '/',
        principal: `/${user}/`,
        home: `/${user}/`,
        calendarHome: `/${user}/`,
      },
      user,
    )
    const diffs = differences(ours, theirs)
    if (values.output) fs.writeFileSync(values.output, `${JSON.stringify(diffs, null, 1)}\n`)
    const expected = JSON.parse(fs.readFileSync(values.expected, 'utf8')) as Record<string, string>
    const unexpected = diffs.filter((d) => !(d.step in expected)).map((d) => d.step)
    const same = Object.keys(expected).filter((step) => !diffs.some((d) => d.step === step))
    out.write(`${JSON.stringify({ steps: ours.length, differences: diffs.length, unexpected, same }, null, 1)}\n`)
    return unexpected.length ? 1 : 0
  } finally {
    await server.close()
    await container?.stop()
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
