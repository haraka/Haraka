import type { Cancellable, PrincipalId } from 'haraka/core'
import { canonicalDomain } from 'haraka/idna'
import type { AddressResolution, DomainInfo, MaskedTarget, Principal } from 'haraka/sasl'

/** What address resolution reads; the SQL and LDAP backends each answer these from their own storage. */
export interface ResolveSource {
  domain(name: string, signal?: Cancellable): Promise<DomainInfo | null>
  principal(id: PrincipalId, signal?: Cancellable): Promise<Principal | null>
  /** Exact, already lower-cased address. */
  byEmail(address: string, signal?: Cancellable): Promise<Principal | null>
  alias(address: string, signal?: Cancellable): Promise<readonly string[] | null>
  /** The masked address `address`, deleted ones included. */
  maskedTarget?(
    address: string,
    signal?: Cancellable,
  ): Promise<(MaskedTarget & { readonly principal: PrincipalId }) | null>
}

export interface ResolveOptions {
  /** RFC 5233 subaddress separators of a domain that sets none (`DomainInfo.separators`). */
  readonly separators: string
}

const MAX_DOMAIN_HOPS = 5
const MAX_LIST_DEPTH = 8

/** The characters a domain may take as subaddress separators. */
export const SEPARATOR_CHARACTERS = '+-_=.'

/** Why `separators` cannot be a domain's, or null. */
export function separatorsProblem(separators: string): string | null {
  const chars = [...separators]
  if (chars.every((c) => SEPARATOR_CHARACTERS.includes(c)) && new Set(chars).size === chars.length) return null
  return `separators must be some of ${SEPARATOR_CHARACTERS}, each at most once: ${JSON.stringify(separators)}`
}

/** The command addresses other list managers use (`team-join@`), and the `+` command (`team+subscribe@`) of each. */
const LIST_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['subscribe', 'subscribe'],
  ['join', 'subscribe'],
  ['unsubscribe', 'unsubscribe'],
  ['leave', 'unsubscribe'],
  ['request', 'help'],
  ['help', 'help'],
  ['owner', 'owner'],
])

/**
 * The key a domain is stored and looked up under: its A-label whatever form it was typed in. A name that is no valid
 * domain (a single-label LDAP domain) keeps its lower-case text.
 */
export const domainKey = (name: string): string =>
  canonicalDomain(name) ?? name.trim().normalize('NFC').toLowerCase().replace(/\.$/, '')

/** The directory key of an address: local part lower-case and NFC, domain as `domainKey`. */
export function splitAddress(address: string): { local: string; domain: string } | null {
  const at = address.lastIndexOf('@')
  if (at < 1 || at === address.length - 1) return null
  return { local: address.slice(0, at).normalize('NFC').toLowerCase(), domain: domainKey(address.slice(at + 1)) }
}

/** The last index before `end` of one of `separators` in `local`, or -1. */
function lastSeparator(local: string, separators: string, end: number): number {
  for (let i = end - 1; i >= 0; i--) if (separators.includes(local[i] as string)) return i
  return -1
}

/**
 * RCPT-time resolution (07 §4.2): domain alias → exact address (principal or alias) → a list's command address
 * (`team-subscribe@`, `team+subscribe@`) → the address without its subaddress → the domain's catch-all. Relay and
 * unknown domains are `unknown`: relaying is the SMTP layer's call. Groups and lists expand to their members' primary
 * addresses, nested ones included.
 */
export async function resolveAddress(
  source: ResolveSource,
  address: string,
  options: ResolveOptions,
  signal?: Cancellable,
): Promise<AddressResolution> {
  const parts = splitAddress(address)
  if (!parts) return { type: 'unknown' }
  const { local } = parts
  const target = await localDomain(source, parts.domain, signal)
  if (!target) return { type: 'unknown' }
  const { domain, info } = target
  const separators = info.separators ?? options.separators

  const exact = await lookupLocal(source, `${local}@${domain}`, null, signal)
  if (exact) return exact
  const list = await listCommand(source, local, domain, separators, signal)
  if (list) return list
  // the longest base first: with `+-`, mary-jane+news@ is mary-jane@ before mary@
  for (let cut = lastSeparator(local, separators, local.length); cut > 0; cut = lastSeparator(local, separators, cut)) {
    const base = await lookupLocal(source, `${local.slice(0, cut)}@${domain}`, local.slice(cut + 1), signal)
    if (base) return base
  }
  const catchAll = info.catchAll ? await source.principal(info.catchAll, signal) : null
  return catchAll ? classify(source, catchAll, null, signal) : { type: 'unknown' }
}

/** The local domain `name` stands for after its alias hops, or null. */
async function localDomain(
  source: ResolveSource,
  name: string,
  signal?: Cancellable,
): Promise<{ readonly domain: string; readonly info: DomainInfo } | null> {
  let domain = name
  let info: DomainInfo | null = null
  for (let hop = 0; hop <= MAX_DOMAIN_HOPS; hop++) {
    info = await source.domain(domain, signal)
    if (info?.kind !== 'alias' || !info.aliasOf) break
    domain = info.aliasOf
  }
  return info?.kind === 'local' ? { domain, info } : null
}

/** The subaddress separators `resolveAddress` cuts addresses at `domain` with; null when it is not a local domain. */
export async function domainSeparators(
  source: ResolveSource,
  domain: string,
  options: ResolveOptions,
  signal?: Cancellable,
): Promise<string | null> {
  const target = await localDomain(source, domainKey(domain), signal)
  return target ? (target.info.separators ?? options.separators) : null
}

/**
 * A mailing list's command address, whatever the domain's separators: `team-join@` (before the subaddress cut, which
 * with `-` would make it a post with detail `join`), and the `team+…@` addresses the list sends from and puts in its
 * mail (VERP, `+unsubscribe-<mac>`, `+confirm-<token>`), which subscribers' clients and other servers' bounce queues
 * keep when a domain's separators change.
 */
async function listCommand(
  source: ResolveSource,
  local: string,
  domain: string,
  separators: string,
  signal?: Cancellable,
): Promise<AddressResolution | null> {
  const dash = local.lastIndexOf('-')
  const command = dash > 0 ? LIST_COMMANDS.get(local.slice(dash + 1)) : undefined
  if (command) {
    const list = await source.byEmail(`${local.slice(0, dash)}@${domain}`, signal)
    if (list?.kind === 'list') return { ...(await listOf(source, list, command, signal)), commandAddress: true }
  }
  // with `+` a separator, the subaddress cut finds the list as it finds any address
  if (separators.includes('+')) return null
  for (let cut = local.lastIndexOf('+'); cut > 0; cut = local.lastIndexOf('+', cut - 1)) {
    const list = await source.byEmail(`${local.slice(0, cut)}@${domain}`, signal)
    if (list?.kind === 'list')
      return { ...(await listOf(source, list, local.slice(cut + 1), signal)), commandAddress: true }
  }
  return null
}

async function lookupLocal(
  source: ResolveSource,
  address: string,
  detail: string | null,
  signal?: Cancellable,
): Promise<AddressResolution | null> {
  const principal = await source.byEmail(address, signal)
  if (principal) return classify(source, principal, detail, signal)
  const targets = await source.alias(address, signal)
  if (targets) return { type: 'alias', targets }
  const masked = await source.maskedTarget?.(address, signal)
  if (!masked) return null
  const owner = await source.principal(masked.principal, signal)
  // an address outlives its account and stays taken: it resolves, as deleted, so no catch-all takes its mail
  return {
    type: 'principal',
    principal: owner ?? orphan(masked.principal),
    detail,
    masked: { id: masked.id, state: owner ? masked.state : 'deleted' },
  }
}

const orphan = (id: PrincipalId): Principal => ({
  id,
  kind: 'individual',
  name: id,
  tenant: null,
  account: null,
  emails: [],
  disabled: true,
})

async function classify(
  source: ResolveSource,
  principal: Principal,
  detail: string | null,
  signal?: Cancellable,
): Promise<AddressResolution> {
  if (principal.kind !== 'list' && principal.kind !== 'group') return { type: 'principal', principal, detail }
  return listOf(source, principal, detail, signal)
}

async function listOf(
  source: ResolveSource,
  principal: Principal,
  detail: string | null,
  signal?: Cancellable,
): Promise<Extract<AddressResolution, { type: 'list' }>> {
  const members = new Set<string>()
  const seen = new Set<PrincipalId>([principal.id])
  const walk = async (p: Principal, depth: number): Promise<void> => {
    for (const id of p.members ?? []) {
      if (seen.has(id) || depth >= MAX_LIST_DEPTH) continue
      seen.add(id)
      const member = await source.principal(id, signal)
      if (!member || member.disabled) continue
      if (member.kind === 'list' || member.kind === 'group') await walk(member, depth + 1)
      else if (member.emails[0]) members.add(member.emails[0])
    }
  }
  await walk(principal, 1)
  return { type: 'list', list: principal, members: [...members], detail }
}
