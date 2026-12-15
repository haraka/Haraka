import type { HookRequest, MtaHooksFilterCondition, MtaHooksFilterOperator } from '#core'
import { addressList, inAddressList } from '#core/public-net'
import { wildcard } from './validate.ts'

type Filter = MtaHooksFilterOperator | MtaHooksFilterCondition

/** `local@domain` against a pattern: the domain case-insensitively, the local part exactly (§4.1.1). */
function addressMatch(pattern: string, address: string | null | undefined): boolean {
  if (typeof address !== 'string') return false
  const at = pattern.lastIndexOf('@')
  const a = address.lastIndexOf('@')
  if (at < 0 || a < 0) return wildcard(pattern, address)
  return (
    wildcard(pattern.slice(0, at), address.slice(0, a)) &&
    wildcard(pattern.slice(at + 1).toLowerCase(), address.slice(a + 1).toLowerCase())
  )
}

function inCidr(cidr: string, ip: string | undefined): boolean {
  if (ip === undefined) return false
  try {
    return inAddressList(addressList([cidr]), ip)
  } catch {
    return false
  }
}

const contains = (haystack: string, needle: string) => haystack.toLowerCase().includes(needle.toLowerCase())

/** Each request's decoded body: a filter of many conditions decodes a large message once. */
const bodies = new WeakMap<HookRequest, string | null>()

function bodyOf(s: HookRequest): string | null {
  if (bodies.has(s)) return bodies.get(s) as string | null
  const raw = typeof s.rawMessage === 'string' ? Buffer.from(s.rawMessage, 'base64').toString('utf8') : null
  const body = raw === null ? null : raw.slice(raw.search(/\r?\n\r?\n/) + 1)
  bodies.set(s, body)
  return body
}

/** Every condition present must hold (RFC 8620 FilterCondition); information the stage lacks evaluates to false. */
function condition(c: MtaHooksFilterCondition, s: HookRequest): boolean {
  const headers = s.message?.headers
  const header = (name: string) =>
    (headers ?? []).filter((h) => h.name.toLowerCase() === name).map((h) => h.value.trim())
  const body = c.body === undefined && c.text === undefined ? null : bodyOf(s)
  const checks: boolean[] = []
  const text = (field: string | undefined, values: string[] | null) => {
    if (field !== undefined) checks.push(values?.some((v) => contains(v, field)) === true)
  }
  const have = headers === undefined ? null : (name: string) => header(name)
  text(c.from, have?.('from') ?? null)
  text(c.to, have?.('to') ?? null)
  text(c.cc, have?.('cc') ?? null)
  text(c.bcc, have?.('bcc') ?? null)
  text(c.subject, have?.('subject') ?? null)
  text(c.body, body === null ? null : [body])
  text(c.text, headers === undefined ? null : [...headers.map((h) => h.value), ...(body === null ? [] : [body])])
  if (c.header !== undefined) {
    const [name, value] = c.header
    const values = headers === undefined ? [] : header(name.toLowerCase())
    checks.push(value === undefined ? values.length > 0 : values.some((v) => contains(v, value)))
  }
  const size = s.message?.size
  if (c.minSize !== undefined) checks.push(size !== undefined && size >= c.minSize)
  if (c.maxSize !== undefined) checks.push(size !== undefined && size < c.maxSize)
  if (c.hasAttachment !== undefined) checks.push(false)
  if (c.envelopeFrom !== undefined) checks.push(addressMatch(c.envelopeFrom, s.envelope?.from.address))
  if (c.envelopeTo !== undefined) {
    const live = (s.envelope?.to ?? []).filter((r) => !['failed', 'deferred', 'discarded'].includes(r.status))
    checks.push(live.some((r) => addressMatch(c.envelopeTo as string, r.address)))
  }
  const session = s.session
  if (c.clientIp !== undefined) checks.push(inCidr(c.clientIp, session?.client?.ip))
  if (c.serverPort !== undefined) checks.push(session?.server?.port === c.serverPort)
  if (c.tls !== undefined) checks.push(session != null && (session.tls != null) === c.tls)
  if (c.authenticated !== undefined) checks.push(session != null && (session.auth != null) === c.authenticated)
  if (c.authLogin !== undefined)
    checks.push(typeof session?.auth?.login === 'string' && wildcard(c.authLogin, session.auth.login))
  return checks.every(Boolean)
}

/** §4.1.1: whether a subscription's filter selects this request; null matches everything. */
export function matches(filter: Filter | null | undefined, state: HookRequest): boolean {
  if (filter == null) return true
  if ('operator' in filter) {
    const results = filter.conditions.map((f) => matches(f, state))
    if (filter.operator === 'AND') return results.every(Boolean)
    if (filter.operator === 'OR') return results.some(Boolean)
    return !results.some(Boolean)
  }
  return condition(filter, state)
}
