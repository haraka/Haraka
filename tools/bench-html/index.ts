import fs from 'node:fs'
import path from 'node:path'
import { barChart, type ChartSpec, parseValue, type Row, type Series, seriesOf } from './chart.ts'
import { type Block, escapeHtml, inline, parseBlocks, plain, slug } from './markdown.ts'

/**
 * Writes the HTML twin of docs/BENCHMARKS.md and docs/BENCHMARKS-BULK.md: `npm run bench:html`.
 * test/tools/bench-html.test.ts fails when a committed page is stale.
 */

export interface Page {
  md: string
  html: string
}

export const PAGES: readonly Page[] = [
  { md: 'BENCHMARKS.md', html: 'BENCHMARKS.html' },
  { md: 'BENCHMARKS-BULK.md', html: 'BENCHMARKS-BULK.html' },
]

const HIGHER = 'higher is better'
const LOWER = 'lower is better'

/** The charted columns, by table header, in chart order; a spec with several columns draws one bar per column. */
const CHARTS: readonly (ChartSpec & { cols: string[] })[] = [
  { cols: ['delivered msg/s'], title: 'Delivered, msg/s', hint: HIGHER },
  { cols: ['drain msg/s'], title: 'Drain, msg/s', hint: HIGHER },
  { cols: ['commands/s'], title: 'imaptest commands/s', hint: HIGHER },
  { cols: ['v3 msg/s', 'v4 msg/s'], title: 'Accepted, msg/s', hint: HIGHER },
  { cols: ['inject msg/s'], title: 'Injected, msg/s', hint: HIGHER },
  { cols: ['msg/s before'], title: 'Delivered before the throttle, msg/s', hint: HIGHER },
  { cols: ['p99 ms'], title: 'p99 latency, ms', hint: LOWER },
  { cols: ['wall ms'], title: 'Wall time, ms', hint: LOWER },
  { cols: ['longest event-loop block ms'], title: 'Longest event-loop block, ms', hint: LOWER },
  { cols: ['peak 1-s rate ÷ limit'], title: 'Peak 1-s rate ÷ site limit', hint: 'target 1', ref: 1 },
  { cols: ['peak conns ÷ limit'], title: 'Peak connections ÷ site limit', hint: 'target 1', ref: 1 },
  { cols: ['back-off s'], title: 'Back-off, s', hint: LOWER },
  { cols: ['421 replies'], title: '421 replies', hint: LOWER },
  { cols: ['recovery s'], title: 'Recovery, s', hint: LOWER },
  { cols: ['fill s'], title: 'Fill time, s', hint: LOWER },
  { cols: ['HTTP ready s'], title: 'HTTP ready, s', hint: LOWER },
  { cols: ['new message delivered s'], title: 'New message delivered, s', hint: LOWER },
  { cols: ['1M back in the queue s'], title: '1M back in the queue, s', hint: LOWER },
  { cols: ['deferred messages re-attempted'], title: 'Deferred messages re-attempted', hint: LOWER },
  { cols: ['CPU ms/msg'], title: 'CPU per message, ms', hint: LOWER },
  { cols: ['v3 CPU ms/msg', 'v4 CPU ms/msg'], title: 'CPU per message, ms', hint: LOWER },
  { cols: ['CPU ms/command'], title: 'CPU per command, ms', hint: LOWER },
  { cols: ['peak MB'], title: 'Peak memory, MB', hint: LOWER },
  { cols: ['peak MB, filling'], title: 'Peak memory while filling, MB', hint: LOWER },
  { cols: ['MB with 1M deferred'], title: 'Memory with 1M deferred, MB', hint: LOWER },
  { cols: ['MB after restart'], title: 'Memory after restart, MB', hint: LOWER },
  { cols: ['disk MB'], title: 'Disk, MB', hint: LOWER },
]

const NAMES: Record<string, string> = {
  'haraka-v4': 'Haraka v4',
  'haraka-v4-nofsync': 'Haraka v4, fsync off',
  'haraka-v3': 'Haraka v3',
  postfix: 'Postfix',
  kumomta: 'KumoMTA',
  stalwart: 'Stalwart',
  dovecot: 'Dovecot',
}

const CSS = `
:root{--fg:#0f172a;--mut:#64748b;--line:#e2e8f0;--bg:#fff;--card:#f8fafc;--link:#2563eb}
@media (prefers-color-scheme:dark){:root{--fg:#e2e8f0;--mut:#94a3b8;--line:#334155;--bg:#0b1220;--card:#111a2e;--link:#60a5fa}}
*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--fg);background:var(--bg)}
main{max-width:1180px;margin:0 auto;padding:32px 24px 64px}
h1{font-size:28px;line-height:1.25;margin:0 0 8px}
h2{font-size:21px;margin:40px 0 12px;border-bottom:1px solid var(--line);padding-bottom:6px}
h3{font-size:17px;margin:0 0 6px}h4{font-size:15px;margin:18px 0 4px}
p{margin:8px 0}a{color:var(--link)}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--card);padding:1px 4px;border-radius:4px}
pre code{background:none;padding:0}
.scen code{background:var(--bg)}
nav{display:flex;gap:6px 14px;flex-wrap:wrap;margin:16px 0;font-size:14px}
.legend{display:flex;gap:6px 16px;flex-wrap:wrap;font-size:13px;color:var(--mut);margin:12px 0}
.lg{display:inline-flex;align-items:center;gap:6px}
.scen{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px 20px;margin:18px 0}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(420px,100%),1fr));gap:8px 28px;margin-top:10px}
.chart{break-inside:avoid}
svg text{fill:var(--fg);font:12px system-ui,-apple-system,sans-serif}
svg .ct{font-weight:600;font-size:13px}svg .ax{fill:var(--mut);font-size:11px}svg .lb{font-size:12.5px}
svg .val{font-size:12px;font-weight:600}svg .na{fill:var(--mut)}
svg .grid{stroke:var(--line)}svg .ref{stroke:var(--fg);stroke-dasharray:4 3;opacity:.6}
svg .wh{stroke:var(--fg);stroke-width:1.2;fill:none;opacity:.65}
.run{font-weight:600;font-size:14px;margin:14px 0 0}
details{margin-top:12px;border-top:1px solid var(--line);padding-top:8px}
summary{cursor:pointer;font-weight:600;font-size:14px}
.tw{overflow-x:auto}
table{border-collapse:collapse;margin:10px 0;font-size:13px;width:100%}
th,td{border-bottom:1px solid var(--line);padding:5px 8px;text-align:left;vertical-align:top}
th{font-weight:600}td.n{text-align:right;font-variant-numeric:tabular-nums}.mm{color:var(--mut);font-size:12px;white-space:nowrap}td.w{white-space:nowrap}
pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font-size:12.5px}

figcaption{color:var(--mut);font-size:13px}
ul{padding-left:20px}li{margin:6px 0}
@media (max-width:640px){main{padding:20px 14px 48px}.scen{padding:14px 12px}}
.note{color:var(--mut);font-size:13.5px}
@media print{
:root{--fg:#0f172a;--mut:#475569;--line:#cbd5e1;--bg:#fff;--card:#f8fafc;--link:#1d4ed8}
body{font-size:11.5px}main{max-width:none;padding:0}nav{display:none}
.scen{padding:10px 12px}.charts{grid-template-columns:1fr}.chart svg{max-width:580px}
.tw{overflow:visible}table{font-size:10px}th,td{padding:3px 4px}.mm{font-size:9.5px}
h2,h3,h4{break-after:avoid}tr,figure,pre{break-inside:avoid}pre{white-space:pre-wrap}
}
`

const HATCH =
  '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs><pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="#fff" stroke-width="2.2" stroke-opacity=".55"/></pattern></defs></svg>'

function swatch(s: Series): string {
  const rect = `<rect width="16" height="12" rx="2"`
  const hatch = s.hatch ? `${rect} fill="url(#hatch)"/>` : ''
  return `<span class="lg"><svg width="16" height="12" aria-hidden="true">${rect} fill="${s.color}"/>${hatch}</svg>${escapeHtml(s.name)}</span>`
}

function legend(used: Set<Series>): string {
  const series = [...used]
  const note = series.some((s) => s.hatch)
    ? 'Striped bars: the server does not sync accepted mail to disk before its 250. Whiskers: min–max.'
    : 'Whiskers: min–max.'
  return `<div class="legend">${series.map(swatch).join('')}<span class="lg">${note}</span></div>`
}

function rowLabel(cells: string[]): string {
  const [first = '', ...rest] = cells.map(plain)
  const [id = '', ...more] = first.split(', ')
  return [NAMES[id] ?? id, ...more, ...rest].join(', ')
}

class Renderer {
  readonly out: string[] = []
  readonly used = new Set<Series>()
  readonly ids = new Set<string>()
  legendAt = -1
  inCard = false
  cardStart = 0

  readonly page: Page
  readonly docs: string

  constructor(page: Page, docs: string) {
    this.page = page
    this.docs = docs
  }

  href = (target: string): string => PAGES.find((p) => p.md === target)?.html ?? target

  md(text: string): string {
    return inline(text, this.href)
  }

  id(text: string): string {
    let id = slug(text)
    for (let n = 2; this.ids.has(id); n++) id = `${slug(text)}-${n}`
    this.ids.add(id)
    return id
  }

  closeCard(): void {
    if (this.inCard) this.out.push('</section>')
    this.inCard = false
  }

  table(head: string[], rows: string[][]): string {
    const th = head.map((h) => `<th>${this.md(h)}</th>`).join('')
    const td = (cell: string): string => {
      const value = parseValue(cell)
      if (value?.lo !== undefined)
        return `<td class="n">${value.text} <span class="mm">${cell.slice(value.text.length + 1)}</span></td>`
      const cls = value || cell === '–' ? ' class="n"' : /\s/.test(cell) ? '' : ' class="w"'
      return `<td${cls}>${this.md(cell)}</td>`
    }
    const tr = rows.map((r) => `<tr>${r.map(td).join('')}</tr>`)
    return `<div class="tw"><table><thead><tr>${th}</tr></thead><tbody>${tr.join('')}</tbody></table></div>`
  }

  charts(head: string[], rows: string[][], labelCols: number[]): string {
    const svgs: string[] = []
    for (const spec of CHARTS) {
      const cols = spec.cols.map((c) => head.indexOf(c))
      if (cols.includes(-1)) continue
      const chartRows: Row[] = rows.map((r) => {
        const raw = labelCols.map((c) => r[c] as string)
        const own = seriesOf(plain(raw.join(', ')))
        return {
          label: rowLabel(raw),
          bars: cols.map((c) => ({
            value: parseValue(r[c] as string),
            series: cols.length > 1 ? seriesOf(head[c] as string) : own,
          })),
        }
      })
      const bars = chartRows.flatMap((r) => r.bars)
      if (bars.every((b) => b.value === undefined)) continue
      for (const b of bars) this.used.add(b.series)
      svgs.push(`<div class="chart">${barChart(spec, chartRows)}</div>`)
    }
    return `<div class="charts">${svgs.join('\n')}</div>`
  }

  /** A results table: its charts and rows, one group per run with the first run open and the others folded. */
  results(head: string[], rows: string[][]): string {
    const firstValue = head.findIndex((_, c) => rows.some((r) => parseValue(r[c] as string)))
    const runCol = head.indexOf('run')
    const labelCols = head.map((_, c) => c).filter((c) => c < firstValue && c !== runCol)
    const groups = Map.groupBy(rows, (r) => r[runCol] ?? '')
    const parts = [...groups].map(([run, groupRows], g) => {
      const body = this.charts(head, groupRows, labelCols) + this.table(head, groupRows)
      if (runCol < 0) return body
      if (g === 0) return `<p class="run">Run: ${escapeHtml(run)}</p>${body}`
      return `<details><summary>Run: ${escapeHtml(run)}</summary>${body}</details>`
    })
    return parts.join('\n')
  }

  block(b: Block): void {
    const { out } = this
    switch (b.type) {
      case 'heading':
        if (b.level <= 3) this.closeCard()
        if (b.level === 1) out.push(`<h1>${this.md(b.text)}</h1>`)
        else if (b.level === 3) {
          this.cardStart = out.length
          this.inCard = true
          out.push(`<section class="scen" id="${this.id(b.text)}"><h3>${this.md(b.text)}</h3>`)
        } else out.push(`<h${b.level} id="${this.id(b.text)}">${this.md(b.text)}</h${b.level}>`)
        return
      case 'p': {
        if (b.text.includes(`](${this.page.html})`)) return
        const label = /^\*\*([^*]+)\*\*$/.exec(b.text)
        out.push(label ? `<h4>${this.md(label[1] as string)}</h4>` : `<p>${this.md(b.text)}</p>`)
        return
      }
      case 'list':
        out.push(`<ul>${b.items.map((i) => `<li>${this.md(i)}</li>`).join('')}</ul>`)
        return
      case 'code':
        out.push(`<pre><code>${escapeHtml(b.text)}</code></pre>`)
        return
      // the markdown's PNG charts are redrawn as SVG from the tables
      case 'image':
        return
      case 'table': {
        const charted = CHARTS.some((s) => s.cols.every((c) => b.head.includes(c)))
        if (charted && this.legendAt < 0) this.legendAt = this.inCard ? this.cardStart : out.length
        out.push(charted ? this.results(b.head, b.rows) : this.table(b.head, b.rows))
      }
    }
  }
}

export function renderPage(docs: string, page: Page): string {
  const blocks = parseBlocks(fs.readFileSync(path.join(docs, page.md), 'utf8'))
  const r = new Renderer(page, docs)
  const h1 = blocks.find((b) => b.type === 'heading' && b.level === 1) as { text: string }
  const h2s = blocks.filter((b) => b.type === 'heading' && b.level === 2) as { text: string }[]
  let nav = ''
  for (const b of blocks) {
    if (b.type === 'heading' && b.level === 2 && !nav) {
      nav = `<nav>${h2s.map((h) => `<a href="#${slug(h.text)}">${escapeHtml(plain(h.text))}</a>`).join('')}</nav>`
      r.out.push(nav)
    }
    r.block(b)
  }
  r.closeCard()
  if (r.legendAt >= 0) r.out.splice(r.legendAt, 0, legend(r.used))
  return `<!doctype html>
<!-- Generated by tools/bench-html (npm run bench:html) from ${page.md}: edit the Markdown, then regenerate. -->
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(plain(h1.text))}</title><style>${CSS}</style></head>
<body>${HATCH}
<main>
${r.out.join('\n')}
<p class="note">Generated from <a href="${page.md}">${page.md}</a> by <code>npm run bench:html</code>.</p>
</main></body></html>
`
}

export function main(docs: string): number {
  for (const page of PAGES) fs.writeFileSync(path.join(docs, page.html), renderPage(docs, page))
  return 0
}

if (import.meta.main) process.exitCode = main(path.resolve(import.meta.dirname, '../../docs'))
