import type { Rights } from 'haraka/core'
import { type FileNode, type FilesQuota, fileEtag, httpDate, parseHttpDate, quoteEtag, type Times } from '#files'
import { D, type PropStat } from '../http.ts'
import type { DavPrivilege } from '../privileges.ts'
import type { PropRequest } from '../props.ts'
import { clark, textOf, type XmlElement, x } from '../xml.ts'
import { filesSyncToken } from './paths.ts'
import { activeLock, type LockView } from './lock-xml.ts'

export const MS = 'urn:schemas-microsoft-com:'
const W = (local: string) => clark(MS, local)

/** What a property is read from. `node` is null for the virtual `/dav/files/` and `Shared with me`. */
export interface PropSubject {
  readonly href: string
  readonly kind: 'collection' | 'file'
  readonly displayName: string
  readonly node: FileNode | null
  readonly rights: Rights
  /** Whether the user may read the node; a listed-only node shows three properties. */
  readonly readable: boolean
  readonly privileges: ReadonlySet<DavPrivilege>
  readonly locks: readonly LockView[]
  /** An in-memory scratch entry: it has no change log, so no sync token. */
  readonly scratch?: true
}

export interface PropContext {
  /** The shared pool of the account the subject lives in; null for the virtual folders. Read once per request. */
  readonly quota: () => Promise<FilesQuota | null>
}

type Value = readonly (XmlElement | string)[] | null

interface FileProperty {
  readonly name: string
  readonly allprop: boolean
  readonly value: (s: PropSubject, ctx: PropContext) => Value | Promise<Value>
}

const isFile = (s: PropSubject) => s.kind === 'file' && s.node !== null
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

const privilegeElements = (privileges: ReadonlySet<DavPrivilege>) =>
  [...privileges].map((p) => x(D('privilege'), {}, x(p)))

/** The properties a node the user may only list shows (WEBDAV.md §4.2 "Hidden members"). */
const LISTED = new Set([D('resourcetype'), D('displayname'), D('current-user-privilege-set')])

const PROPERTIES: readonly FileProperty[] = [
  {
    name: D('resourcetype'),
    allprop: true,
    value: (s) => (s.kind === 'collection' ? [x(D('collection'))] : []),
  },
  { name: D('displayname'), allprop: true, value: (s) => [s.displayName] },
  {
    name: D('getcontentlength'),
    allprop: true,
    value: (s) => (isFile(s) ? [String((s.node as FileNode).size)] : null),
  },
  {
    name: D('getcontenttype'),
    allprop: true,
    value: (s) => (isFile(s) ? [(s.node as FileNode).mediaType ?? 'application/octet-stream'] : null),
  },
  {
    name: D('getetag'),
    allprop: true,
    value: (s) => (isFile(s) ? [quoteEtag(fileEtag(s.node as FileNode))] : null),
  },
  { name: D('getlastmodified'), allprop: true, value: (s) => (s.node ? [httpDate(s.node.modified)] : null) },
  {
    name: D('creationdate'),
    allprop: true,
    value: (s) => (s.node && s.node.created > 0 ? [iso(s.node.created)] : null),
  },
  {
    name: D('supportedlock'),
    allprop: true,
    value: (s) =>
      s.node
        ? [x(D('lockentry'), {}, x(D('lockscope'), {}, x(D('exclusive'))), x(D('locktype'), {}, x(D('write'))))]
        : null,
  },
  { name: D('lockdiscovery'), allprop: true, value: (s) => (s.node ? s.locks.map(activeLock) : null) },
  {
    name: D('quota-used-bytes'),
    allprop: false,
    value: async (_s, ctx) => {
      const q = await ctx.quota()
      return q === null ? null : [String(q.used)]
    },
  },
  {
    name: D('quota-available-bytes'),
    allprop: false,
    value: async (_s, ctx) => {
      const q = await ctx.quota()
      return q?.available == null ? null : [String(q.available)]
    },
  },
  { name: D('current-user-privilege-set'), allprop: false, value: (s) => privilegeElements(s.privileges) },
  {
    name: D('sync-token'),
    allprop: false,
    value: (s) => (s.kind === 'collection' && s.node && !s.scratch ? [filesSyncToken(s.node.syncToken)] : null),
  },
  {
    name: D('supported-report-set'),
    allprop: false,
    value: (s) =>
      s.kind === 'collection' && s.node && !s.scratch
        ? [x(D('supported-report'), {}, x(D('report'), {}, x(D('sync-collection'))))]
        : null,
  },
  { name: D('iscollection'), allprop: false, value: (s) => [s.kind === 'collection' ? '1' : '0'] },
  {
    name: W('Win32CreationTime'),
    allprop: false,
    value: (s) => (s.node && s.node.created > 0 ? [httpDate(s.node.created)] : null),
  },
  { name: W('Win32LastModifiedTime'), allprop: false, value: (s) => (s.node ? [httpDate(s.node.modified)] : null) },
]

const BY_NAME = new Map(PROPERTIES.map((p) => [p.name, p]))

/**
 * The propstats of one resource: found properties as 200, named ones it lacks as 404 (`allprop` leaves them out), and
 * those a list-only user may not see as 403.
 */
export async function propstatsOf(s: PropSubject, ctx: PropContext, request: PropRequest): Promise<PropStat[]> {
  const shown = (p: FileProperty) => s.readable || LISTED.has(p.name)
  if (request.type === 'propname') return [{ status: 200, props: PROPERTIES.filter(shown).map((p) => x(p.name)) }]
  const wanted =
    request.type === 'prop'
      ? request.props
      : [
          ...PROPERTIES.filter((p) => p.allprop).map((p) => x(p.name)),
          ...request.include.filter((el) => !BY_NAME.get(el.name)?.allprop),
        ]
  const found: XmlElement[] = []
  const missing: XmlElement[] = []
  const forbidden: XmlElement[] = []
  for (const el of wanted) {
    const property = BY_NAME.get(el.name)
    if (property && !shown(property)) {
      if (request.type === 'prop' || !property.allprop) forbidden.push(x(el.name))
      continue
    }
    const value = property ? await property.value(s, ctx) : null
    if (value === null) missing.push(x(el.name))
    else found.push(x(el.name, {}, value))
  }
  return [
    { status: 200, props: found },
    {
      status: 404,
      props: request.type === 'prop' ? missing : missing.filter((m) => request.include.some((i) => i.name === m.name)),
    },
    { status: 403, props: forbidden },
  ]
}

const DAY_MS = 86_400_000
const WIN32_TIMES = new Set([W('Win32CreationTime'), W('Win32LastModifiedTime')])
const WIN32_IGNORED = new Set([W('Win32LastAccessTime'), W('Win32FileAttributes')])

/** True when every instruction sets one of the `Win32*` properties: those apply without a lock token. */
export const onlyWin32 = (changes: readonly (readonly [XmlElement, XmlElement | null])[]): boolean =>
  changes.length > 0 &&
  changes.every(([el, value]) => value !== null && (WIN32_TIMES.has(el.name) || WIN32_IGNORED.has(el.name)))

type Result = [XmlElement, number, XmlElement?]

/**
 * PROPPATCH (RFC 4918 §9.2), atomic: the `Win32*` times are stored, the other two Windows properties accepted and
 * dropped, every other live property is 403 `cannot-modify-protected-property`, any other `set` is 403 (no dead
 * properties) and a `remove` of one is 200. One failure turns every success into 424.
 */
export function planPropPatch(
  changes: readonly (readonly [XmlElement, XmlElement | null])[],
  now: number,
): { readonly times: Times; readonly results: Result[]; readonly ok: boolean } {
  const results: Result[] = []
  const times: { created?: number; modified?: number } = {}
  let failed = false
  for (const [el, value] of changes) {
    if (value !== null && WIN32_IGNORED.has(el.name)) results.push([el, 200])
    else if (value !== null && WIN32_TIMES.has(el.name)) {
      const ms = parseHttpDate(textOf(value))
      if (ms === null || ms > now + DAY_MS) {
        failed = true
        results.push([el, 403])
      } else {
        if (el.name === W('Win32CreationTime')) times.created = ms
        else times.modified = ms
        results.push([el, 200])
      }
    } else if (el.ns === 'DAV:' || el.ns === MS) {
      failed = true
      results.push([el, 403, x(D('cannot-modify-protected-property'))])
    } else if (value !== null) {
      failed = true
      results.push([el, 403])
    } else results.push([el, 200])
  }
  return {
    times,
    ok: !failed,
    results: failed ? results.map(([el, s, e]) => (s === 200 ? [el, 424] : [el, s, e])) : results,
  }
}
