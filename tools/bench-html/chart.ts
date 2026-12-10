import { escapeHtml } from './markdown.ts'

/** A table cell: a number, or "median (min–max)". */
export interface Value {
  v: number
  lo?: number
  hi?: number
  text: string
}

const NUMBER = '\\d[\\d,]*(?:\\.\\d+)?'
const CELL = new RegExp(`^(${NUMBER})(?: \\((${NUMBER})–(${NUMBER})\\))?$`)
const num = (s: string): number => Number(s.replaceAll(',', ''))

export function parseValue(cell: string): Value | undefined {
  const m = CELL.exec(cell)
  if (!m) return undefined
  const [, v, lo, hi] = m as unknown as [string, string, string | undefined, string | undefined]
  const value: Value = { v: num(v), text: v }
  if (lo !== undefined && hi !== undefined) Object.assign(value, { lo: num(lo), hi: num(hi) })
  return value
}

export interface Series {
  name: string
  color: string
  /** striped: the server answers 250 before its mail is synced to disk */
  hatch?: true
}

/** First match wins; the last entry matches every label. */
export const SERIES: readonly (Series & { test: RegExp })[] = [
  { test: /nofsync.*direct_local/, name: 'Haraka v4, direct_local, fsync off', color: '#93c5fd', hatch: true },
  { test: /nofsync/, name: 'Haraka v4, fsync off', color: '#60a5fa', hatch: true },
  { test: /direct_local/, name: 'Haraka v4, direct_local', color: '#1e3a8a' },
  { test: /^haraka-v3|^v3 /, name: 'Haraka v3', color: '#64748b', hatch: true },
  { test: /postfix/i, name: 'Postfix', color: '#0d9488' },
  { test: /kumomta/i, name: 'KumoMTA', color: '#d97706' },
  { test: /stalwart/i, name: 'Stalwart', color: '#7c3aed', hatch: true },
  { test: /dovecot/i, name: 'Dovecot', color: '#e11d48' },
  { test: /Postgres/, name: 'Haraka v4, Postgres queue', color: '#4338ca' },
  { test: /, 2 workers/, name: 'Haraka v4, 2 workers', color: '#93c5fd' },
  { test: /, 4 workers/, name: 'Haraka v4, 4 workers', color: '#60a5fa' },
  { test: /, 16 workers/, name: 'Haraka v4, 16 workers', color: '#2563eb' },
  { test: /(?:)/, name: 'Haraka v4', color: '#2563eb' },
]

export function seriesOf(label: string): Series {
  return SERIES.find((s) => s.test.test(label)) as Series
}

export interface Row {
  label: string
  bars: { value: Value | undefined; series: Series }[]
}

export interface ChartSpec {
  title: string
  /** how to read it, e.g. "higher is better" */
  hint: string
  /** a dashed reference line, e.g. 1 for a ratio to a limit */
  ref?: number
}

const WIDTH = 580
const TOP = 28
const AXIS = 32
const LABEL_MAX = 200
const LABEL_CHAR = 6.8
const VALUE_CHAR = 7.4
const LINE = 14

export function niceStep(rough: number): number {
  const pow = 10 ** Math.floor(Math.log10(rough))
  const f = rough / pow
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * pow
}

const tick = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 })
const fixed = (n: number): string => n.toFixed(1).replace(/\.0$/, '')

/** Splits a label at ", " into lines of at most LABEL_MAX px. */
export function wrapLabel(label: string): string[] {
  const lines: string[] = []
  for (const part of label.split(', ')) {
    const prev = lines.at(-1)
    if (prev !== undefined && (prev.length + part.length + 2) * LABEL_CHAR <= LABEL_MAX)
      lines[lines.length - 1] = `${prev}, ${part}`
    else lines.push(part)
  }
  return lines.map((l, i) => (i < lines.length - 1 ? `${l},` : l))
}

/** A horizontal bar chart: one row per label, one bar per series, min–max whiskers. */
export function barChart(spec: ChartSpec, rows: Row[]): string {
  const labels = rows.map((r) => wrapLabel(r.label))
  const perRow = Math.max(...rows.map((r) => r.bars.length))
  const barH = perRow === 1 ? 18 : 12
  const maxLines = Math.max(...labels.map((l) => l.length))
  const pitch = Math.max(perRow * (barH + 2) + 8, maxLines * LINE + 6)
  const labelW = Math.max(...labels.flat().map((l) => l.length * LABEL_CHAR))
  const values = rows.flatMap((r) => r.bars.map((b) => b.value)).filter((v) => v !== undefined)
  const valueW = Math.max(...values.map((v) => v.text.length * VALUE_CHAR)) + 14
  const x0 = Math.round(labelW + 16)
  const x1 = WIDTH - valueW
  const top = Math.max(...values.map((v) => v.hi ?? v.v), spec.ref ?? 0)
  const step = niceStep(top > 0 ? top / 4 : 1)
  const max = Math.ceil(top / step) * step || step
  const x = (n: number): number => x0 + (n / max) * (x1 - x0)
  const plotBottom = TOP + rows.length * pitch + 10
  const height = plotBottom + AXIS - 10
  const aria = `${spec.title} (${spec.hint})`
  const out = [
    `<svg viewBox="0 0 ${WIDTH} ${height}" width="100%" role="img" aria-label="${escapeHtml(aria)}">`,
    `<text x="0" y="18" class="ct">${escapeHtml(aria)}</text>`,
  ]
  for (let k = 0; k <= Math.round(max / step); k++) {
    const t = k * step
    const tx = fixed(x(t))
    out.push(
      `<line x1="${tx}" x2="${tx}" y1="${TOP}" y2="${plotBottom}" class="grid"/><text x="${tx}" y="${plotBottom + 14}" class="ax" text-anchor="middle">${tick.format(t)}</text>`,
    )
  }
  if (spec.ref !== undefined) {
    const rx = fixed(x(spec.ref))
    out.push(`<line x1="${rx}" x2="${rx}" y1="${TOP}" y2="${plotBottom}" class="ref"/>`)
  }
  rows.forEach((row, i) => {
    const rowTop = TOP + i * pitch
    const mid = rowTop + pitch / 2
    const lines = labels[i] as string[]
    lines.forEach((l, j) => {
      const ly = mid + 4 + (j - (lines.length - 1) / 2) * LINE
      out.push(`<text x="${x0 - 8}" y="${fixed(ly)}" class="lb" text-anchor="end">${escapeHtml(l)}</text>`)
    })
    const barsTop = mid - (row.bars.length * (barH + 2) - 2) / 2
    row.bars.forEach(({ value, series }, j) => {
      const y = barsTop + j * (barH + 2)
      const cy = fixed(y + barH / 2)
      if (value === undefined) {
        out.push(`<text x="${x0 + 6}" y="${fixed(y + barH / 2 + 4)}" class="na">–</text>`)
        return
      }
      const w = fixed(x(value.v) - x0)
      const rect = `<rect x="${x0}" y="${fixed(y)}" width="${w}" height="${barH}" rx="2"`
      out.push(`${rect} fill="${series.color}"/>`)
      if (series.hatch) out.push(`${rect} fill="url(#hatch)"/>`)
      let end = x(value.v)
      if (value.lo !== undefined && value.hi !== undefined && value.hi > value.lo) {
        const [lo, hi] = [fixed(x(value.lo)), fixed(x(value.hi))]
        const cap = barH / 2 - 4
        out.push(
          `<path d="M${lo} ${cy}H${hi}M${lo} ${fixed(y + barH / 2 - cap)}v${fixed(2 * cap)}M${hi} ${fixed(y + barH / 2 - cap)}v${fixed(2 * cap)}" class="wh"/>`,
        )
        end = Math.max(end, x(value.hi))
      }
      out.push(
        `<text x="${fixed(end + 6)}" y="${fixed(y + barH / 2 + 4)}" class="val">${escapeHtml(value.text)}</text>`,
      )
    })
  })
  out.push('</svg>')
  return out.join('\n')
}
