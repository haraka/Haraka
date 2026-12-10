import { createHash } from 'node:crypto'

export interface DurationParts {
  readonly negative: boolean
  /** Nominal: weeks are folded into days. */
  readonly days: number
  /** Exact. */
  readonly seconds: number
}

/** An RFC 5545 / JSCalendar duration; null when malformed. */
export function durationParts(d: string): DurationParts | null {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(d)
  if (!m || d.endsWith('P') || d.endsWith('T')) return null
  const n = (i: number) => Number(m[i] ?? 0)
  return { negative: m[1] === '-', days: n(2) * 7 + n(3), seconds: n(4) * 3600 + n(5) * 60 + n(6) }
}

/** Seconds of a duration whose days are taken as 24 hours. */
export const durationSeconds = (p: DurationParts): number => (p.negative ? -1 : 1) * (p.days * 86400 + p.seconds)

/** `P1DT2H`, `PT0S`, `-PT15M`: days nominal, the rest exact. */
export function formatDuration(days: number, seconds: number, negative = false): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  const time = `${h ? `${h}H` : ''}${m ? `${m}M` : ''}${s ? `${s}S` : ''}`
  const body = `${days ? `${days}D` : ''}${time ? `T${time}` : ''}`
  return `${negative ? '-' : ''}P${body || 'T0S'}`
}

/** UUID version 5 (RFC 9562 §5.5). */
export function uuidV5(namespace: string, name: string): string {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex')
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest()
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80
  const h = hash.subarray(0, 16).toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
