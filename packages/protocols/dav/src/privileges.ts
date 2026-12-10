import { hasAnyRight, hasRights, KNOWN_RIGHTS, type Rights } from '@haraka/core'
import { type DavPath, SCHEDULE_INBOX, SCHEDULE_OUTBOX } from './paths.ts'

export const NS = {
  dav: 'DAV:',
  caldav: 'urn:ietf:params:xml:ns:caldav',
  carddav: 'urn:ietf:params:xml:ns:carddav',
  calendarserver: 'http://calendarserver.org/ns/',
  apple: 'http://apple.com/ns/ical/',
} as const

/** RFC 3744 §3 and RFC 4791 §6.1.1 / RFC 6638 §6 privileges, in Clark notation. */
export type DavPrivilege =
  | '{DAV:}read'
  | '{DAV:}write'
  | '{DAV:}write-properties'
  | '{DAV:}write-content'
  | '{DAV:}bind'
  | '{DAV:}unbind'
  | '{DAV:}read-current-user-privilege-set'
  | '{DAV:}read-acl'
  | '{DAV:}write-acl'
  /** draft-pot-webdav-resource-sharing §4.2. */
  | '{DAV:}share'
  | '{urn:ietf:params:xml:ns:caldav}read-free-busy'
  | '{urn:ietf:params:xml:ns:caldav}schedule-deliver'
  | '{urn:ietf:params:xml:ns:caldav}schedule-deliver-invite'
  | '{urn:ietf:params:xml:ns:caldav}schedule-deliver-reply'
  | '{urn:ietf:params:xml:ns:caldav}schedule-query-freebusy'
  | '{urn:ietf:params:xml:ns:caldav}schedule-send'
  | '{urn:ietf:params:xml:ns:caldav}schedule-send-invite'
  | '{urn:ietf:params:xml:ns:caldav}schedule-send-reply'
  | '{urn:ietf:params:xml:ns:caldav}schedule-send-freebusy'

export type DavResourceType =
  | 'root'
  | 'principal-collection'
  | 'principal'
  | 'calendar-proxy'
  | 'calendar-home'
  | 'addressbook-home'
  | 'calendar'
  | 'addressbook'
  | 'schedule-inbox'
  | 'schedule-outbox'
  | 'calendar-object'
  | 'address-object'

/**
 * Who is asking about a resource of `account`: its owner, with the fixed sets below, or another authenticated
 * principal, whose privileges come from its rights (`sharedPrivileges`). There is no ACL method.
 */
export type DavAccess = 'owner' | 'authenticated'

export function resourceType(path: DavPath): DavResourceType {
  switch (path.type) {
    case 'root':
      return 'root'
    case 'principals':
      return 'principal-collection'
    case 'principal':
      return 'principal'
    case 'proxy':
      return 'calendar-proxy'
    case 'home':
      return path.kind === 'calendar' ? 'calendar-home' : 'addressbook-home'
    case 'collection':
      if (path.kind === 'addressbook') return 'addressbook'
      if (path.name === SCHEDULE_INBOX) return 'schedule-inbox'
      return path.name === SCHEDULE_OUTBOX ? 'schedule-outbox' : 'calendar'
    case 'object':
      return path.kind === 'calendar' ? 'calendar-object' : 'address-object'
  }
}

const D = (p: string) => `{DAV:}${p}` as DavPrivilege
const C = (p: string) => `{urn:ietf:params:xml:ns:caldav}${p}` as DavPrivilege

const READ = [D('read'), D('read-current-user-privilege-set')]
const WRITE = [D('write'), D('write-properties'), D('write-content'), D('bind'), D('unbind')]
const DELIVER = [
  'schedule-deliver',
  'schedule-deliver-invite',
  'schedule-deliver-reply',
  'schedule-query-freebusy',
].map(C)
/** RFC 3744 §3.6, §3.11 and draft-pot §4.2: the owner reads the ACL and shares. */
const SHARE = [D('read-acl'), D('write-acl'), D('share')]
const SEND = ['schedule-send', 'schedule-send-invite', 'schedule-send-reply', 'schedule-send-freebusy'].map(C)

const OWNER: Readonly<Record<DavResourceType, readonly DavPrivilege[]>> = {
  root: READ,
  'principal-collection': READ,
  principal: READ,
  // the owner sets its delegates by PROPPATCH of DAV:group-member-set
  'calendar-proxy': [...READ, D('write-properties')],
  'calendar-home': [...READ, D('write-properties'), D('bind'), D('unbind')],
  'addressbook-home': [...READ, D('write-properties'), D('bind'), D('unbind')],
  calendar: [...READ, C('read-free-busy'), ...WRITE, ...SHARE],
  addressbook: [...READ, ...WRITE, ...SHARE],
  'schedule-inbox': [...READ, D('unbind'), ...DELIVER],
  'schedule-outbox': [...READ, ...SEND],
  'calendar-object': [...READ, C('read-free-busy'), D('write'), D('write-properties'), D('write-content')],
  'address-object': [...READ, D('write'), D('write-properties'), D('write-content')],
}

/**
 * Other principals may read principals (attendee lookup, calendar-user-address-set) and deliver to an inbox (local
 * invitations and free-busy, RFC 6638 §6.1); everything else is invisible to them (404).
 */
const AUTHENTICATED: Readonly<Partial<Record<DavResourceType, readonly DavPrivilege[]>>> = {
  root: READ,
  'principal-collection': READ,
  principal: READ,
  'calendar-proxy': READ,
  'schedule-inbox': DELIVER,
}

/** DAV:current-user-privilege-set (RFC 3744 §5.4): aggregates and the privileges they contain, flat. */
export function currentUserPrivileges(resource: DavResourceType, access: DavAccess): readonly DavPrivilege[] {
  return access === 'owner' ? OWNER[resource] : (AUTHENTICATED[resource] ?? [])
}

/** A node of DAV:supported-privilege-set (RFC 3744 §5.3). */
export interface PrivilegeNode {
  readonly privilege: DavPrivilege
  /** Cannot appear in an ACE on its own (RFC 3744 §5.3 example). */
  readonly abstract?: true
  readonly children: readonly PrivilegeNode[]
}

const leaf = (privilege: DavPrivilege): PrivilegeNode => ({ privilege, children: [] })

const TREE: readonly PrivilegeNode[] = [
  {
    privilege: D('read'),
    children: [{ ...leaf(D('read-current-user-privilege-set')), abstract: true }, leaf(C('read-free-busy'))],
  },
  { privilege: D('write'), children: [D('write-properties'), D('write-content'), D('bind'), D('unbind')].map(leaf) },
  ...SHARE.map(leaf),
  { privilege: C('schedule-deliver'), children: DELIVER.slice(1).map(leaf) },
  { privilege: C('schedule-send'), children: SEND.slice(1).map(leaf) },
]

function prune(nodes: readonly PrivilegeNode[], keep: ReadonlySet<DavPrivilege>): PrivilegeNode[] {
  const out: PrivilegeNode[] = []
  for (const n of nodes) {
    const children = prune(n.children, keep)
    if (keep.has(n.privilege)) out.push({ ...n, children })
    else out.push(...children)
  }
  return out
}

/** DAV:supported-privilege-set of a resource: the tree cut down to what its owner can hold. */
export function supportedPrivileges(resource: DavResourceType): readonly PrivilegeNode[] {
  return prune(TREE, new Set(OWNER[resource]))
}

/**
 * A privilege and the rights letters that grant it to a non-owner; `known` means any of `KNOWN_RIGHTS`
 * (docs/reference/sharing.md §1). Collections and objects read their own ACL; homes, the scheduling inbox and the
 * outbox read the owner's calendar account template.
 */
type RightsRule = readonly [privilege: DavPrivilege, letters: Rights | 'known']

const COLLECTION_RULES: readonly RightsRule[] = [
  [D('read'), 'r'],
  [D('read-current-user-privilege-set'), 'known'],
  [C('read-free-busy'), '0'],
  // per-user properties only; owner-level ones (description, components) also need `x`, checked by the handler
  [D('write-properties'), 'known'],
  [D('write-content'), 'w'],
  [D('bind'), 'i'],
  [D('unbind'), 'te'],
  [D('write'), 'lwite'],
  [D('read-acl'), 'a'],
  [D('write-acl'), 'a'],
  [D('share'), 'a'],
]

const OBJECT_RULES: readonly RightsRule[] = [
  [D('read'), 'r'],
  [D('read-current-user-privilege-set'), 'known'],
  [C('read-free-busy'), '0'],
  [D('write'), 'w'],
  [D('write-properties'), 'w'],
  [D('write-content'), 'w'],
]

const SHARED_RULES: Readonly<Partial<Record<DavResourceType, readonly RightsRule[]>>> = {
  calendar: COLLECTION_RULES,
  addressbook: COLLECTION_RULES.filter(([p]) => p !== C('read-free-busy')),
  'calendar-object': OBJECT_RULES,
  'address-object': OBJECT_RULES.filter(([p]) => p !== C('read-free-busy')),
  // deleting a collection also needs `x` on it, checked by the handler
  'calendar-home': [
    [D('read'), 'known'],
    [D('read-current-user-privilege-set'), 'known'],
    [D('bind'), 'k'],
    [D('unbind'), 'known'],
  ],
  'addressbook-home': [
    [D('read'), 'known'],
    [D('read-current-user-privilege-set'), 'known'],
    [D('bind'), 'k'],
    [D('unbind'), 'known'],
  ],
  'schedule-inbox': [
    [D('read'), 'r'],
    [D('read-current-user-privilege-set'), 'r'],
    [D('unbind'), 'te'],
  ],
  'schedule-outbox': [
    [D('read'), 'r'],
    [D('read-current-user-privilege-set'), 'r'],
    [C('schedule-send'), 'riw1'],
    [C('schedule-send-invite'), 'iw'],
    [C('schedule-send-reply'), '1'],
    [C('schedule-send-freebusy'), 'r'],
  ],
}

/**
 * DAV:current-user-privilege-set of another principal's resource from its rights (docs/reference/sharing.md §1), on top
 * of what every authenticated principal holds (inbox delivery, principals).
 */
export function sharedPrivileges(resource: DavResourceType, rights: Rights): readonly DavPrivilege[] {
  const out = new Set(AUTHENTICATED[resource] ?? [])
  for (const [privilege, letters] of SHARED_RULES[resource] ?? [])
    if (letters === 'known' ? hasAnyRight(rights, KNOWN_RIGHTS) : hasRights(rights, letters)) out.add(privilege)
  return [...out]
}
