import { BOUNCE_CATEGORIES, type BounceCategory } from '#core'
import { domainToASCII } from 'node:url'
import type { RE2JS } from 're2js'
import { parseRate, parseSpan, type Rate } from './rate.ts'
import { compileRegex, int, known, list, type Obj, obj, ShapingError, str, wrap } from './rules-doc.ts'

export { compileRegex, ShapingError } from './rules-doc.ts'

/**
 * Traffic shaping rules: per-site limits, egress sources and pools, and automation rules that turn live replies into
 * temporary overrides. A rules document is versioned YAML or JSON; the shipped baseline (data/shaping.yaml) comes
 * first, then config/shaping.json, then config/shaping.yaml, each merged over the one before (`mergeLayers`).
 *
 * Every regex is compiled with re2js, which matches in linear time: a rule file may come from anyone (the community,
 * an import), and a backtracking pattern on a remote server's reply text must never stall a worker.
 */

export const SHAPING_VERSION = 1

/** Limits on one egress path, (source, site). Unset: no limit from shaping. */
export interface Limits {
  /** Connections from one source to the site. */
  readonly maxConnections?: number
  /** Connections from all sources together to the site. */
  readonly maxSiteConnections?: number
  readonly maxConnectionRate?: Rate
  readonly maxMessageRate?: Rate
  readonly maxDeliveriesPerConnection?: number
}

export type AutomationAction = 'throttle' | 'suspend' | 'suspend_site' | 'suspend_source'

export interface AutomationRule {
  /** `<scope>/<index>`: `default/0`, `site:google/1`, `domain:comcast.net/0`. */
  readonly id: string
  /** Regexes on the reply text, any one of which matches; empty: any text. */
  readonly match: readonly RE2JS[]
  /** Bounce categories (`haraka/outbound` bounce rule packs), any one of which matches; empty: any. */
  readonly categories: readonly BounceCategory[]
  readonly action: AutomationAction
  /** Matches within `windowMs` that fire the rule. */
  readonly threshold: number
  readonly windowMs: number
  readonly durationMs: number
  /** `throttle`: the limits the override sets on the path. */
  readonly set: Limits
}

export interface Policy {
  readonly limits: Limits
  /** Limits for one named source, over `limits`. */
  readonly sources: ReadonlyMap<string, Limits>
  readonly automation: readonly AutomationRule[]
}

export interface SiteRule extends Policy {
  readonly name: string
  readonly mxSuffix: readonly string[]
  readonly mx: readonly RE2JS[]
}

export interface DomainRule extends Policy {
  readonly name: string
  /** True: the rule applies to the site the domain's MX hosts belong to; false: the domain is a site of its own. */
  readonly rollup: boolean
}

export interface WarmupStep {
  /** Day 1 is the source's start date. */
  readonly day: number
  readonly perHour: number | null
  readonly perDay: number | null
}

export interface EgressSource {
  readonly name: string
  /** Local address connections are made from; null: the system's choice. */
  readonly address: string | null
  /** EHLO name for this address (its PTR); null: `outbound.ini me`. */
  readonly ehlo: string | null
  readonly enabled: boolean
  readonly warmup: { readonly start: number; readonly steps: readonly WarmupStep[] } | null
}

export interface PoolMember {
  readonly source: string
  readonly weight: number
}

export interface PoolSelection {
  /** A header naming the pool, read for mail from authenticated senders only. */
  readonly header: string | null
  readonly campaigns: ReadonlyMap<string, string>
  readonly tenants: ReadonlyMap<string, string>
  readonly senderDomains: ReadonlyMap<string, string>
  readonly domains: ReadonlyMap<string, string>
  readonly default: string
}

export interface Shaping {
  readonly default: Policy
  readonly sites: readonly SiteRule[]
  readonly domains: ReadonlyMap<string, DomainRule>
  readonly sources: ReadonlyMap<string, EgressSource>
  readonly pools: ReadonlyMap<string, readonly PoolMember[]>
  readonly poolSelection: PoolSelection
}

/** The name of the implicit source and pool when the rules define none. */
export const DEFAULT_SOURCE = 'default'

const LIMIT_KEYS = [
  'max_connections',
  'max_site_connections',
  'max_connection_rate',
  'max_message_rate',
  'max_deliveries_per_connection',
] as const

/** The limits keys of a mapping, as in a rules file (`max_message_rate: 100/m`); other keys are ignored. */
export function parseLimits(o: Obj, path: readonly string[]): Limits {
  const at = (k: string) => [...path, k]
  return {
    ...(o.max_connections != null && { maxConnections: int(o.max_connections, at('max_connections'), 1) }),
    ...(o.max_site_connections != null && {
      maxSiteConnections: int(o.max_site_connections, at('max_site_connections'), 1),
    }),
    ...(o.max_connection_rate != null && {
      maxConnectionRate: wrap(at('max_connection_rate'), () => parseRate(String(o.max_connection_rate))),
    }),
    ...(o.max_message_rate != null && {
      maxMessageRate: wrap(at('max_message_rate'), () => parseRate(String(o.max_message_rate))),
    }),
    ...(o.max_deliveries_per_connection != null && {
      maxDeliveriesPerConnection: int(o.max_deliveries_per_connection, at('max_deliveries_per_connection'), 1),
    }),
  }
}

export const ACTIONS: readonly AutomationAction[] = ['throttle', 'suspend', 'suspend_site', 'suspend_source']

function rule(v: unknown, scope: string, i: number, path: readonly string[]): AutomationRule {
  const o = obj(v, path)
  known(o, ['match', 'category', 'action', 'threshold', 'window', 'duration', ...LIMIT_KEYS], path)
  const at = (k: string) => [...path, k]
  const match = list(o.match).map((m, j) => compileRegex(str(m, [...at('match'), String(j)]), at('match')))
  const categories = list(o.category).map((c, j) => {
    if (typeof c !== 'string' || !Object.hasOwn(BOUNCE_CATEGORIES, c))
      throw new ShapingError(
        [...at('category'), String(j)],
        `expected one of ${Object.keys(BOUNCE_CATEGORIES).join(', ')}`,
      )
    return c as BounceCategory
  })
  if (match.length === 0 && categories.length === 0) throw new ShapingError(path, 'expected match or category')
  const action = o.action as AutomationAction
  if (!ACTIONS.includes(action)) throw new ShapingError(at('action'), `expected one of ${ACTIONS.join(', ')}`)
  const set = parseLimits(o, path)
  if (action === 'throttle' && Object.keys(set).length === 0)
    throw new ShapingError(path, 'a throttle sets at least one limit')
  if (action !== 'throttle' && Object.keys(set).length > 0)
    throw new ShapingError(path, `limits apply to throttle only, not ${action}`)
  const span = (k: string, dflt?: string) =>
    wrap(at(k), () => {
      const ms = parseSpan((o[k] ?? dflt) as string)
      if (!(ms > 0)) throw new Error('expected a positive duration')
      return ms
    })
  if (o.duration === undefined) throw new ShapingError(at('duration'), 'required')
  return {
    id: `${scope}/${i}`,
    match,
    categories,
    action,
    threshold: o.threshold === undefined ? 1 : int(o.threshold, at('threshold'), 1),
    windowMs: span('window', '1h'),
    durationMs: span('duration'),
    set,
  }
}

/** A validated rules document, still raw: layers merge as data, then compile once (`compileShaping`). */
export type ShapingLayer = Obj

const ENTRY_KEYS = [...LIMIT_KEYS, 'sources', 'automation']
const SITE_KEYS = [...ENTRY_KEYS, 'mx_suffix', 'mx', 'replace_base']
const DOMAIN_KEYS = [...ENTRY_KEYS, 'mx_rollup', 'replace_base']
const TOP_KEYS = ['version', 'default', 'sites', 'domains', 'sources', 'pools', 'pool_selection']

const NAME = /^[a-z0-9][a-z0-9_.-]*$/i

function policy(v: unknown, scope: string, path: readonly string[], keys: readonly string[]): Policy {
  const o = obj(v, path)
  known(o, keys, path)
  const sources = new Map<string, Limits>()
  for (const [name, s] of Object.entries(obj(o.sources, [...path, 'sources']))) {
    const sp = [...path, 'sources', name]
    const so = obj(s, sp)
    known(so, LIMIT_KEYS, sp)
    sources.set(name, parseLimits(so, sp))
  }
  return {
    limits: parseLimits(o, path),
    sources,
    automation: list(o.automation).map((r, i) => rule(r, scope, i, [...path, 'automation', String(i)])),
  }
}

/** The epoch ms of a `YYYY-MM-DD` (UTC) date. */
function day(v: unknown, path: readonly string[]): number {
  const text = v instanceof Date ? v.toISOString().slice(0, 10) : str(v, path)
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text) ? Date.parse(`${text}T00:00:00Z`) : Number.NaN
  if (Number.isNaN(ms)) throw new ShapingError(path, 'expected a date YYYY-MM-DD')
  return ms
}

/** RFC 6531 §3.7.1: a client names itself in EHLO with LDH labels or A-labels. */
function helloName(name: string, path: readonly string[]): string {
  if (!/\P{ASCII}/u.test(name)) return name
  const ascii = domainToASCII(name)
  if (ascii === '') throw new ShapingError(path, 'expected a host name')
  return ascii
}

function source(name: string, v: unknown, path: readonly string[]): EgressSource {
  const o = obj(v, path)
  known(o, ['address', 'ehlo', 'enabled', 'warmup'], path)
  const at = (k: string) => [...path, k]
  let warmup: EgressSource['warmup'] = null
  if (o.warmup != null) {
    const w = obj(o.warmup, at('warmup'))
    known(w, ['start', 'schedule'], at('warmup'))
    const steps = list(w.schedule).map((s, i): WarmupStep => {
      const sp = [...at('warmup'), 'schedule', String(i)]
      const so = obj(s, sp)
      known(so, ['day', 'per_hour', 'per_day'], sp)
      return {
        day: int(so.day, [...sp, 'day'], 1),
        perHour: so.per_hour == null ? null : int(so.per_hour, [...sp, 'per_hour'], 1),
        perDay: so.per_day == null ? null : int(so.per_day, [...sp, 'per_day'], 1),
      }
    })
    warmup = { start: day(w.start, [...at('warmup'), 'start']), steps: steps.toSorted((a, b) => a.day - b.day) }
  }
  if (o.enabled != null && typeof o.enabled !== 'boolean') throw new ShapingError(at('enabled'), 'expected a boolean')
  return {
    name,
    address: o.address == null ? null : str(o.address, at('address')),
    ehlo: o.ehlo == null ? null : helloName(str(o.ehlo, at('ehlo')), at('ehlo')),
    enabled: o.enabled !== false,
    warmup,
  }
}

function names(o: Obj, path: readonly string[]): void {
  for (const k of Object.keys(o)) if (!NAME.test(k)) throw new ShapingError([...path, k], 'bad name')
}

/**
 * Checks one rules document (a layer) on its own and returns it unchanged. A document must say `version: 1`; an
 * absent or empty file is an empty layer.
 */
export function validateLayer(v: unknown): ShapingLayer {
  const o = obj(v, [])
  if (Object.keys(o).length === 0) return o
  known(o, TOP_KEYS, [])
  if (o.version !== SHAPING_VERSION) throw new ShapingError(['version'], `expected ${SHAPING_VERSION}`)
  policy(o.default, 'default', ['default'], ENTRY_KEYS)
  const sites = obj(o.sites, ['sites'])
  names(sites, ['sites'])
  for (const [name, s] of Object.entries(sites)) siteRule(name, s, ['sites', name])
  const domains = obj(o.domains, ['domains'])
  for (const [name, d] of Object.entries(domains)) domainRule(name, d, ['domains', name])
  const sources = obj(o.sources, ['sources'])
  names(sources, ['sources'])
  for (const [name, s] of Object.entries(sources)) source(name, s, ['sources', name])
  const pools = obj(o.pools, ['pools'])
  names(pools, ['pools'])
  for (const [name, p] of Object.entries(pools)) members(p, ['pools', name])
  selection(o.pool_selection, ['pool_selection'])
  return o
}

function siteRule(name: string, v: unknown, path: readonly string[]): SiteRule {
  const o = obj(v, path)
  const mxSuffix = list(o.mx_suffix).map((s, i) => str(s, [...path, 'mx_suffix', String(i)]).toLowerCase())
  const mx = list(o.mx).map((s, i) => compileRegex(str(s, [...path, 'mx', String(i)]), [...path, 'mx', String(i)]))
  return { name, mxSuffix, mx, ...policy(o, `site:${name}`, path, SITE_KEYS) }
}

function domainRule(name: string, v: unknown, path: readonly string[]): DomainRule {
  const o = obj(v, path)
  if (o.mx_rollup != null && typeof o.mx_rollup !== 'boolean')
    throw new ShapingError([...path, 'mx_rollup'], 'expected a boolean')
  return { name: name.toLowerCase(), rollup: o.mx_rollup !== false, ...policy(o, `domain:${name}`, path, DOMAIN_KEYS) }
}

function members(v: unknown, path: readonly string[]): PoolMember[] {
  return list(v).map((m, i) => {
    const mp = [...path, String(i)]
    if (typeof m === 'string') return { source: m, weight: 1 }
    const o = obj(m, mp)
    known(o, ['source', 'weight'], mp)
    return {
      source: str(o.source, [...mp, 'source']),
      weight: o.weight == null ? 1 : int(o.weight, [...mp, 'weight'], 1),
    }
  })
}

function stringMap(v: unknown, path: readonly string[], lower = false): Map<string, string> {
  return new Map(
    Object.entries(obj(v, path)).map(([k, p]) => [lower ? k.toLowerCase() : k, str(p, [...path, k])] as const),
  )
}

function selection(v: unknown, path: readonly string[]): PoolSelection {
  const o = obj(v, path)
  known(o, ['header', 'campaigns', 'tenants', 'sender_domains', 'domains', 'default'], path)
  return {
    header: o.header == null ? null : str(o.header, [...path, 'header']),
    campaigns: stringMap(o.campaigns, [...path, 'campaigns']),
    tenants: stringMap(o.tenants, [...path, 'tenants']),
    senderDomains: stringMap(o.sender_domains, [...path, 'sender_domains'], true),
    domains: stringMap(o.domains, [...path, 'domains'], true),
    default: o.default == null ? DEFAULT_SOURCE : str(o.default, [...path, 'default']),
  }
}

/** Limits key by key; sources by name, key by key; automation appended. */
function mergeEntry(base: Obj | undefined, over: Obj): Obj {
  if (base === undefined || over.replace_base === true) return over
  const sources: Record<string, unknown> = { ...obj(base.sources, []) }
  for (const [k, v] of Object.entries(obj(over.sources, []))) sources[k] = { ...obj(sources[k], []), ...obj(v, []) }
  return {
    ...base,
    ...over,
    sources,
    automation: [...list(base.automation), ...list(over.automation)],
  }
}

function mergeNamed(base: unknown, over: unknown): Record<string, Obj> {
  const out: Record<string, Obj> = { ...(obj(base, []) as Record<string, Obj>) }
  for (const [k, v] of Object.entries(obj(over, []))) out[k] = mergeEntry(out[k], obj(v, []))
  return out
}

/**
 * Layers in order, each over the ones before: `default`, `sites` and `domains` entries merge key by key with their
 * automation rules appended (`replace_base: true` drops the earlier entry); `sources` and `pools` entries replace
 * earlier ones of the same name; `pool_selection` merges key by key.
 */
export function mergeLayers(layers: readonly ShapingLayer[]): ShapingLayer {
  let out: Record<string, unknown> = { version: SHAPING_VERSION }
  for (const l of layers) {
    const sel = obj(out.pool_selection, [])
    const over = obj(l.pool_selection, [])
    out = {
      version: SHAPING_VERSION,
      default: mergeEntry(obj(out.default, []), obj(l.default, [])),
      sites: mergeNamed(out.sites, l.sites),
      domains: mergeNamed(out.domains, l.domains),
      sources: { ...obj(out.sources, []), ...obj(l.sources, []) },
      pools: { ...obj(out.pools, []), ...obj(l.pools, []) },
      pool_selection: {
        ...sel,
        ...over,
        ...(['campaigns', 'tenants', 'sender_domains', 'domains'] as const).reduce(
          (acc, k) => Object.assign(acc, { [k]: { ...obj(sel[k], []), ...obj(over[k], []) } }),
          {},
        ),
      },
    }
  }
  return out
}

/** Merges and compiles the layers; references between sources, pools and the selection are checked here. */
export function compileShaping(layers: readonly ShapingLayer[]): Shaping {
  const m = mergeLayers(layers.map(validateLayer))
  const sources = new Map(
    Object.entries(obj(m.sources, [])).map(([n, s]) => [n, source(n, s, ['sources', n])] as const),
  )
  if (sources.size === 0)
    sources.set(DEFAULT_SOURCE, { name: DEFAULT_SOURCE, address: null, ehlo: null, enabled: true, warmup: null })
  const pools = new Map(Object.entries(obj(m.pools, [])).map(([n, p]) => [n, members(p, ['pools', n])] as const))
  if (!pools.has(DEFAULT_SOURCE))
    pools.set(
      DEFAULT_SOURCE,
      [...sources.keys()].map((s) => ({ source: s, weight: 1 })),
    )
  for (const [n, ms] of pools) {
    for (const [i, mem] of ms.entries())
      if (!sources.has(mem.source)) throw new ShapingError(['pools', n, String(i)], `no source '${mem.source}'`)
  }
  const poolSelection = selection(m.pool_selection, ['pool_selection'])
  const refs: [string[], string][] = [
    [['pool_selection', 'default'], poolSelection.default],
    ...[...poolSelection.campaigns].map(([k, p]): [string[], string] => [['pool_selection', 'campaigns', k], p]),
    ...[...poolSelection.tenants].map(([k, p]): [string[], string] => [['pool_selection', 'tenants', k], p]),
    ...[...poolSelection.senderDomains].map(([k, p]): [string[], string] => [
      ['pool_selection', 'sender_domains', k],
      p,
    ]),
    ...[...poolSelection.domains].map(([k, p]): [string[], string] => [['pool_selection', 'domains', k], p]),
  ]
  for (const [path, p] of refs) if (!pools.has(p)) throw new ShapingError(path, `no pool '${p}'`)
  return {
    default: policy(m.default, 'default', ['default'], ENTRY_KEYS),
    sites: Object.entries(obj(m.sites, [])).map(([n, s]) => siteRule(n, s, ['sites', n])),
    domains: new Map(
      Object.entries(obj(m.domains, [])).map(([n, d]) => [n.toLowerCase(), domainRule(n, d, ['domains', n])] as const),
    ),
    sources,
    pools,
    poolSelection,
  }
}

/** True when `host` is one of the provider site's MX hosts by its rule. */
export function isSiteMx(site: SiteRule, host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return site.mxSuffix.some((s) => h.endsWith(s)) || site.mx.some((re) => re.test(h))
}

/** The provider site whose MX rule matches one of `mxHosts`, else null. */
export function siteForMx(shaping: Shaping, mxHosts: readonly string[]): SiteRule | null {
  for (const site of shaping.sites) if (mxHosts.some((host) => isSiteMx(site, host))) return site
  return null
}

/** Layer `over` on `base`, key by key. */
export const overLimits = (base: Limits, over: Limits | undefined): Limits => (over ? { ...base, ...over } : base)

/** The limits of one path: the defaults, then the site's (or domain's) policy, each with its per-source entry. */
export function pathLimits(shaping: Shaping, policy: Policy | null, sourceName: string): Limits {
  let l = overLimits(shaping.default.limits, shaping.default.sources.get(sourceName))
  if (policy) l = overLimits(overLimits(l, policy.limits), policy.sources.get(sourceName))
  return l
}

/** The automation rules that watch a site: its own, then the defaults. */
export const siteAutomation = (shaping: Shaping, policy: Policy | null): readonly AutomationRule[] =>
  policy ? [...policy.automation, ...shaping.default.automation] : shaping.default.automation

/** The text automation rules match: `<code> <enhanced> <text>`, as the remote server sent it. */
export const replyText = (r: { code: number; enhanced?: string; lines: readonly string[] }): string =>
  `${r.code}${r.enhanced ? ` ${r.enhanced}` : ''} ${r.lines.join(' ')}`

/** The first rule whose conditions all hold: one of its regexes matches `text`, one of its categories is `category`. */
export function matchRule(
  rules: readonly AutomationRule[],
  text: string,
  category?: BounceCategory,
): AutomationRule | null {
  for (const r of rules) {
    if (r.categories.length && !(category && r.categories.includes(category))) continue
    if (r.match.length && !r.match.some((re) => re.test(text))) continue
    return r
  }
  return null
}
