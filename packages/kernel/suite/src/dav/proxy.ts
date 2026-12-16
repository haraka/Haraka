import type { AccountId, Grantee, Rights } from 'haraka/core'
import { hasRights, PRESETS } from 'haraka/core'
import type { SharingService } from '#store'
import { CS, D } from './http.ts'
import { davHref, type ProxyAccess } from './paths.ts'
import type { DavRequest, Resource } from './resource.ts'
import { granteeInfo, granteeText } from './sharing.ts'
import { textOf, type XmlElement, x } from './xml.ts'

/**
 * Calendar delegation as Apple's caldav-proxy group principals (docs/reference/sharing.md §5.3). The groups are
 * views of the owner's account shares: a grantee whose calendar template holds the write preset is in
 * `calendar-proxy-write`, one with the read preset (and not write) in `calendar-proxy-read`. Setting a group's members
 * sets those templates; the other kinds of a share stay as they are. A proxy is an individual or a group, never the
 * owner or `anyone`.
 */

const PRESET = PRESETS.calendar

export function proxyLevel(rights: Rights = ''): ProxyAccess | null {
  if (hasRights(rights, PRESET.write)) return 'write'
  return hasRights(rights, PRESET.read) ? 'read' : null
}

const proxyHref = (account: AccountId, access: ProxyAccess) => davHref({ type: 'proxy', account, access })

/** DAV:group-member-set of a proxy group: its owner reads it; to others it is 403. */
export async function proxyMembers(r: Resource, req: DavRequest): Promise<XmlElement[] | 'forbidden'> {
  const p = r.path as { account: AccountId; access: ProxyAccess }
  if (p.account !== req.principal.account) return 'forbidden'
  const { shares } = await req.sharing.accountShares(await req.actor(), p.account, req.signal)
  const out: XmlElement[] = []
  for (const s of shares)
    if (proxyLevel(s.rights.calendar) === p.access) {
      const info = await granteeInfo(req, s.grantee)
      if (info) out.push(x(D('href'), {}, info.href))
    }
  return out
}

/** The user's proxy level on each shared account, once per request: a principal's PROPFIND reads it three times. */
const levels = new WeakMap<DavRequest, Promise<readonly [AccountId, ProxyAccess | null][]>>()

function levelsOf(req: DavRequest): Promise<readonly [AccountId, ProxyAccess | null][]> {
  let found = levels.get(req)
  if (!found) {
    found = (async () => {
      const out: [AccountId, ProxyAccess | null][] = []
      for (const a of await req.sharing.accounts(await req.actor(), req.signal)) {
        if (a.namespace === 'personal') continue
        const view = await req.store(a.account).catch(() => null)
        if (view) out.push([a.account, proxyLevel(await view.accountRights('calendar', req.signal))])
      }
      return out
    })()
    levels.set(req, found)
  }
  return found
}

/** The owners whose `access` proxy group the user is in: CS:calendar-proxy-read-for / -write-for. */
export async function proxyFor(req: DavRequest, access: ProxyAccess): Promise<AccountId[]> {
  return (await levelsOf(req)).filter(([, level]) => level === access).map(([account]) => account)
}

/** The user's own principal: the owners it is a delegate of. */
export async function proxyForProperty(r: Resource, req: DavRequest, access: ProxyAccess) {
  if (r.rights !== null) return []
  return (await proxyFor(req, access)).map((a) => x(D('href'), {}, davHref({ type: 'principal', account: a })))
}

/** The proxy groups the user is in. */
export async function proxyGroups(req: DavRequest): Promise<string[]> {
  const out: string[] = []
  for (const access of ['read', 'write'] as const)
    for (const a of await proxyFor(req, access)) out.push(proxyHref(a, access))
  return out
}

/** DAV:group-membership of the user's own principal: its proxy groups. Another's is not the user's to know. */
export async function groupMembership(r: Resource, req: DavRequest): Promise<XmlElement[]> {
  return r.rights !== null ? [] : (await proxyGroups(req)).map((h) => x(D('href'), {}, h))
}

/** The resourcetype marks of a proxy group. */
export const proxyTypes = (r: Resource): string[] =>
  r.type === 'calendar-proxy' ? [CS(`calendar-proxy-${(r.path as { access: ProxyAccess }).access}`)] : []

/**
 * PROPPATCH DAV:group-member-set by the owner: the listed principals hold the group's preset as their calendar
 * template; members left out lose their calendar template. Unknown or unshareable members fail with 403, before any
 * change.
 */
export async function setProxyMembers(r: Resource, req: DavRequest, value: XmlElement): Promise<boolean> {
  const p = r.path as { account: AccountId; access: ProxyAccess }
  const actor = await req.actor()
  const wanted = new Set<Grantee>()
  for (const el of value.children)
    if (typeof el !== 'string' && el.name === D('href')) {
      const grantee = await req.sharing.resolveGrantee(actor, await granteeText(req, textOf(el).trim()), req.signal)
      if (grantee === null || grantee === 'anyone' || grantee === req.principal.id) return false
      wanted.add(grantee)
    }
  const { shares } = await req.sharing.accountShares(actor, p.account, req.signal)
  const set = (share: Parameters<SharingService['setAccountShare']>[2]) =>
    req.sharing.setAccountShare(actor, p.account, share, req.signal)
  for (const s of shares)
    if (proxyLevel(s.rights.calendar) === p.access && !wanted.has(s.grantee)) {
      const { calendar: _, ...rest } = s.rights
      if (Object.keys(rest).length || s.send) await set({ grantee: s.grantee, rights: rest, send: s.send })
      else await set({ grantee: s.grantee, remove: true })
    }
  for (const grantee of wanted) {
    const s = shares.find((e) => e.grantee === grantee)
    await set({ grantee, rights: { ...s?.rights, calendar: PRESET[p.access] }, send: s?.send ?? null })
  }
  return true
}
