/** One sample of the Prometheus text exposition format (0.0.4). */
export interface Sample {
  readonly name: string
  readonly labels: Readonly<Record<string, string>>
  readonly value: number
}

export interface MetricFamily {
  readonly name: string
  readonly help: string
  readonly type: string
  readonly samples: readonly Sample[]
}

const SAMPLE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+(\S+)(?:\s+\S+)?$/
const LABEL = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"\s*,?\s*/g

function unescapeLabel(v: string): string {
  return v.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c))
}

function number(v: string): number {
  if (v === '+Inf') return Number.POSITIVE_INFINITY
  if (v === '-Inf') return Number.NEGATIVE_INFINITY
  return Number(v)
}

/** Parses the text format; unreadable lines are skipped. Histogram `_bucket/_sum/_count` samples join their family. */
export function parsePrometheus(text: string): MetricFamily[] {
  const families = new Map<string, { name: string; help: string; type: string; samples: Sample[] }>()
  const family = (name: string) => {
    let f = families.get(name)
    if (f === undefined) {
      f = { name, help: '', type: 'untyped', samples: [] }
      families.set(name, f)
    }
    return f
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    const meta = /^#\s+(HELP|TYPE)\s+(\S+)\s*(.*)$/.exec(line)
    if (meta) {
      const f = family(meta[2] as string)
      if (meta[1] === 'HELP') f.help = unescapeLabel(meta[3] as string)
      else f.type = meta[3] as string
      continue
    }
    if (line.startsWith('#')) continue
    const m = SAMPLE.exec(line)
    if (!m) continue
    const name = m[1] as string
    const labels: Record<string, string> = {}
    for (const l of (m[2] ?? '').matchAll(LABEL)) labels[l[1] as string] = unescapeLabel(l[2] as string)
    const base =
      /_(bucket|sum|count)$/.test(name) && families.get(name.replace(/_(bucket|sum|count)$/, ''))?.type === 'histogram'
    family(base ? name.replace(/_(bucket|sum|count)$/, '') : name).samples.push({
      name,
      labels,
      value: number(m[3] as string),
    })
  }
  return [...families.values()]
}

export interface MetricsSummary {
  readonly sessionsTotal: number | null
  readonly sessionsActive: number | null
  /** Transactions by outcome (`queued` = messages accepted). */
  readonly transactions: Readonly<Record<string, number>>
  readonly messagesIn: number | null
  /** 5xx and 4xx decisions. */
  readonly rejected: number | null
  readonly tempfailed: number | null
  readonly pluginErrors: number | null
}

const sum = (samples: readonly Sample[] | undefined, keep: (s: Sample) => boolean = () => true): number | null =>
  samples === undefined ? null : samples.filter(keep).reduce((n, s) => n + s.value, 0)

/** The dashboard numbers; null where the server does not export the metric. */
export function summarize(families: readonly MetricFamily[]): MetricsSummary {
  const by = new Map(families.map((f) => [f.name, f.samples]))
  const transactions: Record<string, number> = {}
  for (const s of by.get('haraka_transactions_total') ?? [])
    transactions[s.labels.outcome ?? ''] = (transactions[s.labels.outcome ?? ''] ?? 0) + s.value
  const decisions = by.get('haraka_decisions_total')
  return {
    sessionsTotal: sum(by.get('haraka_sessions_total')),
    sessionsActive: sum(by.get('haraka_sessions_active')),
    transactions,
    messagesIn: by.has('haraka_transactions_total') ? (transactions.queued ?? 0) : null,
    rejected: sum(decisions, (s) => (s.labels.code ?? '').startsWith('5')),
    tempfailed: sum(decisions, (s) => (s.labels.code ?? '').startsWith('4')),
    pluginErrors: sum(by.get('haraka_plugin_errors_total')),
  }
}
