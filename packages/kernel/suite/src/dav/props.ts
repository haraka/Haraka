import { displayAddress } from 'haraka/idna'
import {
  type CalendarComponent,
  type CollectionPatch,
  icalendarCodec,
  isIanaZone,
  type JCalComponent,
  type ObjectFields,
  vtimezone,
} from '#groupware'
import { CAL, CARD, CS, D, DavError, type PropStat } from './http.ts'
import { davHref, SCHEDULE_INBOX, SCHEDULE_OUTBOX, syncTokenUri } from './paths.ts'
import { type DavResourceType, NS, type PrivilegeNode, supportedPrivileges } from './privileges.ts'
import type { DavRequest, Resource } from './resource.ts'
import { calendarDataProperty, JCAL_TYPE, zoneOfVtimezone } from './calendar-data.ts'
import { NOTIFICATIONS } from './notifications.ts'
import { groupMembership, proxyForProperty, proxyMembers, proxyTypes } from './proxy.ts'
import {
  aclProperty,
  csInviteProperty,
  inviteProperty,
  ownerUrl,
  shareAccessProperty,
  sharedResourceTypes,
} from './sharing.ts'
import { addressDataProperty } from './vcard.ts'
import {
  child,
  clark,
  elements,
  parseXml,
  serializeXml,
  textOf,
  XML_NS,
  type XmlElement,
  type XmlNode,
  x,
} from './xml.ts'

const APPLE = (local: string) => clark(NS.apple, local)

/** A property's children; null when the resource has none (404); `forbidden` when the user may not read it (403). */
export type PropValue = readonly XmlNode[] | null | 'forbidden'

/** A live property (RFC 4918 §4.2): computed from the resource, protected unless it has `patch`. */
export interface LiveProperty {
  readonly name: string
  /** Returned for DAV:allprop: RFC 4918 §9.1 limits it to the live properties RFC 4918 defines. */
  readonly allprop?: true
  readonly applies: (r: Resource) => boolean
  /** The heavy object fields the value reads. */
  readonly needs?: ObjectFields
  /** The property's children; null when the resource has no value (404 in its propstat). */
  value(r: Resource, req: DavRequest, requested: XmlElement): PropValue | Promise<PropValue>
  /**
   * PROPPATCH, extended MKCOL and MKCALENDAR: the collection change for a new value (null: removed). Throws a
   * `DavError` for a value it refuses.
   */
  readonly patch?: (value: XmlElement | null, r: Resource) => CollectionPatch
  /** Settable only when the collection is created (RFC 4791 §5.2.3 supported-calendar-component-set). */
  readonly createOnly?: true
}

const CALENDAR_COMPONENTS: readonly string[] = ['VEVENT', 'VTODO', 'VJOURNAL', 'VFREEBUSY']

const href = (h: string) => x(D('href'), {}, h)
/** Both spellings of an address: clients match an ATTENDEE against these as written. */
export const mailtoUris = (email: string): string[] =>
  [...new Set([email, displayAddress(email)])].map((e) => `mailto:${e}`)
const is =
  (...types: DavResourceType[]) =>
  (r: Resource) =>
    types.includes(r.type)
const isObject = is('calendar-object', 'address-object')
const isStoredCollection = is('calendar', 'addressbook', 'schedule-inbox')
const principalHref = (req: DavRequest) => davHref({ type: 'principal', account: req.principal.account })

const RESOURCE_TYPES: Readonly<Record<DavResourceType, readonly string[]>> = {
  root: [D('collection')],
  'principal-collection': [D('collection')],
  // CalendarServer clients read principals as collections holding the proxy groups
  principal: [D('collection'), D('principal')],
  'calendar-proxy': [D('collection'), D('principal')],
  'calendar-home': [D('collection')],
  'addressbook-home': [D('collection')],
  calendar: [D('collection'), CAL('calendar')],
  addressbook: [D('collection'), CARD('addressbook')],
  'schedule-inbox': [D('collection'), CAL('schedule-inbox')],
  'schedule-outbox': [D('collection'), CAL('schedule-outbox')],
  'calendar-object': [],
  'address-object': [],
}

/** RFC 3253 §3.1.5 DAV:supported-report-set, by resource type. CalDAV adds its reports to `calendar`. */
export const SUPPORTED_REPORTS: Partial<Record<DavResourceType, string[]>> = {
  'principal-collection': [
    D('principal-match'),
    D('principal-property-search'),
    D('principal-search-property-set'),
    CS('calendarserver-principal-search'),
  ],
  // RFC 3253 §3.8: Apple reads delegates and their names in one request
  principal: [
    D('expand-property'),
    D('principal-match'),
    D('principal-property-search'),
    D('principal-search-property-set'),
  ],
  'calendar-proxy': [D('expand-property')],
  calendar: [D('sync-collection'), CAL('calendar-query'), CAL('calendar-multiget'), CAL('free-busy-query')],
  'schedule-inbox': [D('sync-collection'), CAL('calendar-query'), CAL('calendar-multiget')],
  'calendar-object': [CAL('calendar-query'), CAL('calendar-multiget')],
  'calendar-home': [CAL('calendar-query'), CAL('calendar-multiget'), CAL('free-busy-query')],
  'addressbook-home': [CARD('addressbook-query'), CARD('addressbook-multiget')],
  addressbook: [D('sync-collection'), CARD('addressbook-query'), CARD('addressbook-multiget')],
  'address-object': [CARD('addressbook-query'), CARD('addressbook-multiget')],
}

function privilegeTree(nodes: readonly PrivilegeNode[]): XmlElement[] {
  return nodes.map((n) =>
    x(
      D('supported-privilege'),
      {},
      x(D('privilege'), {}, x(n.privilege)),
      n.abstract && x(D('abstract')),
      x(D('description'), { [clark(XML_NS, 'lang')]: 'en' }, n.privilege.slice(n.privilege.indexOf('}') + 1)),
      privilegeTree(n.children),
    ),
  )
}

const description = (value: XmlElement | null): CollectionPatch => ({
  description: value === null ? null : textOf(value),
})

export const LIVE_PROPERTIES: LiveProperty[] = [
  {
    name: D('resourcetype'),
    allprop: true,
    applies: () => true,
    value: (r) => [...RESOURCE_TYPES[r.type], ...sharedResourceTypes(r), ...proxyTypes(r)].map((t) => x(t)),
  },
  {
    name: D('displayname'),
    allprop: true,
    applies: (r) => isStoredCollection(r) || r.type === 'principal' || r.type === 'calendar-proxy',
    value: (r) => [
      r.type === 'calendar-proxy'
        ? `${r.principal?.displayName}: calendar-proxy-${(r.path as { access: string }).access}`
        : (r.collection?.displayName ?? r.principal?.displayName ?? ''),
    ],
    patch: (value, r) => ({ displayName: value === null ? (r.collection?.name ?? '') : textOf(value) }),
  },
  {
    name: D('getetag'),
    allprop: true,
    applies: isObject,
    value: (r) => [`"${r.object?.etag}"`],
  },
  {
    name: D('getcontenttype'),
    allprop: true,
    applies: isObject,
    value: (r) => [r.object?.contentType ?? ''],
  },
  {
    name: D('getcontentlength'),
    allprop: true,
    applies: isObject,
    value: (r) => [String(r.object?.size)],
  },
  {
    name: D('current-user-principal'),
    applies: () => true,
    value: (_r, req) => [href(principalHref(req))],
  },
  {
    name: D('current-user-privilege-set'),
    applies: () => true,
    value: (r) => [...r.privileges].map((p) => x(D('privilege'), {}, x(p))),
  },
  {
    name: D('supported-privilege-set'),
    applies: () => true,
    value: (r) => privilegeTree(supportedPrivileges(r.type)),
  },
  {
    name: D('owner'),
    applies: (r) => r.account !== null,
    value: (r) => [href(davHref({ type: 'principal', account: r.account as NonNullable<Resource['account']> }))],
  },
  {
    name: D('principal-collection-set'),
    applies: () => true,
    value: () => [href(davHref({ type: 'principals' }))],
  },
  {
    name: D('principal-URL'),
    applies: is('principal', 'calendar-proxy'),
    value: (r) => [href(r.href)],
  },
  {
    name: D('alternate-URI-set'),
    applies: is('principal'),
    value: (r) => (r.principal?.emails ?? []).flatMap(mailtoUris).map(href),
  },
  {
    name: D('group-membership'),
    applies: is('principal'),
    value: groupMembership,
  },
  {
    // an individual principal has no members (RFC 3744 §4.3)
    name: D('group-member-set'),
    applies: is('calendar-proxy', 'principal'),
    value: (r, req) => (r.type === 'principal' ? [] : proxyMembers(r, req)),
    // PROPPATCH of a proxy group's members is the handler's: it changes account shares, not the collection
    patch: () => ({}),
  },
  {
    name: CS('calendar-proxy-read-for'),
    applies: is('principal'),
    value: (r, req) => proxyForProperty(r, req, 'read'),
  },
  {
    name: CS('calendar-proxy-write-for'),
    applies: is('principal'),
    value: (r, req) => proxyForProperty(r, req, 'write'),
  },
  {
    name: D('supported-report-set'),
    applies: () => true,
    value: (r) =>
      (SUPPORTED_REPORTS[r.type] ?? []).map((name) => x(D('supported-report'), {}, x(D('report'), {}, x(name)))),
  },
  {
    name: D('sync-token'),
    applies: isStoredCollection,
    value: (r) => [syncTokenUri(r.collection?.syncToken ?? 0n)],
  },
  {
    name: CS('getctag'),
    applies: isStoredCollection,
    value: (r) => [syncTokenUri(r.collection?.syncToken ?? 0n)],
  },
  {
    name: CARD('addressbook-home-set'),
    applies: is('principal'),
    value: (r) => [href(davHref({ type: 'home', kind: 'addressbook', account: r.account as never }))],
  },
  {
    name: CAL('calendar-home-set'),
    applies: is('principal'),
    value: (r) => [href(davHref({ type: 'home', kind: 'calendar', account: r.account as never }))],
  },
  {
    name: CAL('calendar-user-address-set'),
    applies: is('principal'),
    value: (r) => [...(r.principal?.emails ?? []).flatMap(mailtoUris).map(href), href(r.href)],
  },
  {
    name: CAL('schedule-inbox-URL'),
    applies: is('principal'),
    value: (r) => [
      href(davHref({ type: 'collection', kind: 'calendar', account: r.account as never, name: SCHEDULE_INBOX })),
    ],
  },
  {
    name: CAL('schedule-outbox-URL'),
    applies: is('principal'),
    value: (r) => [
      href(davHref({ type: 'collection', kind: 'calendar', account: r.account as never, name: SCHEDULE_OUTBOX })),
    ],
  },
  {
    name: CARD('addressbook-description'),
    applies: is('addressbook'),
    value: (r) => (r.collection?.description == null ? null : [r.collection.description]),
    patch: description,
  },
  {
    name: CARD('supported-address-data'),
    applies: is('addressbook'),
    value: () =>
      ['3.0', '4.0'].map((version) => x(CARD('address-data-type'), { 'content-type': 'text/vcard', version })),
  },
  {
    name: CARD('max-resource-size'),
    applies: is('addressbook'),
    value: (_r, req) => [String(req.config.limits.max_resource_size)],
  },
  {
    name: CAL('calendar-description'),
    applies: is('calendar'),
    value: (r) => (r.collection?.description == null ? null : [r.collection.description]),
    patch: description,
  },
  {
    name: APPLE('calendar-color'),
    applies: is('calendar'),
    value: (r) => (r.collection?.color == null ? null : [r.collection.color]),
    patch: (value) => ({ color: value === null ? null : textOf(value).trim() }),
  },
  {
    name: APPLE('calendar-order'),
    applies: is('calendar'),
    value: (r) => [String(r.collection?.sortOrder ?? 0)],
    patch: (value) => ({ sortOrder: value === null ? 0 : Number.parseInt(textOf(value), 10) || 0 }),
  },
  {
    name: CAL('supported-calendar-component-set'),
    applies: is('calendar', 'schedule-inbox'),
    value: (r) => (r.collection?.components ?? []).map((name) => x(CAL('comp'), { name })),
    createOnly: true,
    patch(value) {
      const components =
        value === null ? [] : elements(value, CAL('comp')).map((c) => (c.attrs.name ?? '').toUpperCase())
      if (!components.length || components.some((c) => !CALENDAR_COMPONENTS.includes(c)))
        throw new DavError(403, CAL('supported-calendar-component'))
      return { components: components as CalendarComponent[] }
    },
  },
  {
    name: CAL('supported-calendar-data'),
    applies: is('calendar', 'schedule-inbox'),
    value: () =>
      ['text/calendar', JCAL_TYPE].map((type) => x(CAL('calendar-data'), { 'content-type': type, version: '2.0' })),
  },
  {
    name: CAL('max-resource-size'),
    applies: is('calendar'),
    value: (_r, req) => [String(req.config.limits.max_resource_size)],
  },
  {
    name: CAL('max-instances'),
    applies: is('calendar'),
    value: (_r, req) => [String(req.config.limits.max_instances)],
  },
  {
    name: CAL('calendar-timezone'),
    applies: is('calendar'),
    value: (r, req) => {
      const zone = r.collection?.timeZone
      if (!zone) return null
      const year = 365 * 86_400_000
      const ical: JCalComponent = [
        'vcalendar',
        [
          ['version', {}, 'text', '2.0'],
          ['prodid', {}, 'text', '-//Haraka//DAV//EN'],
        ],
        [vtimezone(zone, req.now - year, req.now + 2 * year)],
      ]
      return [new TextDecoder().decode(icalendarCodec.serialize(ical))]
    },
    patch: (value) => ({ timeZone: value === null ? null : zoneOfVtimezone(textOf(value)) }),
  },
  {
    name: CAL('calendar-timezone-id'),
    applies: is('calendar'),
    value: (r) => (r.collection?.timeZone ? [r.collection.timeZone] : null),
    patch(value) {
      if (value === null) return { timeZone: null }
      const zone = textOf(value).trim()
      // RFC 7809 §5.2: an unknown identifier fails CALDAV:valid-timezone
      if (!isIanaZone(zone)) throw new DavError(403, CAL('valid-timezone'))
      return { timeZone: zone }
    },
  },
  {
    name: CAL('schedule-calendar-transp'),
    applies: is('calendar'),
    value: (r) => [x(CAL(r.collection?.includeInAvailability === 'none' ? 'transparent' : 'opaque'))],
    patch: (value) => ({
      includeInAvailability: value !== null && child(value, CAL('transparent')) ? 'none' : 'all',
    }),
  },
  {
    name: CAL('supported-collation-set'),
    applies: is('calendar', 'schedule-inbox'),
    value: () => ['i;ascii-casemap', 'i;octet', 'i;unicode-casemap'].map((c) => x(CAL('supported-collation'), {}, c)),
  },
  {
    name: CARD('supported-collation-set'),
    applies: is('addressbook'),
    value: () => ['i;ascii-casemap', 'i;octet', 'i;unicode-casemap'].map((c) => x(CARD('supported-collation'), {}, c)),
  },
  {
    // CalendarServer caldav-sharing: where the user's sharing notifications are (its own principal only)
    name: CS('notification-URL'),
    applies: is('principal'),
    value: (r) =>
      r.rights === null
        ? [href(davHref({ type: 'collection', kind: 'calendar', account: r.account as never, name: NOTIFICATIONS }))]
        : null,
  },
  {
    // CalendarServer: the addresses Apple Calendar shows and searches
    name: CS('email-address-set'),
    applies: is('principal'),
    value: (r) => (r.principal?.emails ?? []).map((e) => x(CS('email-address'), {}, e)),
  },
  {
    name: CAL('calendar-user-type'),
    applies: is('principal'),
    value: () => ['INDIVIDUAL'],
  },
  {
    // RFC 6638 §9.2: where the scheduling server puts new invitations
    name: CAL('schedule-default-calendar-URL'),
    applies: is('schedule-inbox'),
    async value(r, req) {
      const store = await req.store(r.account as NonNullable<Resource['account']>)
      const calendar = (await store.collections('calendar', req.signal)).find((c) => c.role === 'default')
      return calendar
        ? [href(davHref({ type: 'collection', kind: 'calendar', account: r.account as never, name: calendar.name }))]
        : null
    },
  },
  {
    name: D('acl'),
    applies: is('calendar', 'addressbook'),
    value: aclProperty,
  },
  {
    name: D('invite'),
    applies: is('calendar', 'addressbook'),
    value: inviteProperty,
  },
  {
    name: CS('invite'),
    applies: is('calendar', 'addressbook'),
    value: csInviteProperty,
  },
  {
    name: D('share-access'),
    applies: is('calendar', 'addressbook'),
    value: shareAccessProperty,
  },
  {
    name: D('share-resource-uri'),
    applies: is('calendar', 'addressbook'),
    value: (r) => {
      const url = ownerUrl(r)
      return url === null ? null : [href(url)]
    },
  },
  {
    name: CS('shared-url'),
    applies: is('calendar', 'addressbook'),
    value: (r) => {
      const url = ownerUrl(r)
      return url === null ? null : [href(url)]
    },
  },
  {
    // Apple Calendar offers sharing where this says so (caldav-sharing)
    name: CS('allowed-sharing-modes'),
    applies: is('calendar', 'addressbook'),
    value: (r) => (r.privileges.has('{DAV:}share') ? [x(CS('can-be-shared'))] : []),
  },
  calendarDataProperty,
  addressDataProperty,
]

export const liveProperty = (name: string): LiveProperty | undefined => LIVE_PROPERTIES.find((p) => p.name === name)

/** What PROPFIND (and a REPORT's DAV:prop) asked for. */
export type PropRequest =
  | { readonly type: 'allprop'; readonly include: readonly XmlElement[] }
  | { readonly type: 'propname' }
  | { readonly type: 'prop'; readonly props: readonly XmlElement[] }

/** The object fields a request's properties read. */
export function fieldsFor(request: PropRequest): ObjectFields {
  const els = request.type === 'prop' ? request.props : request.type === 'allprop' ? request.include : []
  let data = false
  let parsed = false
  for (const el of els) {
    const needs = liveProperty(el.name)?.needs
    data ||= needs?.data === true
    parsed ||= needs?.parsed === true
  }
  return { ...(data && { data }), ...(parsed && { parsed }) }
}

const deadProperty = (r: Resource, name: string): XmlElement | null => {
  const stored = isObject(r) ? undefined : r.collection?.deadProperties[name]
  return stored === undefined ? null : parseXml(stored)
}

/**
 * A live property's serialised size: the store limits dead properties only. A CALDAV:calendar-timezone with a zone's
 * full history stays below it.
 */
export const MAX_PROPERTY_BYTES = 16 * 1024

/** Serialises a dead property for storage: the element with its own namespace declarations. */
export const storeDeadProperty = (el: XmlElement): string => serializeXml(el, false)

/** The propstats of one resource: found properties as 200, the rest as 404. */
export async function propstats(r: Resource, req: DavRequest, request: PropRequest): Promise<PropStat[]> {
  const found: XmlElement[] = []
  const missing: XmlElement[] = []
  const forbidden: XmlElement[] = []
  const dead = isObject(r) ? [] : Object.keys(r.collection?.deadProperties ?? {})
  if (request.type === 'propname') {
    for (const p of LIVE_PROPERTIES) if (p.applies(r)) found.push(x(p.name))
    for (const name of dead) found.push(x(name))
    return [{ status: 200, props: found }]
  }
  let wanted: readonly XmlElement[] = request.type === 'prop' ? request.props : []
  if (request.type === 'allprop') {
    const all = [
      ...LIVE_PROPERTIES.filter((p) => p.allprop && p.applies(r)).map((p) => x(p.name)),
      ...dead.map((name) => x(name)),
    ]
    wanted = [...all, ...request.include.filter((el) => !all.some((a) => a.name === el.name))]
  }
  for (const el of wanted) {
    const live = liveProperty(el.name)
    if (live) {
      const value = live.applies(r) ? await live.value(r, req, el) : null
      if (value === null) missing.push(x(el.name))
      else if (value === 'forbidden') forbidden.push(x(el.name))
      else found.push(x(el.name, {}, ...value))
      continue
    }
    const stored = deadProperty(r, el.name)
    if (stored === null) missing.push(x(el.name))
    else found.push(stored)
  }
  return [
    { status: 200, props: found },
    // allprop leaves out what a resource lacks; only explicitly named properties report 404
    {
      status: 404,
      props: request.type === 'prop' ? missing : missing.filter((m) => request.include.some((i) => i.name === m.name)),
    },
    // RFC 3744 §5.5 DAV:acl and the sharing properties need DAV:read-acl
    { status: 403, props: forbidden },
  ]
}

export function propRequestOf(el: XmlElement | undefined): PropRequest {
  return { type: 'prop', props: el ? elements(el) : [] }
}

/**
 * The DAV:prop, DAV:allprop (with DAV:include) or DAV:propname of a PROPFIND or REPORT body (RFC 4918 §14.20, RFC 6352
 * §10.7); null when there is none. More than one is a 400.
 */
export function propRequestIn(body: XmlElement): PropRequest | null {
  const prop = child(body, D('prop'))
  const allprop = child(body, D('allprop'))
  const propname = child(body, D('propname'))
  if ([prop, allprop, propname].filter(Boolean).length > 1) throw new DavError(400)
  if (propname) return { type: 'propname' }
  if (prop) return propRequestOf(prop)
  if (allprop) {
    const include = child(body, D('include'))
    return { type: 'allprop', include: include ? elements(include) : [] }
  }
  return null
}
