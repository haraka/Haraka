import type { Cancellable } from '@haraka/core'
import { zoneTxt } from '../records.ts'
import type { RecordSet } from './plan.ts'
import { type CloudflareCredentials, type DnsProvider, PublishError } from './provider.ts'
import { joinTxt, MAX_ZONE_RECORDS } from './route53.ts'

export const CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'

/** A Cloudflare DNS record as the v4 API returns it. */
interface CfRecord {
  readonly id: string
  readonly type: string
  readonly name: string
  readonly content: string
  readonly ttl: number
  readonly proxied?: boolean
  readonly priority?: number
  readonly data?: Record<string, string | number>
}

interface Envelope<T> {
  readonly success: boolean
  readonly errors?: readonly { readonly code: number; readonly message: string }[]
  readonly result: T
  readonly result_info?: { readonly page: number; readonly total_pages: number }
}

const PER_PAGE = 500
const PROXIABLE = new Set(['A', 'AAAA', 'CNAME'])
const lower = (name: string) => name.toLowerCase().replace(/\.$/, '')

function presentation(r: CfRecord): string {
  const d = r.data ?? {}
  switch (r.type) {
    case 'MX':
      return `${r.priority ?? 0} ${r.content}`
    case 'SRV':
      return `${d.priority} ${d.weight} ${d.port} ${d.target}`
    case 'TLSA':
      return `${d.usage} ${d.selector} ${d.matching_type} ${d.certificate}`
    case 'TXT':
      return joinTxt(r.content)
    default:
      return r.content
  }
}

/** The create body for one value: Cloudflare takes MX priority and SRV/TLSA fields apart from the content. */
function bodyOf(set: RecordSet, value: string): Record<string, unknown> {
  const base = { type: set.type, name: set.name, ttl: set.ttl, ...(PROXIABLE.has(set.type) ? { proxied: false } : {}) }
  const p = value.split(/\s+/)
  switch (set.type) {
    case 'MX':
      return { ...base, priority: Number(p[0]), content: p[1] }
    case 'SRV':
      return { ...base, data: { priority: Number(p[0]), weight: Number(p[1]), port: Number(p[2]), target: p[3] } }
    case 'TLSA':
      return {
        ...base,
        data: { usage: Number(p[0]), selector: Number(p[1]), matching_type: Number(p[2]), certificate: p[3] },
      }
    case 'TXT':
      return { ...base, content: zoneTxt(value) }
    default:
      return { ...base, content: value }
  }
}

/** Cloudflare DNS over its v4 API with a zone-scoped API token. `base` replaces the API URL (tests). */
export function cloudflareProvider(c: CloudflareCredentials, base = CLOUDFLARE_API): DnsProvider {
  const ids = new Map<string, string>()
  const call = async <T>(method: string, path: string, signal?: Cancellable, body?: unknown): Promise<Envelope<T>> => {
    let res: Response
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${c.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal: signal as AbortSignal } : {}),
      })
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err
      throw new PublishError('provider-error', `Cloudflare is not reachable: ${(err as Error).message}`, { cause: err })
    }
    const env = (await res.json().catch(() => null)) as Envelope<T> | null
    if (res.ok && env?.success) return env
    const why = env?.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`
    if (res.status === 401 || res.status === 403)
      throw new PublishError('credentials-rejected', `Cloudflare refused the API token: ${why}`)
    throw new PublishError('provider-error', `Cloudflare: ${why}`)
  }

  const zoneId = async (zone: string, signal?: Cancellable): Promise<string> => {
    const known = ids.get(zone)
    if (known) return known
    const found = (await call<{ id: string; name: string }[]>('GET', `/zones?name=${encodeURIComponent(zone)}`, signal))
      .result[0]
    if (!found)
      throw new PublishError(
        'zone-not-reachable',
        `The API token cannot see the zone ${zone}: give it Zone · DNS · Edit on ${zone}`,
      )
    ids.set(zone, found.id)
    return found.id
  }

  const records = async (zone: string, signal?: Cancellable, filter = ''): Promise<CfRecord[]> => {
    const id = await zoneId(zone, signal)
    const out: CfRecord[] = []
    for (let page = 1; ; page++) {
      const env = await call<CfRecord[]>(
        'GET',
        `/zones/${id}/dns_records?per_page=${PER_PAGE}&page=${page}${filter}`,
        signal,
      )
      out.push(...env.result)
      if (out.length > MAX_ZONE_RECORDS)
        throw new PublishError('provider-error', `${zone} has more than ${MAX_ZONE_RECORDS} records`)
      if (page >= (env.result_info?.total_pages ?? 1)) return out
    }
  }

  const ofSet = (zone: string, set: RecordSet, signal?: Cancellable) =>
    records(zone, signal, `&type=${set.type}&name=${encodeURIComponent(lower(set.name))}`)

  return {
    async verify(zone, signal) {
      const id = await zoneId(zone, signal)
      await call('GET', `/zones/${id}/dns_records?per_page=5`, signal)
    },
    async list(zone, signal) {
      const sets = new Map<string, { name: string; type: string; ttl: number; values: string[]; proxied: boolean }>()
      for (const r of await records(zone, signal)) {
        const k = `${lower(r.name)} ${r.type}`
        const set = sets.get(k) ?? { name: lower(r.name), type: r.type, ttl: r.ttl, values: [], proxied: false }
        set.values.push(presentation(r))
        set.proxied ||= r.proxied === true
        sets.set(k, set)
      }
      return [...sets.values()].map(({ proxied, ...s }) => (proxied ? { ...s, proxied } : s))
    },
    async upsert(zone, set, signal) {
      const id = await zoneId(zone, signal)
      const current = await ofSet(zone, set, signal)
      const want = new Set(set.values)
      for (const r of current) {
        if (!want.has(presentation(r))) await call('DELETE', `/zones/${id}/dns_records/${r.id}`, signal)
        else if (r.proxied) await call('PATCH', `/zones/${id}/dns_records/${r.id}`, signal, { proxied: false })
      }
      const have = new Set(current.map(presentation))
      for (const v of set.values)
        if (!have.has(v)) await call('POST', `/zones/${id}/dns_records`, signal, bodyOf(set, v))
    },
    async delete(zone, set, signal) {
      const id = await zoneId(zone, signal)
      const drop = new Set(set.values)
      for (const r of await ofSet(zone, set, signal))
        if (drop.has(presentation(r))) await call('DELETE', `/zones/${id}/dns_records/${r.id}`, signal)
    },
    close: () => {},
  }
}
