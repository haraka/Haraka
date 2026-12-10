export interface RawStats {
  msgs: number
  bytes: number
  sessions: number
  errors: number
  errText: Record<string, number>
  badReply: Record<string, number>
  txLat: number[]
  connLat: number[]
  bannerLat: number[]
  sessLat: number[]
  tlsLat: number[]
  elapsed: number
}

const counters = ['msgs', 'bytes', 'sessions', 'errors'] as const
const latencies = ['txLat', 'connLat', 'bannerLat', 'sessLat', 'tlsLat'] as const
const tallies = ['errText', 'badReply'] as const

export function newStats(): RawStats {
  return {
    msgs: 0,
    bytes: 0,
    sessions: 0,
    errors: 0,
    errText: {},
    badReply: {},
    txLat: [],
    connLat: [],
    bannerLat: [],
    sessLat: [],
    tlsLat: [],
    elapsed: 0,
  }
}

export const count = (tally: Record<string, number>, key: string) => {
  tally[key] = (tally[key] ?? 0) + 1
}

export function mergeStats(parts: RawStats[]): RawStats {
  const all = newStats()
  for (const r of parts) {
    for (const k of counters) all[k] += r[k]
    for (const k of latencies) for (const v of r[k]) all[k].push(v)
    for (const k of tallies) for (const [a, b] of Object.entries(r[k])) all[k][a] = (all[k][a] ?? 0) + b
    all.elapsed = Math.max(all.elapsed, r.elapsed)
  }
  return all
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null
  const sorted = Float64Array.from(values).sort()
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] as number
}

export interface LatencySummary {
  n: number
  p50: number | null
  p90: number | null
  p99: number | null
  max: number | null
}

const latency = (a: number[]): LatencySummary => ({
  n: a.length,
  p50: percentile(a, 50),
  p90: percentile(a, 90),
  p99: percentile(a, 99),
  max: percentile(a, 100),
})

export function summarise(all: RawStats) {
  const per = (n: number) => (all.elapsed > 0 ? n / all.elapsed : 0)
  return {
    elapsed_s: all.elapsed,
    msgs: all.msgs,
    sessions: all.sessions,
    errors: all.errors,
    errText: all.errText,
    badReply: all.badReply,
    msgs_per_s: per(all.msgs),
    sessions_per_s: per(all.sessions),
    MB_per_s: per(all.bytes) / 1e6,
    tx_ms: latency(all.txLat),
    conn_ready_ms: latency(all.connLat),
    banner_ms: latency(all.bannerLat),
    session_ms: latency(all.sessLat),
    tls_ms: latency(all.tlsLat),
  }
}

export type LoadSummary = ReturnType<typeof summarise>
