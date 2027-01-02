import type { MailResult } from './checker-mail.ts'
import { NEMESIS } from './checker-mail.ts'
import type { Op } from './history.ts'

const COLOUR = { ok: '#2e9e4f', fail: '#888888', info: '#e8a317', lost: '#d11a2a' } as const
const BAND = { kill9: '#f3b0b0', pause: '#b9d3f5' } as const
const ROW = 22
const LEFT = 80
const WIDTH = 1200

const esc = (s: string) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)

/** Nemesis intervals: a kill until the next start, a pause until the next resume. */
export function nemesisBands(history: readonly Op[]): { from: number; to: number; kind: keyof typeof BAND }[] {
  const bands: { from: number; to: number; kind: keyof typeof BAND }[] = []
  const end = history.at(-1)?.time ?? 0
  let open: { from: number; kind: keyof typeof BAND } | undefined
  for (const op of history) {
    if (op.process !== NEMESIS) continue
    if (op.type === 'invoke' && (op.f === 'kill9' || op.f === 'pause')) {
      if (!open) open = { from: op.time, kind: op.f }
    } else if (op.type === 'ok' && (op.f === 'start' || op.f === 'resume') && open) {
      bands.push({ ...open, to: op.time })
      open = undefined
    }
  }
  if (open) bands.push({ ...open, to: end })
  return bands
}

/** A timeline as SVG: fault bands behind one row per process, one tick per completed send, lost messages in red. */
export function timelineSvg(history: readonly Op[], result: MailResult): string {
  const end = Math.max(1, history.at(-1)?.time ?? 1)
  const x = (t: number) => LEFT + (t / end) * (WIDTH - LEFT - 10)
  const workers = [...new Set(history.filter((o) => o.f === 'send').map((o) => o.process))].sort()
  const height = (workers.length + 2) * ROW + 40
  const lost = new Set(result.lost.map((l) => l.id))
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" font-family="monospace" font-size="11">`,
    `<rect width="${WIDTH}" height="${height}" fill="#fff"/>`,
  ]
  for (const b of nemesisBands(history)) {
    parts.push(
      `<rect x="${x(b.from).toFixed(1)}" y="20" width="${Math.max(1, x(b.to) - x(b.from)).toFixed(1)}" height="${height - 40}" fill="${BAND[b.kind]}" opacity="0.6"><title>${b.kind} ${b.from.toFixed(0)}-${b.to.toFixed(0)} ms</title></rect>`,
    )
  }
  for (const [i, w] of workers.entries()) {
    const y = 30 + i * ROW
    parts.push(`<text x="4" y="${y + 4}">${esc(w)}</text>`)
    for (const op of history) {
      if (op.process !== w || op.f !== 'send' || op.type === 'invoke') continue
      const id = (op.value as { id: string }).id
      const colour = lost.has(id) ? COLOUR.lost : COLOUR[op.type]
      parts.push(
        `<rect x="${x(op.time).toFixed(1)}" y="${y - 6}" width="${lost.has(id) ? 3 : 1.5}" height="${lost.has(id) ? 14 : 10}" fill="${colour}"><title>${esc(id)} ${op.type} at ${op.time.toFixed(0)} ms</title></rect>`,
      )
    }
  }
  const ly = height - 10
  let lx = LEFT
  for (const [name, colour] of Object.entries(COLOUR)) {
    parts.push(
      `<rect x="${lx}" y="${ly - 8}" width="10" height="10" fill="${colour}"/><text x="${lx + 14}" y="${ly}">${name}</text>`,
    )
    lx += 80
  }
  for (const [name, colour] of Object.entries(BAND)) {
    parts.push(
      `<rect x="${lx}" y="${ly - 8}" width="10" height="10" fill="${colour}"/><text x="${lx + 14}" y="${ly}">${name}</text>`,
    )
    lx += 80
  }
  parts.push('</svg>')
  return parts.join('\n')
}
