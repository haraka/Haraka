import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { hasAnyRight, hasRights, publishDiagnostic } from 'haraka/core'
import { Lru } from 'haraka/core/lru'
import type { AccountId, Cancellable, Logger, PrincipalId, SessionId, TenantId } from 'haraka/core'
import {
  type CollectionKind,
  type CollectionPatch,
  type Etag,
  type CollectionSpec,
  GroupwareError,
  type GroupwareParser,
  icalendarCodec,
  type JCal,
  type ObjectFields,
  type ParsedCalendar,
  type ParsedObject,
  type RecurrenceExpander,
  type Precondition,
  type ScheduleTag,
  type StoredObject,
  UidConflictError,
  type VCardCodec,
} from '#groupware'
import {
  type Actor,
  type GroupwareView,
  PER_USER_COLLECTION_FIELDS,
  type PerUserEvent,
  type SharingPrincipal,
  type SharingService,
} from '#store'
import type { HttpClient } from 'haraka'
import { calendarQuery, freeBusyQuery } from './caldav.ts'
import { addressbookQuery } from './carddav.ts'
import { multiget } from './reports.ts'
import { myAddresses, type SchedulingAs, sendPlan } from './scheduling/implicit.ts'
import { outboxPost } from './scheduling/outbox.ts'
import {
  organizerOf,
  planChange,
  type SchedulingPlan,
  scheduleStatuses,
  withScheduleStatus,
} from './scheduling/itip.ts'
import { MAX_EVENT_ATTENDEES, newScheduleTag, type Scheduler } from './scheduling/scheduler.ts'
import { getCalendarObject } from './calendar-data.ts'
import { getAddressObject, isVCardType } from './vcard.ts'
import type { DavConfig } from './config.ts'
import {
  CAL,
  CARD,
  CS,
  D,
  DavError,
  errorResponse,
  fromGroupwareError,
  multistatus,
  type PropStat,
  parseDepth,
  parseEtagList,
  propstatResponse,
  quoteEtag,
  readBody,
  statusResponse,
  xmlResponse,
} from './http.ts'
import type { DavPrivilege } from './privileges.ts'
import { type DavPath, davHref, parseDavPath, parseSyncToken, SCHEDULE_OUTBOX, syncTokenUri } from './paths.ts'
import {
  fieldsFor,
  liveProperty,
  MAX_PROPERTY_BYTES,
  type PropRequest,
  propRequestIn,
  propRequestOf,
  propstats,
  SUPPORTED_REPORTS,
  storeDeadProperty,
} from './props.ts'
import {
  DIRECTORY_BOOK_TTL,
  type DirectoryBook,
  type DirectoryEntry,
  directoryBook,
  directoryOverlay,
} from './directory-book.ts'
import { expandProperty } from './expand.ts'
import {
  calendarserverPrincipalSearch,
  type PrincipalSearch,
  principalMatch,
  principalPropertySearch,
  principalSearchPropertySet,
} from './principal-search.ts'
import { MOUNT_PREFIX, mountsOf } from './mounts.ts'
import { notificationPath, notificationRequest } from './notifications.ts'
import { proxyGroups, setProxyMembers } from './proxy.ts'
import { inviteReply, shareResource } from './sharing.ts'
import { hasPerUserData, original, ownerPart, perUserOnly, perUserOverlay, perUserRow } from './per-user.ts'
import {
  type DavPrincipal,
  type DavRequest,
  type Mount,
  memberResource,
  needPrivileges,
  type Resource,
  requireParentPrivilege,
  requirePrivilege,
  resolve,
} from './resource.ts'
import { DAV_COMPLIANCE } from './service.ts'
import { child, elements, parseXml, textOf, XmlError, type XmlElement, x } from './xml.ts'

/** Who sent a request, or the 401/403/429/503 to answer. */
export type DavAuthenticator = (
  request: Request,
  client: HttpClient | undefined,
  signal: Cancellable,
) => Promise<
  { readonly ok: true; readonly principal: DavPrincipal } | { readonly ok: false; readonly response: Response }
>

export interface DavHandlerOptions {
  /**
   * Looked up per request: the store service may be listed after this one. Every account, the user's own included, is
   * opened through it (docs/reference/sharing.md).
   */
  readonly sharing: () => SharingService
  readonly authenticate: DavAuthenticator
  /** The current `dav.ini` (hot-reloaded). */
  readonly config: () => DavConfig
  readonly log: Logger
  /** Without one, PUT and COPY answer 501. */
  readonly parser?: GroupwareParser
  /** vCard 3.0 ⇄ 4.0 conversion and address-data property selection (RFC 6352 §10.4). */
  readonly vcard?: VCardCodec
  /**
   * The recurrence expander: with it, the parser's index holds every recurrence instance in the window and time ranges are
   * exact; without it a recurring object always matches a time range.
   */
  readonly expander?: RecurrenceExpander
  readonly now?: () => number
  /** Opened account views kept for reuse, per user and account. */
  readonly maxOpenAccounts?: number
  /** RFC 6638 implicit scheduling and the outbox; without it calendar writes schedule nothing. */
  readonly scheduler?: Scheduler
  /** The company directory address book: off when absent or `enabled` says so. */
  readonly directory?: {
    enabled(): boolean
    /** The principals of a tenant. */
    list(tenant: TenantId | null, signal: Cancellable): Promise<readonly DirectoryEntry[]>
  }
  /** Finds principals of a tenant by name or address (principal-property-search); without it nothing is found. */
  readonly principalSearch?: PrincipalSearch
  /** A directory principal by id: grantees in DAV:acl and DAV:invite. */
  readonly directoryPrincipal?: (id: PrincipalId, signal: Cancellable) => Promise<SharingPrincipal | null>
  /** Another account's principal (the directory's `principalByAccount`); without it other principals are 404. */
  readonly principalOf?: (account: AccountId, signal: Cancellable) => Promise<DavPrincipal | null>
}

export type DavHandler = (request: Request, signal: Cancellable, client?: HttpClient) => Promise<Response>

/** A sharing request's types: draft-pot's `application/davsharing+xml`, and plain XML (Apple's CS:share). */
const isXml = (request: Request) =>
  /^(application\/davsharing\+xml|application\/xml|text\/xml)?$/i.test(
    request.headers.get('content-type')?.split(';')[0]?.trim() ?? '',
  )

/** Request bodies other than PUT: PROPFIND, PROPPATCH, MKCOL and REPORT XML. */
export const MAX_XML_BODY = 4 * 1024 * 1024
const ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MKCALENDAR, COPY, MOVE, REPORT, POST'
const READ = '{DAV:}read' as const

/** The methods a resource of this kind accepts (RFC 9110 §10.2.1 Allow); OPTIONS answers before authentication. */
function allowFor(path: DavPath | null): string {
  switch (path?.type) {
    case 'object':
      return 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, COPY, MOVE, REPORT'
    case 'collection':
      return path.kind === 'calendar'
        ? 'OPTIONS, GET, HEAD, PROPFIND, PROPPATCH, DELETE, MKCOL, MKCALENDAR, REPORT, POST'
        : 'OPTIONS, GET, HEAD, PROPFIND, PROPPATCH, DELETE, MKCOL, REPORT'
    case undefined:
      return ALLOW
    default:
      return 'OPTIONS, PROPFIND, PROPPATCH, REPORT'
  }
}

/** The codec's framing of a VCALENDAR, cut off to stream one object's components inside the export's. */
const VCALENDAR_BEGIN = 'BEGIN:VCALENDAR\r\n'.length
const VCALENDAR_CLOSE = new TextEncoder().encode('END:VCALENDAR\r\n')
const VCALENDAR_END = VCALENDAR_CLOSE.byteLength

const stampOf = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')

const isObject = (r: Resource) => r.path.type === 'object'

/**
 * An existing resource, else 404. An object of a collection the user knows but may not read is a 403 first: whether
 * it exists is not the user's to know.
 */
function found(r: Resource): Resource {
  if (r.exists) return r
  if (isObject(r) && r.collection !== null) requirePrivilege(r, READ)
  throw new DavError(404)
}

/** If-Match against a sharee's derived ETag goes to the store as the stored one. */
function storePrecondition(p: Precondition, current: StoredObject | null): Precondition {
  return p.type === 'match' && current ? { type: 'match', etag: original(current).etag } : p
}

const collectionHref = (path: Extract<DavPath, { type: 'object' }>) =>
  davHref({ type: 'collection', kind: path.kind, account: path.account, name: path.collection })

/**
 * Who a calendar write schedules as: the user, for its own calendars and for events it organizes itself; the
 * owner otherwise, with the user as SENT-BY.
 */
async function schedulingAs(req: DavRequest, r: Resource, ical: JCal): Promise<SchedulingAs> {
  const self = { principal: req.principal, sentBy: null }
  if (r.rights === null) return self
  const organizer = organizerOf(ical)?.address
  if (organizer !== undefined && myAddresses(req.principal).includes(organizer)) return self
  const owner = (await req.store(r.account as AccountId)).owner
  return {
    principal: {
      id: owner.id,
      account: r.account as AccountId,
      name: owner.name,
      displayName: owner.displayName ?? owner.name,
      emails: owner.emails,
    },
    sentBy: req.principal,
  }
}

/**
 * A delegate's iTIP messages need the owner's calendar template (DESIGN §1): `iw` to invite and cancel as the
 * organizer, `1` to reply as an attendee; the refusal names the owner's outbox.
 */
async function mayScheduleAs(req: DavRequest, r: Resource, as: SchedulingAs, plan: SchedulingPlan): Promise<void> {
  if (as.sentBy === null || plan.messages.length === 0) return
  const template = await (await req.store(r.account as AccountId)).accountRights('calendar', req.signal)
  const [letters, privilege] =
    plan.role === 'organizer'
      ? (['iw', CALDAV_PRIVILEGE('schedule-send-invite')] as const)
      : (['1', CALDAV_PRIVILEGE('schedule-send-reply')] as const)
  if (!hasRights(template, letters))
    throw needPrivileges(
      davHref({ type: 'collection', kind: 'calendar', account: r.account as AccountId, name: SCHEDULE_OUTBOX }),
      privilege,
    )
}

const CALDAV_PRIVILEGE = (local: string) => `{urn:ietf:params:xml:ns:caldav}${local}` as DavPrivilege

const PER_USER_FIELDS = new Set<string>(PER_USER_COLLECTION_FIELDS)

/** A property change a sharee makes on its own copy: a dead property, or a live one patching per-user fields only. */
function perUser(el: XmlElement, value: XmlElement | null, r: Resource): boolean {
  const live = liveProperty(el.name)
  return live?.patch === undefined || Object.keys(live.patch(value, r)).every((k) => PER_USER_FIELDS.has(k))
}

/** A view's refusal of a known resource as RFC 3744 §7.1.1 need-privileges. */
const denied =
  (href: string, privilege: DavPrivilege) =>
  (err: unknown): never => {
    if (err instanceof GroupwareError && err.code === 'GW_NO_PERMISSION') throw needPrivileges(href, privilege)
    throw err
  }

/**
 * What PROPFIND Depth 1 tells of a member the user may list but not read (`l` without `r`): what it is and what the
 * user may do there, as JMAP Calendar/get does; every other property is 403.
 */
const LISTED = new Set([
  D('resourcetype'),
  D('displayname'),
  D('current-user-privilege-set'),
  D('owner'),
  '{http://apple.com/ns/ical/}calendar-color',
])

async function listed(m: Resource, req: DavRequest, pr: PropRequest): Promise<PropStat[]> {
  if (pr.type === 'propname') return propstats(m, req, pr)
  const asked = pr.type === 'prop' ? pr.props : [...LISTED].map((name) => x(name))
  const shown = asked.filter((p) => LISTED.has(p.name))
  const refused = asked.filter((p) => !LISTED.has(p.name)).map((p) => x(p.name))
  const out = await propstats(m, req, { type: 'prop', props: shown })
  return refused.length ? [...out, { status: 403, props: refused }] : out
}
const isStoredCollection = (r: Resource) => r.path.type === 'collection' && r.collection !== null

async function xmlBody(req: DavRequest): Promise<XmlElement | null> {
  const bytes = await readBody(req.request, MAX_XML_BODY)
  if (bytes.byteLength === 0) return null
  try {
    return parseXml(bytes)
  } catch (err) {
    if (err instanceof XmlError || err instanceof TypeError) throw new DavError(400)
    throw err
  }
}

/** PROPFIND body (RFC 4918 §14.20); none is DAV:allprop. */
function propfindRequest(body: XmlElement | null): PropRequest {
  if (body === null) return { type: 'allprop', include: [] }
  if (body.name !== D('propfind')) throw new DavError(400)
  const request = propRequestIn(body)
  if (request === null) throw new DavError(400)
  return request
}

/**
 * If-Match / If-None-Match (RFC 9110 §13.1) against the current object, as the store's `Precondition`. Lists and weak
 * tags are decided here; `*` and one strong tag go to the store, which checks them in the write's commit.
 */
function preconditionOf(request: Request, current: StoredObject | null): Precondition {
  const ifMatch = parseEtagList(request.headers.get('if-match'))
  const ifNoneMatch = parseEtagList(request.headers.get('if-none-match'))
  if (ifNoneMatch !== null && ifNoneMatch !== '*' && current && ifNoneMatch.includes(current.etag))
    throw new DavError(412)
  if (ifNoneMatch === '*') return { type: 'absent' }
  if (ifMatch === '*') return { type: 'exists' }
  if (ifMatch !== null) {
    if (current === null || !ifMatch.includes(current.etag)) throw new DavError(412)
    return { type: 'match', etag: current.etag }
  }
  return { type: 'none' }
}

/** RFC 4918 §10.6 Overwrite. */
function overwriteOf(request: Request): boolean {
  const v = request.headers.get('overwrite')?.trim().toUpperCase() ?? 'T'
  if (v !== 'T' && v !== 'F') throw new DavError(400)
  return v === 'T'
}

/** Groups `[element, status, error?]` results into propstats. */
function grouped(results: readonly (readonly [XmlElement, number, XmlElement?])[]): PropStat[] {
  const out: (PropStat & { props: XmlElement[] })[] = []
  for (const [el, status, error] of results) {
    let g = out.find((p) => p.status === status && p.error?.name === error?.name)
    if (!g) {
      g = { status, props: [], ...(error && { error }) }
      out.push(g)
    }
    g.props.push(x(el.name))
  }
  return out
}

const PROTECTED = () => x(D('cannot-modify-protected-property'))

/** A COPY or MOVE result: 201 names the new resource (RFC 9110 §15.3.2), 204 replaced one. */
const copied = (result: { created: boolean; etag: Etag }, target: URL): Response =>
  new Response(null, {
    status: result.created ? 201 : 204,
    headers: { etag: quoteEtag(result.etag), ...(result.created && { location: target.href }) },
  })

/**
 * RFC 4791 §5.3.2.1 / RFC 6352 §6.3.2.1 no-uid-conflict: a PUT, COPY or MOVE may not replace a resource with one of
 * another UID.
 */
function keepUid(existing: StoredObject | null, uid: string, href: string, ns: (local: string) => string): void {
  if (existing === null || (existing.parsed as ParsedObject).index.uid === uid) return
  throw new DavError(403, x(ns('no-uid-conflict'), {}, x(D('href'), {}, href)))
}

/** Sets/removes from a DAV:propertyupdate or DAV:mkcol body, in document order. */
function instructions(body: XmlElement): [XmlElement, XmlElement | null][] {
  const out: [XmlElement, XmlElement | null][] = []
  for (const op of elements(body)) {
    const prop = child(op, D('prop'))
    if (op.name === D('set') && prop) for (const p of elements(prop)) out.push([p, p])
    else if (op.name === D('remove') && prop) for (const p of elements(prop)) out.push([p, null])
    else throw new DavError(400)
  }
  return out
}

/**
 * The property changes a PROPPATCH or extended MKCOL asks for, as one collection patch, or the per-property failures:
 * protected live properties fail with 403 and the rest with 424 (RFC 4918 §9.2, RFC 5689 §3).
 */
function collectionChanges(
  r: Resource,
  changes: readonly [XmlElement, XmlElement | null][],
  creating: boolean,
  resourcetype?: (value: XmlElement) => boolean,
): { ok: true; patch: CollectionPatch } | { ok: false; results: [XmlElement, number, XmlElement?][] } {
  const results: [XmlElement, number, XmlElement?][] = []
  let patch: CollectionPatch = {}
  const dead: Record<string, string | null> = {}
  let failed = false
  for (const [el, value] of changes) {
    if (el.name === D('resourcetype') && resourcetype && value) {
      const ok = resourcetype(value)
      failed ||= !ok
      results.push(ok ? [el, 200] : [el, 403, x(D('valid-resourcetype'))])
      continue
    }
    const live = liveProperty(el.name)
    // dead properties are the store's to limit (GW_LIMIT); live values have no limit there
    if (live !== undefined && value !== null && Buffer.byteLength(storeDeadProperty(value)) > MAX_PROPERTY_BYTES) {
      failed = true
      results.push([el, 507])
      continue
    }
    if (live === undefined) {
      dead[el.name] = value === null ? null : storeDeadProperty(value)
      results.push([el, 200])
    } else if (live.patch && live.applies(r) && (creating || !live.createOnly)) {
      try {
        patch = { ...patch, ...live.patch(value, r) }
        results.push([el, 200])
      } catch (err) {
        if (!(err instanceof DavError)) throw err
        failed = true
        results.push([el, err.status, ...(err.condition ? [err.condition] : [])] as [XmlElement, number, XmlElement?])
      }
    } else {
      failed = true
      results.push([el, 403, PROTECTED()])
    }
  }
  if (failed) return { ok: false, results: results.map(([el, s, e]) => (s === 200 ? [el, 424] : [el, s, e])) }
  return { ok: true, patch: Object.keys(dead).length ? { ...patch, deadProperties: dead } : patch }
}

export function createDavHandler(opts: DavHandlerOptions): DavHandler {
  const now = opts.now ?? Date.now
  const maxOpen = opts.maxOpenAccounts ?? 1000
  // a view pushed out is closed: it keeps its account's store open
  const open = new Lru<string, Promise<GroupwareView>>(maxOpen, (view) =>
    view.then((v) => v.close()).catch(() => undefined),
  )
  const search: PrincipalSearch = opts.principalSearch ?? (async () => [])

  /** The user's view of an account, kept for reuse: a view checks the user's rights on every call. */
  function viewOf(principal: PrincipalId, actor: () => Promise<Actor>, account: AccountId, signal: Cancellable) {
    const key = `${principal}\n${account}`
    const held = open.get(key)
    if (held) return held
    const s = actor().then(async (a) =>
      perUserOverlay(await opts.sharing().openGroupware(a, account, signal), opts.parser),
    )
    s.catch(() => open.delete(key))
    open.set(key, s)
    return s
  }

  /** One entry per tenant: the directory's tenants bound it. */
  const books = new Map<TenantId | null, { readonly at: number; readonly book: Promise<DirectoryBook> }>()

  /** A tenant's directory book, reused for DIRECTORY_BOOK_TTL; a failed listing is not kept. */
  function bookOf(list: () => Promise<readonly DirectoryEntry[]>, tenant: TenantId | null): Promise<DirectoryBook> {
    const hit = books.get(tenant)
    if (hit && now() - hit.at < DIRECTORY_BOOK_TTL) return hit.book
    const book = list().then((entries) => directoryBook(entries, opts.parser))
    book.catch(() => books.delete(tenant))
    books.set(tenant, { at: now(), book })
    return book
  }

  const methods: Readonly<Record<string, (req: DavRequest, path: DavPath) => Promise<Response>>> = {
    PROPFIND: propfind,
    PROPPATCH: proppatch,
    MKCOL: (req, path) => createCollection(req, path, false),
    MKCALENDAR: (req, path) => createCollection(req, path, true),
    GET: (req, path) => get(req, path, false),
    HEAD: (req, path) => get(req, path, true),
    PUT: put,
    DELETE: remove,
    COPY: (req, path) => copyOrMove(req, path, false),
    MOVE: (req, path) => copyOrMove(req, path, true),
    REPORT: report,
    POST: async (req, path) =>
      // a collection's POST is a sharing request; the outbox's a free-busy request (RFC 6638 §5)
      path.type === 'collection' && !(path.kind === 'calendar' && path.name === SCHEDULE_OUTBOX) && isXml(req.request)
        ? shareResource(req, path, await readBody(req.request, MAX_XML_BODY))
        : path.type === 'home' && path.account === req.principal.account && isXml(req.request)
          ? inviteReply(req, await readBody(req.request, MAX_XML_BODY))
          : outboxPost(req, path, req.signal),
  }

  async function handle(request: Request, signal: Cancellable, client?: HttpClient): Promise<Response> {
    if (request.method === 'OPTIONS')
      return new Response(null, {
        status: 200,
        headers: {
          dav: DAV_COMPLIANCE,
          allow: allowFor(parseDavPath(new URL(request.url).pathname)),
          'content-length': '0',
        },
      })
    const auth = await opts.authenticate(request, client, signal)
    if (!auth.ok) return auth.response
    const { principal } = auth
    const session = `dav-${randomBytes(6).toString('hex')}` as SessionId
    const log = opts.log.child({ conn_id: session, origin: 'dav', account: principal.account })
    const started = performance.now()
    // an authenticated request is one DAV session for metrics (sessions_total, session_duration_seconds)
    publishDiagnostic('haraka:session:start', { session, protocol: 'dav' })
    const url = new URL(request.url)
    const path = parseDavPath(url.pathname)
    let acting: Promise<Actor> | undefined
    let own: Promise<GroupwareView> | undefined
    const actor = () => (acting ??= opts.sharing().actor(principal.id, signal))
    const mounts: Partial<Record<CollectionKind, Promise<readonly Mount[]>>> = {}
    const req: DavRequest = {
      request,
      url,
      principal,
      config: opts.config(),
      log,
      signal,
      origin: {
        via:
          path?.type === 'home' || path?.type === 'collection' || path?.type === 'object'
            ? path.kind === 'calendar'
              ? 'caldav'
              : 'carddav'
            : 'carddav',
        session,
        principal: principal.id,
      },
      now: now(),
      parser: opts.parser,
      vcard: opts.vcard,
      expander: opts.expander,
      scheduler: opts.scheduler,
      store: (account) => {
        if (account !== principal.account || !opts.directory?.enabled())
          return viewOf(principal.id, actor, account, signal)
        const directory = opts.directory
        own ??= viewOf(principal.id, actor, account, signal).then((v) =>
          directoryOverlay(v, async () => {
            const { tenant } = await actor()
            return bookOf(() => directory.list(tenant, signal), tenant)
          }),
        )
        return own
      },
      principalOf: async (account) => {
        const found = (await opts.principalOf?.(account, signal)) ?? null
        if (found === null) return null
        return (found.tenant ?? null) === (await actor()).tenant ? found : null
      },
      mounts: (kind) => (mounts[kind] ??= mountsOf(req, opts.sharing(), actor, kind)),
      actor,
      // looked up on use: a missing store service is the request's 500, not a throw out of the handler
      get sharing() {
        return opts.sharing()
      },
      directoryPrincipal: async (id) => (await opts.directoryPrincipal?.(id, signal)) ?? null,
    }
    let response: Response
    try {
      const method = methods[request.method]
      // a collection nested in a collection names no resource of the layout: RFC 4791 §5.3.1.2's location precondition
      if (path === null)
        throw request.method === 'MKCALENDAR'
          ? new DavError(403, CAL('calendar-collection-location-ok'))
          : new DavError(request.method === 'MKCOL' ? 403 : 404)
      if (method === undefined) throw new DavError(405, null, { allow: ALLOW })
      const notice = notificationPath(req, path)
      response = notice
        ? await notificationRequest(
            req,
            path as Extract<DavPath, { type: 'collection' | 'object' }>,
            notice.name,
            request.method === 'PROPFIND' || request.method === 'REPORT' ? await xmlBody(req) : null,
          )
        : await method(req, path)
    } catch (err) {
      response = await failure(req, path, err)
    }
    const durationMs = performance.now() - started
    log.protocol(`${request.method} ${url.pathname} ${response.status} ${Math.round(durationMs)}ms`)
    publishDiagnostic('haraka:command', {
      protocol: 'dav',
      command: request.method,
      status: String(response.status),
      durationMs,
      session,
      txn: null,
    })
    publishDiagnostic('haraka:session:end', { session, protocol: 'dav', durationMs })
    return response
  }

  async function failure(req: DavRequest, path: DavPath | null, err: unknown): Promise<Response> {
    if (err instanceof DavError) return errorResponse(err)
    if (err instanceof GroupwareError) {
      const kind = path !== null && 'kind' in path ? path.kind : 'addressbook'
      let conflict: string | null = null
      if (err instanceof UidConflictError) {
        // the conflict is in the account written to; through a mount the user's own view cannot name it
        const account = path !== null && 'account' in path ? path.account : req.principal.account
        const store = await req.store(account).catch(() => null)
        const c = await store?.collection(err.existing.collection, req.signal).catch(() => null)
        if (c)
          conflict = davHref({
            type: 'object',
            kind: c.kind,
            account,
            collection: c.name,
            name: err.existing.name,
          })
      }
      const e = fromGroupwareError(err, kind, conflict)
      if (e.status >= 500) req.log.error(`${req.request.method} ${req.url.pathname}: ${err.message}`, err)
      return errorResponse(e)
    }
    if (req.signal?.aborted) {
      req.log.debug(`${req.request.method} ${req.url.pathname} aborted`)
      return new Response(null, { status: 499 })
    }
    req.log.error(`${req.request.method} ${req.url.pathname} failed`, err as Error)
    return new Response(null, { status: 500 })
  }

  /** The members of a collection-like resource, for PROPFIND Depth 1. */
  async function* members(req: DavRequest, r: Resource, fields: ObjectFields): AsyncIterable<Resource> {
    const p = r.path
    if (p.type === 'root') yield await resolve(req, { type: 'principals' })
    else if (p.type === 'principals') yield await resolve(req, { type: 'principal', account: req.principal.account })
    else if (p.type === 'principal')
      for (const access of ['read', 'write'] as const)
        yield await resolve(req, { type: 'proxy', account: p.account, access })
    else if (p.type === 'home') {
      const store = await req.store(p.account)
      for (const c of await store.collections(p.kind, req.signal))
        yield memberResource(r, { type: 'collection', kind: p.kind, account: p.account, name: c.name }, c)
      if (r.rights === null)
        for (const m of await req.mounts(p.kind))
          yield await resolve(req, { type: 'collection', kind: p.kind, account: p.account, name: m.name }, fields)
      if (p.kind === 'calendar' && (r.rights === null || hasAnyRight(r.rights, 'riw1')))
        yield memberResource(r, { type: 'collection', kind: p.kind, account: p.account, name: SCHEDULE_OUTBOX }, null)
    } else if (p.type === 'collection' && r.collection) {
      const store = await req.store(r.account as AccountId)
      for await (const page of store.get(r.collection.id, null, fields, req.signal))
        for (const o of page)
          yield memberResource(
            r,
            { type: 'object', kind: p.kind, account: p.account, collection: p.name, name: o.name },
            r.collection,
            o,
          )
    }
  }

  async function propfind(req: DavRequest, path: DavPath): Promise<Response> {
    const depth = parseDepth(req.request.headers.get('depth'))
    // RFC 4918 §9.1: no Depth means infinity, which this server refuses
    if (depth === null || depth === 'infinity') throw new DavError(403, D('propfind-finite-depth'))
    const pr = propfindRequest(await xmlBody(req))
    const fields = fieldsFor(pr)
    const r = found(await resolve(req, path, fields))
    requirePrivilege(r, READ)
    const responses = [propstatResponse(r.href, await propstats(r, req, pr))]
    if (depth === '1') {
      let count = 0
      for await (const m of members(req, r, fields)) {
        // RFC 4918 §9.1 allows a partial listing; past the limit it says so as REPORTs do (RFC 6578 §3.6)
        if (count++ === req.config.limits.max_results) {
          responses.push(statusResponse(r.href, 507, x(D('number-of-matches-within-limits'))))
          break
        }
        responses.push(
          propstatResponse(m.href, m.privileges.has(READ) ? await propstats(m, req, pr) : await listed(m, req, pr)),
        )
      }
    }
    return multistatus(responses)
  }

  async function proppatch(req: DavRequest, path: DavPath): Promise<Response> {
    const body = await xmlBody(req)
    if (body?.name !== D('propertyupdate')) throw new DavError(400)
    const changes = instructions(body)
    const r = found(await resolve(req, path))
    requirePrivilege(r, '{DAV:}write-properties')
    if (r.type === 'calendar-proxy') return proxyPatch(req, r, changes)
    // dead properties live on collections only; homes and principals have no writable properties
    if (!isStoredCollection(r))
      return multistatus([propstatResponse(r.href, grouped(changes.map(([el]) => [el, 403] as const)))])
    const result = collectionChanges(r, changes, false)
    if (!result.ok) return multistatus([propstatResponse(r.href, grouped(result.results))])
    const store = await req.store(r.account as AccountId)
    // a sharee's own copy takes the per-user properties, dead ones included; the others need `x` (DESIGN §1), which the
    // view checks. PROPPATCH is atomic (RFC 4918 §9.2): the refused properties are 403, the rest 424.
    const refused = await store
      .updateCollection((r.collection as NonNullable<Resource['collection']>).id, result.patch, req.origin, req.signal)
      .then(
        () => null,
        (err: unknown) => {
          if (err instanceof GroupwareError && (err.code === 'GW_NO_PERMISSION' || err.code === 'GW_LIMIT'))
            return err.code
          throw err
        },
      )
    if (refused === null)
      return multistatus([propstatResponse(r.href, grouped(changes.map(([el]) => [el, 200] as const)))])
    // RFC 4918 §9.2.1: no room to record the dead properties set is 507 for them
    if (refused === 'GW_LIMIT')
      return multistatus([
        propstatResponse(
          r.href,
          grouped(
            changes.map(
              ([el, value]) => [el, value !== null && liveProperty(el.name) === undefined ? 507 : 424] as const,
            ),
          ),
        ),
      ])
    const need = needPrivileges(r.href, '{DAV:}write-properties').condition as XmlElement
    return multistatus([
      propstatResponse(
        r.href,
        grouped(
          changes.map(([el, value]): [XmlElement, number, XmlElement?] =>
            perUser(el, value, r) ? [el, 424] : [el, 403, need],
          ),
        ),
      ),
    ])
  }

  /** The owner sets a proxy group's members; nothing else of it is writable. */
  async function proxyPatch(
    req: DavRequest,
    r: Resource,
    changes: readonly [XmlElement, XmlElement | null][],
  ): Promise<Response> {
    const members = changes.filter(([el, value]) => el.name === D('group-member-set') && value !== null)
    if (members.length !== changes.length)
      return multistatus([
        propstatResponse(
          r.href,
          grouped(changes.map(([el, value]) => (members.some(([m]) => m === el) && value ? [el, 424] : [el, 403]))),
        ),
      ])
    // RFC 4918 §9.2: an unknown or unshareable member fails the property (403), not the request
    for (const [, value] of members)
      if (!(await setProxyMembers(r, req, value as XmlElement)))
        return multistatus([propstatResponse(r.href, grouped(changes.map(([el]) => [el, 403] as const)))])
    return multistatus([propstatResponse(r.href, grouped(changes.map(([el]) => [el, 200] as const)))])
  }

  /**
   * MKCOL (RFC 4918 §9.3, extended by RFC 5689) and MKCALENDAR (RFC 4791 §5.3.1): a collection in a home, with the
   * properties the body sets; a failed property fails the whole request with a per-property response.
   */
  async function createCollection(req: DavRequest, path: DavPath, calendar: boolean): Promise<Response> {
    const r = await resolve(req, path)
    if (r.exists)
      throw calendar ? new DavError(403, D('resource-must-be-null')) : new DavError(405, null, { allow: ALLOW })
    // only collections in a home: no collections inside collections
    if (path.type !== 'collection') throw new DavError(path.type === 'object' && r.collection === null ? 409 : 403)
    if (calendar && path.kind !== 'calendar') throw new DavError(403, CAL('calendar-collection-location-ok'))
    if (path.name.startsWith(MOUNT_PREFIX))
      throw new DavError(403, calendar ? CAL('calendar-collection-location-ok') : null)
    requireParentPrivilege(r, '{DAV:}bind')
    const body = await xmlBody(req).catch((err: unknown) => {
      throw err instanceof DavError && err.status === 400 ? new DavError(415) : err
    })
    let spec: CollectionSpec = { kind: path.kind, name: path.name }
    if (body !== null) {
      // RFC 5689 §3.1, RFC 4791 §9.3: anything else is an entity this server does not understand
      if (body.name !== (calendar ? CAL('mkcalendar') : D('mkcol'))) throw new DavError(415)
      const marker = path.kind === 'addressbook' ? CARD('addressbook') : CAL('calendar')
      const result = collectionChanges(r, instructions(body), true, (value) => {
        const types = elements(value).map((e) => e.name)
        return types.includes(D('collection')) && types.includes(marker) && types.length === 2
      })
      if (!result.ok) {
        const response = propstatResponse(r.href, grouped(result.results))
        // RFC 4791 §5.3.1 answers a failed MKCALENDAR with a multistatus; RFC 5689 §3.3 a failed MKCOL with mkcol-response
        if (calendar) return multistatus([response])
        return xmlResponse(
          403,
          x(
            D('mkcol-response'),
            {},
            response.children.filter((c) => typeof c !== 'string' && c.name === D('propstat')),
          ),
        )
      }
      spec = {
        ...spec,
        ...(result.patch as Omit<CollectionPatch, 'role' | 'deadProperties'>),
        ...(result.patch.deadProperties && {
          deadProperties: Object.fromEntries(
            Object.entries(result.patch.deadProperties).filter((e): e is [string, string] => e[1] !== null),
          ),
        }),
      }
    }
    const store = await req.store(path.account)
    await store
      .createCollection(spec, req.origin, req.signal)
      .catch(denied(davHref({ type: 'home', kind: path.kind, account: path.account }), '{DAV:}bind'))
    return new Response(null, { status: 201, headers: { 'cache-control': 'no-cache' } })
  }

  async function get(req: DavRequest, path: DavPath, head: boolean): Promise<Response> {
    // a calendar's jCal and CalDAV-Timezones answers are built from the parsed object
    const r = found(await resolve(req, path, { data: true, parsed: path.type === 'object' }))
    if (isStoredCollection(r)) return exportCollection(req, r, head)
    if (!isObject(r)) throw new DavError(405, null, { allow: 'OPTIONS, PROPFIND, PROPPATCH, REPORT' })
    requirePrivilege(r, READ)
    const o = r.object as StoredObject
    const etag = quoteEtag(o.etag)
    const ifMatch = parseEtagList(req.request.headers.get('if-match'))
    if (ifMatch !== null && ifMatch !== '*' && !ifMatch.includes(o.etag)) throw new DavError(412)
    const ifNoneMatch = parseEtagList(req.request.headers.get('if-none-match'))
    if (ifNoneMatch === '*' || ifNoneMatch?.includes(o.etag))
      return new Response(null, { status: 304, headers: { etag } })
    const { body, contentType } = r.kind === 'addressbook' ? getAddressObject(req, o) : getCalendarObject(req, o)
    const headers: Record<string, string> = {
      'content-type': contentType,
      etag,
      'content-length': String(body.byteLength),
    }
    if (o.scheduleTag !== null) headers['schedule-tag'] = `"${o.scheduleTag}"`
    return new Response(head ? null : (body as Uint8Array<ArrayBuffer>), { status: 200, headers })
  }

  /**
   * GET on a calendar or address book: every object in one iCalendar stream (VTIMEZONEs once per TZID, before the
   * first object naming them) or one vCard stream, for export and calendar subscription. Streamed page by page: a
   * collection may hold `max_objects_per_collection` objects.
   */
  async function exportCollection(req: DavRequest, r: Resource, head: boolean): Promise<Response> {
    requirePrivilege(r, READ)
    const collection = r.collection as NonNullable<Resource['collection']>
    const store = await req.store(r.account as AccountId)
    const headers = {
      'content-type': collection.kind === 'addressbook' ? 'text/vcard; charset=utf-8' : 'text/calendar; charset=utf-8',
    }
    if (head) return new Response(null, { status: 200, headers })
    const body = Readable.toWeb(Readable.from(exported(store, collection, req.signal))) as ReadableStream<Uint8Array>
    return new Response(body, { status: 200, headers })
  }

  async function* exported(
    store: GroupwareView,
    collection: NonNullable<Resource['collection']>,
    signal: Cancellable,
  ): AsyncGenerator<Uint8Array> {
    const calendar = collection.kind === 'calendar'
    if (calendar) {
      const head = icalendarCodec.serialize([
        'vcalendar',
        [
          ['version', {}, 'text', '2.0'],
          ['prodid', {}, 'text', '-//Haraka//DAV//EN'],
          ['x-wr-calname', {}, 'unknown', collection.displayName],
        ],
        [],
      ])
      yield head.subarray(0, head.byteLength - VCALENDAR_END)
    }
    const zones = new Set<string>()
    for await (const page of store.get(collection.id, null, { data: true, parsed: true }, signal))
      for (const o of page) {
        const parsed = o.parsed as ParsedObject
        if (parsed.kind === 'addressbook') {
          yield o.data as Uint8Array
          continue
        }
        const comps = parsed.ical[2].filter((c) => {
          if (c[0] !== 'vtimezone') return true
          const tzid = String(c[1].find((p) => p[0] === 'tzid')?.[3])
          if (zones.has(tzid)) return false
          zones.add(tzid)
          return true
        })
        const body = icalendarCodec.serialize(['vcalendar', [], comps])
        yield body.subarray(VCALENDAR_BEGIN, body.byteLength - VCALENDAR_END)
      }
    if (calendar) yield VCALENDAR_CLOSE
  }

  async function put(req: DavRequest, path: DavPath): Promise<Response> {
    if (path.type !== 'object') throw new DavError(405, null, { allow: ALLOW })
    const r = await resolve(req, path, { parsed: true })
    if (r.collection === null)
      throw new DavError(path.collection === SCHEDULE_OUTBOX && path.kind === 'calendar' ? 403 : 409)
    // a sharee's write may hold on rights finer than DAV privileges (`2` organizer, `1` RSVP, `s` per-user): the view decides
    if (r.rights === null) {
      if (r.exists) requirePrivilege(r, '{DAV:}write-content')
      else requireParentPrivilege(r, '{DAV:}bind')
    }
    const precondition = storePrecondition(preconditionOf(req.request, r.object), r.object)
    if (!req.parser) throw new DavError(501)
    const k = path.kind === 'addressbook' ? CARD : CAL
    const type = req.request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type !== undefined && (path.kind === 'addressbook' ? !isVCardType(type) : type !== 'text/calendar'))
      throw new DavError(403, path.kind === 'addressbook' ? k('supported-address-data') : k('supported-calendar-data'))
    let bytes = await readBody(
      req.request,
      req.config.limits.max_resource_size,
      () => new DavError(403, k('max-resource-size')),
    )
    const window = { start: req.now - req.config.index.past, end: req.now + req.config.index.future }
    let parsed =
      path.kind === 'addressbook'
        ? req.parser.parseObject('addressbook', bytes, path.name, { window })
        : req.parser.parseObject('calendar', bytes, path.name, { window })
    keepUid(r.object, parsed.index.uid, r.href, k)
    const ifScheduleTag = req.request.headers.get('if-schedule-tag-match')?.trim().replace(/^"|"$/g, '')
    const store = await req.store(r.account as AccountId)
    const contentType = path.kind === 'addressbook' ? 'text/vcard; charset=utf-8' : 'text/calendar; charset=utf-8'
    const was = r.object && original(r.object)
    const before = (was?.parsed as ParsedCalendar | undefined)?.ical ?? null
    // a sharee's alarms and TRANSP are its own; a change of nothing else is its per-user row alone
    let mine: PerUserEvent | null = null
    if (r.rights !== null && parsed.kind === 'calendar') {
      mine = perUserRow(before, parsed.ical)
      if (was && before && perUserOnly(before, parsed.ical)) {
        await store.setPerUser(was.id, mine, req.origin, req.signal).catch(denied(r.href, '{DAV:}write-content'))
        return new Response(null, { status: 204 })
      }
      bytes = icalendarCodec.serialize(ownerPart(before, parsed.ical))
      parsed = req.parser.parseObject('calendar', bytes, path.name, { window })
    }
    // RFC 6638 §3.2: implicit scheduling for calendar objects outside the scheduling inbox
    const as =
      req.scheduler && parsed.kind === 'calendar' && r.collection.role !== 'inbox'
        ? await schedulingAs(req, r, parsed.ical)
        : null
    const plan =
      as && parsed.kind === 'calendar'
        ? planChange(before, parsed.ical, myAddresses(as.principal), stampOf(req.now))
        : null
    if (as && plan) await mayScheduleAs(req, r, as, plan)
    // an event stored before the limit may still change, but not grow
    if (plan?.invitees && plan.invitees.after > MAX_EVENT_ATTENDEES && plan.invitees.after > plan.invitees.before)
      throw new DavError(403, CAL('max-attendees-per-instance'))
    let result = await store
      .put(
        r.collection.id,
        path.name,
        bytes,
        parsed,
        {
          precondition,
          contentType,
          origin: req.origin,
          ...(ifScheduleTag ? { ifScheduleTagMatch: ifScheduleTag as ScheduleTag } : {}),
          // RFC 6638 §3.2.10: the organizer's changes move the Schedule-Tag; an attendee's own changes keep it
          ...(plan?.role === 'organizer' && r.object && { scheduleTag: newScheduleTag() }),
        },
        req.signal,
      )
      .catch(denied(r.exists ? r.href : collectionHref(path), r.exists ? '{DAV:}write-content' : '{DAV:}bind'))
    const created = result.created
    // the sharee's own alarms and TRANSP; without `s` it keeps none (the presets tie `s` to every write right)
    if (mine && hasPerUserData(mine))
      await store.setPerUser(result.id, mine, req.origin, req.signal).catch((err: unknown) => {
        if (!(err instanceof GroupwareError && err.code === 'GW_NO_PERMISSION')) throw err
      })
    let modified = mine !== null
    if (as && plan?.role && parsed.kind === 'calendar' && req.scheduler) {
      const statuses = await sendPlan(
        plan,
        {
          scheduler: req.scheduler,
          parser: req.parser,
          principal: as.principal,
          sentBy: as.sentBy,
          origin: req.origin,
          window,
          signal: req.signal,
        },
        parsed.ical,
      )
      // RFC 6638 §7.3: the organizer's copy records each attendee's SCHEDULE-STATUS: the server's own, kept from the
      // stored copy for attendees not told now, since a CANCEL goes only where an invitation went
      const organizer = plan.role === 'organizer'
      const status = organizer
        ? new Map([...(before ? scheduleStatuses(before) : []), ...statuses])
        : new Map<string, string>()
      const next = withScheduleStatus(parsed.ical, status, organizer)
      if (!isDeepStrictEqual(next, parsed.ical)) {
        const stored = icalendarCodec.serialize(next)
        result = await store.put(
          r.collection.id,
          path.name,
          stored,
          req.parser.parseObject('calendar', stored, path.name, { window }),
          {
            precondition: { type: 'match', etag: result.etag },
            contentType,
            origin: req.origin,
            scheduleTag: result.scheduleTag,
          },
          req.signal,
        )
        modified = true
      }
    }
    // stored as sent, the ETag may be returned (RFC 4791 §5.3.4, RFC 6352 §6.3.2.3); after scheduling changed it, or
    // for a sharee whose copy differs from what it sent, not
    const headers: Record<string, string> = modified ? {} : { etag: quoteEtag(result.etag) }
    if (result.scheduleTag !== null) headers['schedule-tag'] = `"${result.scheduleTag}"`
    return new Response(null, { status: created ? 201 : 204, headers })
  }

  async function remove(req: DavRequest, path: DavPath): Promise<Response> {
    const r = await resolve(req, path, { parsed: path.type === 'object' && path.kind === 'calendar' })
    if (path.type === 'object') {
      if (r.collection === null) throw new DavError(404)
      requireParentPrivilege(r, '{DAV:}unbind')
      found(r)
      const precondition = storePrecondition(preconditionOf(req.request, r.object), r.object)
      const store = await req.store(r.account as AccountId)
      const collection = r.collection
      // RFC 6638 §3.2.1.2 / §3.2.2.3: the organizer cancels, an attendee declines
      const before = (original(r.object as StoredObject).parsed as ParsedCalendar | undefined)?.ical
      const scheduling = req.scheduler && req.parser && before && collection.role !== 'inbox'
      const as = scheduling && before ? await schedulingAs(req, r, before) : null
      const plan = as && before ? planChange(before, null, myAddresses(as.principal), stampOf(req.now)) : null
      if (as && plan) await mayScheduleAs(req, r, as, plan)
      await store
        .delete(collection.id, path.name, precondition, req.origin, req.signal)
        .catch(denied(collectionHref(path), '{DAV:}unbind'))
      if (as && plan && req.scheduler && req.parser) {
        const window = { start: req.now - req.config.index.past, end: req.now + req.config.index.future }
        await sendPlan(
          plan,
          {
            scheduler: req.scheduler,
            parser: req.parser,
            principal: as.principal,
            sentBy: as.sentBy,
            origin: req.origin,
            window,
            signal: req.signal,
          },
          before as JCal,
        )
      }
      return new Response(null, { status: 204 })
    }
    found(r)
    if (!isStoredCollection(r)) throw new DavError(403)
    requireParentPrivilege(r, '{DAV:}unbind')
    // collections carry no entity tag, so If-Match can never match
    if (req.request.headers.has('if-match')) throw new DavError(412)
    const store = await req.store(r.account as AccountId)
    const id = (r.collection as NonNullable<Resource['collection']>).id
    // draft-pot-webdav-resource-sharing §4.7.4: deleting a mount unsubscribes; the owner's collection stays
    if (r.mount) await store.updateCollection(id, { isSubscribed: false }, req.origin, req.signal)
    else
      await store
        .deleteCollection(id, req.origin, req.signal)
        .catch(
          denied(
            davHref({ type: 'home', kind: r.kind as CollectionKind, account: r.account as AccountId }),
            '{DAV:}unbind',
          ),
        )
    return new Response(null, { status: 204 })
  }

  async function copyOrMove(req: DavRequest, path: DavPath, move: boolean): Promise<Response> {
    const r = found(await resolve(req, path, move ? { parsed: true } : { data: true, parsed: true }))
    if (path.type !== 'object') throw new DavError(403)
    const destination = req.request.headers.get('destination')
    if (!destination) throw new DavError(400)
    let target: URL
    try {
      target = new URL(destination, req.url)
    } catch {
      throw new DavError(400)
    }
    // RFC 4918 §9.8.5, §9.9.4: another server is 502
    if (target.host !== req.url.host) throw new DavError(502)
    const to = parseDavPath(target.pathname)
    if (to?.type !== 'object' || to.kind !== path.kind) throw new DavError(403)
    if (to.collection === path.collection && to.name === path.name) throw new DavError(403)
    const overwrite = overwriteOf(req.request)
    const t = await resolve(req, to, { parsed: true })
    // within one account: a mount and the owner's URL of the same account are one store
    if (t.account !== r.account) throw new DavError(403)
    if (t.collection === null) throw new DavError(409)
    if (t.exists && !overwrite) throw new DavError(412)
    keepUid(
      t.object,
      ((r.object as StoredObject).parsed as ParsedObject).index.uid,
      t.href,
      path.kind === 'addressbook' ? CARD : CAL,
    )
    if (t.exists) requirePrivilege(t, '{DAV:}write-content')
    else requireParentPrivilege(t, '{DAV:}bind')
    const store = await req.store(r.account as AccountId)
    const source = original(r.object as StoredObject)
    const from = r.collection as NonNullable<Resource['collection']>
    if (move) {
      requireParentPrivilege(r, '{DAV:}unbind')
      const result = await store
        .move(
          from.id,
          path.name,
          t.collection.id,
          to.name,
          {
            precondition: storePrecondition(preconditionOf(req.request, r.object), r.object),
            overwrite,
            origin: req.origin,
          },
          req.signal,
        )
        .catch(denied(r.href, '{DAV:}unbind'))
      return copied(result, target)
    }
    requirePrivilege(r, READ)
    if (!req.parser) throw new DavError(501)
    const bytes = source.data as Uint8Array
    const window = { start: req.now - req.config.index.past, end: req.now + req.config.index.future }
    const parsed =
      to.kind === 'addressbook'
        ? req.parser.parseObject('addressbook', bytes, to.name, { window })
        : req.parser.parseObject('calendar', bytes, to.name, { window })
    const result = await store
      .put(
        t.collection.id,
        to.name,
        bytes,
        parsed,
        {
          precondition: overwrite ? { type: 'none' } : { type: 'absent' },
          contentType: source.contentType,
          origin: req.origin,
        },
        req.signal,
      )
      .catch(denied(t.href, t.exists ? '{DAV:}write-content' : '{DAV:}bind'))
    return copied(result, target)
  }

  async function report(req: DavRequest, path: DavPath): Promise<Response> {
    const body = await xmlBody(req)
    if (body === null) throw new DavError(400)
    const r = found(await resolve(req, path))
    // RFC 4791 §7.10: free-busy-query needs CALDAV:read-free-busy, which DAV:read aggregates
    if (body.name !== CAL('free-busy-query') || !r.privileges.has(CALDAV_PRIVILEGE('read-free-busy')))
      requirePrivilege(r, READ)
    if (!(SUPPORTED_REPORTS[r.type] ?? []).includes(body.name)) throw new DavError(403, D('supported-report'))
    switch (body.name) {
      case D('sync-collection'):
        return syncCollection(req, r, body)
      case CARD('addressbook-query'):
        return addressbookQuery(req, r, body)
      case CAL('calendar-query'):
        return calendarQuery(req, r, body)
      case CAL('free-busy-query'):
        return freeBusyQuery(req, r, body)
      case D('expand-property'):
        return expandProperty(req, r, body)
      case D('principal-property-search'):
        // RFC 3744 §9.4: Depth 0 only
        if ((req.request.headers.get('depth') ?? '0') !== '0') throw new DavError(400)
        return principalPropertySearch(req, search, body)
      case D('principal-match'):
        return principalMatch(req, body, () => proxyGroups(req))
      case D('principal-search-property-set'):
        if ((req.request.headers.get('depth') ?? '0') !== '0') throw new DavError(400)
        return principalSearchPropertySet()
      case CS('calendarserver-principal-search'):
        return calendarserverPrincipalSearch(req, search, body)
      default:
        return multiget(req, r, body)
    }
  }

  /** RFC 6578 §3: the changed and removed members since the client's token. */
  async function syncCollection(req: DavRequest, r: Resource, body: XmlElement): Promise<Response> {
    const collection = r.collection as NonNullable<Resource['collection']>
    const tokenText = textOf(child(body, D('sync-token')) ?? x(D('sync-token'))).trim()
    const since = tokenText === '' ? null : parseSyncToken(tokenText)
    if (since === null && tokenText !== '') throw new DavError(403, D('valid-sync-token'))
    const level = textOf(child(body, D('sync-level')) ?? x(D('sync-level'), {}, '1')).trim()
    // members are never collections, so infinite is the same as 1 here
    if (level !== '1' && level !== 'infinite') throw new DavError(400)
    const nresults =
      child(body, D('limit')) &&
      textOf(child(child(body, D('limit')) as XmlElement, D('nresults')) ?? x(D('nresults'))).trim()
    let limit = req.config.limits.max_results
    if (nresults !== undefined) {
      const n = Number(nresults)
      if (!Number.isInteger(n) || n < 1) throw new DavError(400)
      limit = Math.min(limit, n)
    }
    const pr = propRequestIn(body) ?? propRequestOf(undefined)
    const store = await req.store(r.account as AccountId)
    const changes = await store.changesSince({ collection: collection.id }, since, limit, req.signal)
    if (changes.status === 'expired') throw new DavError(403, D('valid-sync-token'))
    const live = changes.objects.filter((o) => !o.removed).map((o) => o.name)
    const objects = new Map<string, StoredObject>()
    if (live.length)
      for await (const page of store.get(collection.id, live, fieldsFor(pr), req.signal))
        for (const o of page) objects.set(o.name, o)
    const responses: XmlElement[] = []
    const p = r.path as Extract<DavPath, { type: 'collection' }>
    for (const change of changes.objects) {
      const objectPath: DavPath = {
        type: 'object',
        kind: p.kind,
        account: p.account,
        collection: p.name,
        name: change.name,
      }
      const o = objects.get(change.name)
      if (change.removed || o === undefined) responses.push(statusResponse(davHref(objectPath), 404))
      else
        responses.push(
          propstatResponse(davHref(objectPath), await propstats(memberResource(r, objectPath, collection, o), req, pr)),
        )
    }
    if (changes.more) responses.push(statusResponse(r.href, 507, x(D('number-of-matches-within-limits'))))
    return multistatus(responses, x(D('sync-token'), {}, syncTokenUri(changes.token)))
  }

  return handle
}
