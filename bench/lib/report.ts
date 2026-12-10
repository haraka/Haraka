export interface ScenarioMetrics {
  msgs_per_s?: number
  cpu_ms_per_msg?: number
  p99_ms?: number
  rss_per_conn_kb?: number
}

export interface ScenarioResult {
  scenario: string
  target: string
  unavailable?: string
  error?: string
  metrics?: ScenarioMetrics
  load?: unknown
  server?: unknown
  loadavg_1m?: number
}

export interface RunResult {
  started: string
  machine: Record<string, unknown>
  results: ScenarioResult[]
}

/** true when a larger value is better */
const higherIsBetter: Record<keyof ScenarioMetrics, boolean> = {
  msgs_per_s: true,
  cpu_ms_per_msg: false,
  p99_ms: false,
  rss_per_conn_kb: false,
}

export const metricNames = Object.keys(higherIsBetter) as (keyof ScenarioMetrics)[]

/** oriented so that >= 1.0 always means v4 is at least as good as v3 (05 §8.4 item 3) */
export function ratio(metric: keyof ScenarioMetrics, v4: number, v3: number): number {
  return higherIsBetter[metric] ? v4 / v3 : v3 / v4
}

export interface RatioRow {
  scenario: string
  metric: keyof ScenarioMetrics
  v3: number
  v4: number
  ratio: number
}

const find = (run: RunResult, target: string, scenario: string) =>
  run.results.find((r) => r.target === target && r.scenario === scenario && r.metrics)?.metrics

export function ratios(run: RunResult): RatioRow[] {
  const rows: RatioRow[] = []
  for (const scenario of new Set(run.results.map((r) => r.scenario))) {
    const v3 = find(run, 'v3', scenario)
    const v4 = find(run, 'v4', scenario)
    if (!v3 || !v4) continue
    for (const metric of metricNames) {
      const a = v4[metric]
      const b = v3[metric]
      if (a === undefined || b === undefined || a <= 0 || b <= 0) continue
      rows.push({ scenario, metric, v3: b, v4: a, ratio: ratio(metric, a, b) })
    }
  }
  return rows
}

const median = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2
}

export interface Regression {
  scenario: string
  metric: keyof ScenarioMetrics
  current: number
  baseline: number
  change: number
}

/** CPU ms/msg and RSS/conn of the target may not grow more than `tolerance` over the median of earlier runs */
export function regressions(current: RunResult, previous: RunResult[], target = 'v4', tolerance = 0.05): Regression[] {
  const out: Regression[] = []
  for (const r of current.results) {
    if (r.target !== target || !r.metrics) continue
    for (const metric of ['cpu_ms_per_msg', 'rss_per_conn_kb'] as const) {
      const now = r.metrics[metric]
      const before = previous
        .map((p) => find(p, target, r.scenario)?.[metric])
        .filter((v): v is number => v !== undefined)
      if (now === undefined || !before.length) continue
      const baseline = median(before)
      const change = now / baseline - 1
      if (change > tolerance) out.push({ scenario: r.scenario, metric, current: now, baseline, change })
    }
  }
  return out
}

const num = (v: number | undefined) => (v === undefined ? '-' : v >= 100 ? v.toFixed(0) : v.toFixed(3))

export function formatRun(run: RunResult): string {
  const lines = [`benchmark ${run.started}  ${JSON.stringify(run.machine)}`]
  lines.push(
    `${'scenario'.padEnd(22)} ${'target'.padEnd(6)} ${'msg/s'.padStart(9)} ${'cpu ms/msg'.padStart(10)} ${'p99 ms'.padStart(8)} ${'KB/conn'.padStart(8)} load`,
  )
  for (const r of run.results) {
    const head = `${r.scenario.padEnd(22)} ${r.target.padEnd(6)}`
    if (!r.metrics) {
      lines.push(`${head} ${r.unavailable ? `skipped: ${r.unavailable}` : `ERROR: ${r.error}`}`)
      continue
    }
    const m = r.metrics
    lines.push(
      `${head} ${num(m.msgs_per_s).padStart(9)} ${num(m.cpu_ms_per_msg).padStart(10)} ${num(m.p99_ms).padStart(8)} ${num(m.rss_per_conn_kb).padStart(8)} ${r.loadavg_1m?.toFixed(1) ?? '-'}`,
    )
  }
  const rows = ratios(run)
  lines.push(rows.length ? 'v4/v3 ratios (>= 1.0: v4 at least as good)' : 'v4/v3 ratios: none (needs both targets)')
  for (const row of rows) lines.push(`  ${row.scenario.padEnd(22)} ${row.metric.padEnd(16)} ${row.ratio.toFixed(3)}`)
  return lines.join('\n')
}

export interface Verdict {
  ok: boolean
  reasons: string[]
}

export function verdict(run: RunResult, previous: RunResult[]): Verdict {
  const reasons = [
    ...run.results.filter((r) => r.error).map((r) => `${r.target} ${r.scenario} failed: ${r.error}`),
    ...ratios(run)
      .filter((r) => r.ratio < 1)
      .map((r) => `${r.scenario} ${r.metric}: v4/v3 ratio ${r.ratio.toFixed(3)} < 1.0`),
    ...regressions(run, previous).map(
      (r) => `${r.scenario} ${r.metric}: ${(r.change * 100).toFixed(1)}% above the median of earlier runs`,
    ),
  ]
  return { ok: reasons.length === 0, reasons }
}
