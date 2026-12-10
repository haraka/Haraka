import fs from 'node:fs'
import { parseArgs } from 'node:util'
import { formatSummary, machineInfo, type Sample, summarise } from '../suite.ts'
import type { InjectResult } from './inject.ts'
import type { IspStats, Second } from './isp.ts'
import { type Scenario, scenario } from './profile.ts'

/** Recipients a site was offered in each second of `series`: accepted, refused and deferred. */
const offered = (s: Second) => s[1] + s[2] + s[3]

const median = (xs: readonly number[]) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) / 2)] as number
const pct = (xs: readonly number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length ? (s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] as number) : 0
}

/** The full seconds of a site's sending: its first and last second are partial and left out. */
export function busySeconds(series: readonly Second[]): Second[] {
  return series.filter((s) => offered(s) > 0).slice(1, -1)
}

export interface CampaignMetrics {
  injected: number
  inject_msgs_per_s: number
  delivered: number
  drain_s: number
  delivered_msgs_per_s: number
  refused_421: number
  deferred_451: number
  duplicates: number
  /** The highest and the 95th percentile one-second rate offered to a site, over the configured rate (shaped only). */
  rate_max_ratio?: number
  rate_p95_ratio?: number
  /** Most connections open to a site at once, over the configured limit. */
  conn_peak_ratio: number
  /** What `exactlyOnce` found wrong; empty when every recipient arrived exactly once. */
  problems: string[]
}

const duplicates = (stats: IspStats) => Object.values(stats.sites).reduce((n, x) => n + x.duplicates, 0)

/**
 * Every recipient of the campaign was queued and arrived exactly once. The ISP sees only the campaign's recipients
 * (warm-up and probes use other ones), so equal counts of distinct deliveries and of queued recipients, all of the
 * campaign queued, mean the two sets are the same.
 */
export function exactlyOnce(stats: IspStats, inject: Pick<InjectResult, 'recipients' | 'queued'>): string[] {
  const problems: string[] = []
  const dup = duplicates(stats)
  const distinct = stats.count - dup
  if (inject.queued !== inject.recipients)
    problems.push(`${inject.recipients - inject.queued} of ${inject.recipients} recipients not queued`)
  if (dup) problems.push(`${dup} deliveries of recipients that had already arrived`)
  if (distinct !== inject.queued) problems.push(`${distinct} recipients arrived, ${inject.queued} were queued`)
  return problems
}

/** A campaign run: from the start of injection to the last recipient the ISP accepted. */
export function campaign(
  stats: IspStats,
  s: Scenario,
  inject: Pick<InjectResult, 'recipients' | 'queued' | 'start' | 'per_s'>,
): CampaignMetrics {
  const sites = s.sites.map((n) => stats.sites[n]).filter((x) => x !== undefined)
  const drain = stats.last === null ? 0 : (stats.last - inject.start) / 1000
  const rateOf = (f: (xs: number[]) => number) =>
    Math.max(...sites.map((x) => f(busySeconds(x.series).map(offered)))) / (s.rate as number)
  return {
    injected: inject.queued,
    inject_msgs_per_s: inject.per_s,
    delivered: stats.count,
    drain_s: drain,
    delivered_msgs_per_s: drain > 0 ? stats.count / drain : 0,
    refused_421: sites.reduce((n, x) => n + x.refusedRate + x.refusedConnections, 0),
    deferred_451: sites.reduce((n, x) => n + x.deferred, 0),
    duplicates: duplicates(stats),
    ...(s.rate && {
      rate_max_ratio: rateOf((xs) => Math.max(0, ...xs)),
      rate_p95_ratio: rateOf((xs) => pct(xs, 95)),
    }),
    conn_peak_ratio: Math.max(...sites.map((x) => x.peak)) / s.connections,
    problems: exactlyOnce(stats, inject),
  }
}

export interface ReactionMetrics {
  /** Accepted per second over the 10 s before the ISP throttled. */
  pre_msgs_per_s: number
  /** From the start of throttling until the offered rate stays within 110 % of the ISP's for 3 s. */
  reaction_s: number | null
  /** 421 replies from the start of throttling to the end of the run. */
  refused_421: number
  /** Accepted per second while the ISP throttled. */
  during_msgs_per_s: number
  /** From the end of throttling until a second's accepted count is back to 90 % of the rate before. */
  recovery_s: number | null
  duplicates: number
  /** The run ends before the campaign does, so only duplicates are checked. */
  problems: string[]
}

/** A reaction run: the ISP's first limit change (on the scenario's first site) starts the event, the second ends it. */
export function reaction(stats: IspStats, s: Scenario): ReactionMetrics {
  const site = stats.sites[s.sites[0] as string]
  const [start, end] = stats.changes
  const { event } = s
  if (!site || !start || !end || !event) throw new Error('reaction: no site or no event in the stats')
  const sec = (t: number) => Math.floor((t - stats.reset) / 1000)
  const t0 = sec(start.at)
  const t1 = sec(end.at)
  const at = new Map(site.series.map((x) => [x[0], x]))
  const get = (t: number) => at.get(t) ?? ([t, 0, 0, 0, 0] as Second)
  const pre = median(Array.from({ length: 10 }, (_, k) => get(t0 - 10 + k)[1]))
  let reacted: number | null = null
  for (let t = t0; t < t1 && reacted === null; t++) {
    if ([0, 1, 2].every((k) => offered(get(t + k)) <= event.rate * 1.1)) reacted = t - t0
  }
  let recovered: number | null = null
  const last = Math.max(t1, ...site.series.map((x) => x[0]))
  for (let t = t1; t <= last && recovered === null; t++) if (get(t)[1] >= 0.9 * pre) recovered = t - t1
  const during = Array.from({ length: t1 - t0 }, (_, k) => get(t0 + k)[1])
  const refused = site.series.filter((x) => x[0] >= t0).reduce((n, x) => n + x[2], 0)
  return {
    pre_msgs_per_s: pre,
    reaction_s: reacted,
    refused_421: refused,
    during_msgs_per_s: during.reduce((a, b) => a + b, 0) / Math.max(1, during.length),
    recovery_s: recovered,
    duplicates: duplicates(stats),
    problems: duplicates(stats) ? [`${duplicates(stats)} deliveries of recipients that had already arrived`] : [],
  }
}

/** bulk.sh's samples.jsonl as a summary like compare.sh's (median and min–max per server, scenario and metric). */
export function summary(jsonl: string): string {
  const samples: Sample[] = jsonl
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .map((x) => ({
      area: 'outbound' as const,
      scenario: x.row,
      target: x.server,
      rep: x.rep,
      metrics: x.metrics,
      error: x.error,
    }))
  return formatSummary(summarise(samples), samples, [machineInfo()]).replace('# Bench suite', '# Bulk outbound')
}

/**
 * `node bench/bulk/analyse.ts campaign <stats.json> <scenario> <inject.json>`, `reaction <stats.json> <scenario>`:
 * one JSON object of metrics, with `problems` when a recipient was lost or repeated. `summary <samples.jsonl>
 * <summary.md>`.
 */
export function main(argv: string[], out: { write(t: string): unknown } = process.stdout): void {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true })
  const [cmd, file, name, start] = positionals as [string, string, string, string]
  if (cmd === 'summary') {
    fs.writeFileSync(name, summary(fs.readFileSync(file, 'utf8')))
    return
  }
  const stats = JSON.parse(fs.readFileSync(file, 'utf8')) as IspStats
  if (cmd === 'campaign') {
    const inject = JSON.parse(fs.readFileSync(start, 'utf8')) as InjectResult
    out.write(`${JSON.stringify(campaign(stats, scenario(name), inject))}\n`)
  } else if (cmd === 'reaction') out.write(`${JSON.stringify(reaction(stats, scenario(name)))}\n`)
  else
    throw new Error(
      'usage: analyse.ts campaign|reaction <stats.json> <scenario> [inject-start-ms] | summary <in> <out>',
    )
}

if (import.meta.main) main(process.argv.slice(2))
