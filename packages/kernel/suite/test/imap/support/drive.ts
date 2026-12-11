import {
  createFramer,
  defaultFramerLimits,
  type Framer,
  type FramerEvent,
  type FramerLimits,
} from '../../../src/imap/framer.ts'

export const enc = (s: string): Uint8Array => Buffer.from(s, 'latin1')
export const dec = (b: Uint8Array): string => Buffer.from(b).toString('latin1')

/** What the session decides on each `literal-announced`; the default accepts every literal. */
export type Decide = (event: FramerEvent & { type: 'literal-announced' }) => boolean

/** Feeds chunks, answers literal announcements and drains held bytes the way an engine does. */
export function drive(framer: Framer, chunks: readonly Uint8Array[], decide: Decide = () => true): FramerEvent[] {
  const out: FramerEvent[] = []
  const take = (events: readonly FramerEvent[]): boolean => {
    for (const e of events) {
      out.push(e)
      if (e.type === 'literal-announced') {
        if (decide(e)) framer.acceptLiteral()
        else framer.rejectLiteral()
      }
    }
    return events.length > 0
  }
  for (const chunk of chunks) {
    take(framer.push(chunk))
    while (take(framer.push(new Uint8Array(0)))) {}
  }
  return out
}

/** Merges streamed literal chunks so event lists from different splits compare equal. */
export function normalise(events: readonly FramerEvent[]): unknown[] {
  const out: unknown[] = []
  let chunk: number[] | null = null
  for (const e of events) {
    if (e.type === 'literal-chunk') {
      chunk ??= []
      chunk.push(...e.bytes)
      if (e.final) {
        out.push({ type: 'literal-chunk', bytes: dec(Uint8Array.from(chunk)) })
        chunk = null
      }
      continue
    }
    out.push('bytes' in e ? { ...e, bytes: dec(e.bytes) } : e)
  }
  if (chunk) out.push({ type: 'literal-chunk-open', bytes: dec(Uint8Array.from(chunk)) })
  return out
}

export function frame(input: string | Uint8Array, limits: Partial<FramerLimits> = {}, decide?: Decide): unknown[] {
  const framer = createFramer({ ...defaultFramerLimits, ...limits })
  return normalise(drive(framer, [typeof input === 'string' ? enc(input) : input], decide))
}

/** Splits `bytes` at the given offsets. */
export function split(bytes: Uint8Array, cuts: readonly number[]): Uint8Array[] {
  const points = [...new Set(cuts.map((c) => Math.max(0, Math.min(bytes.length, c))))].sort((a, b) => a - b)
  const out: Uint8Array[] = []
  let at = 0
  for (const p of points) {
    out.push(bytes.subarray(at, p))
    at = p
  }
  out.push(bytes.subarray(at))
  return out
}
