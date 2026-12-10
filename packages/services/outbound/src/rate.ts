/** `count` events per `perMs` milliseconds. */
export interface Rate {
  readonly count: number
  readonly perMs: number
}

const UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
}

/** `100/s`, `10/min`, `5000/h`, `1/minute`, `2/hr`, `500/day`. */
export function parseRate(text: string): Rate {
  const m = /^\s*(\d+(?:\.\d+)?)\s*\/\s*([a-z]+)\s*$/i.exec(text)
  const perMs = m ? UNITS[(m[2] as string).toLowerCase()] : undefined
  const count = Number(m?.[1])
  if (perMs === undefined || !(count > 0)) throw new Error(`bad rate '${text}': expected <count>/<s|min|h|day>`)
  return { count, perMs }
}

export const formatRate = (r: Rate): string => {
  const unit =
    r.perMs === 1000
      ? 's'
      : r.perMs === 60_000
        ? 'min'
        : r.perMs === 3_600_000
          ? 'h'
          : r.perMs === 86_400_000
            ? 'day'
            : `${r.perMs}ms`
  return `${r.count}/${unit}`
}

/** `90m`, `2 hours`, `30 minutes`, `1 day`, `250ms`, or bare seconds. */
export function parseSpan(text: string | number): number {
  if (typeof text === 'number') return text * 1000
  const m = /^(\d+(?:\.\d+)?) *([a-z]*)$/i.exec(text.trim())
  const unit = m ? (m[2] ? UNITS[(m[2] as string).toLowerCase()] : 1000) : undefined
  if (unit === undefined) throw new Error(`bad duration '${text}'`)
  return Number(m?.[1]) * unit
}

/** The slower of two rates, for an override that may only lower a limit. */
export const slower = (a: Rate | null, b: Rate | null): Rate | null =>
  a === null ? b : b === null ? a : a.count / a.perMs <= b.count / b.perMs ? a : b

/**
 * The burst of a TokenBucket: the rate's tokens over this many ms. A provider counts per second, and every second
 * may see a whole burst on top of the rate, so 50 ms keeps any one second within 5 % of the rate.
 */
const BURST_MS = 50

/**
 * A token bucket refilled continuously at `rate`. Its burst is BURST_MS worth of the rate, at least one token; each
 * worker holds a bucket for its share, so a host's burst is at least one token per worker.
 */
export class TokenBucket {
  #rate: Rate
  #capacity: number
  #tokens: number
  #at: number

  constructor(rate: Rate, now: number) {
    this.#rate = rate
    this.#capacity = TokenBucket.capacity(rate)
    this.#tokens = this.#capacity
    this.#at = now
  }

  static capacity(rate: Rate): number {
    return Math.max(1, (rate.count * BURST_MS) / rate.perMs)
  }

  get rate(): Rate {
    return this.#rate
  }

  #refill(now: number): void {
    if (now > this.#at) {
      this.#tokens = Math.min(this.#capacity, this.#tokens + ((now - this.#at) * this.#rate.count) / this.#rate.perMs)
      this.#at = now
    }
  }

  /** A new rate keeps the tokens saved so far, up to the new burst. */
  setRate(rate: Rate, now: number): void {
    if (rate.count === this.#rate.count && rate.perMs === this.#rate.perMs) return
    this.#refill(now)
    this.#rate = rate
    this.#capacity = TokenBucket.capacity(rate)
    this.#tokens = Math.min(this.#tokens, this.#capacity)
  }

  /** Ms until one token is there; 0 when one is there now. */
  waitMs(now: number): number {
    this.#refill(now)
    return this.#tokens >= 1 ? 0 : Math.ceil(((1 - this.#tokens) * this.#rate.perMs) / this.#rate.count)
  }

  /** Whole tokens there now. */
  available(now: number): number {
    this.#refill(now)
    return Math.floor(this.#tokens)
  }

  take(now: number): boolean {
    this.#refill(now)
    if (this.#tokens < 1) return false
    this.#tokens -= 1
    return true
  }

  /** Gives back a token taken for work that did not happen. */
  refund(): void {
    this.#tokens = Math.min(this.#capacity, this.#tokens + 1)
  }

  /** Full: no token taken that has not grown back, so the bucket can be forgotten. */
  full(now: number): boolean {
    this.#refill(now)
    return this.#tokens >= this.#capacity
  }
}
