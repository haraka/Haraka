/**
 * The record of a run, in the shape of Jepsen's histories: every operation has an `invoke` and one completion. `ok`
 * is a definite success, `fail` a definite non-effect, `info` an unknown outcome (the connection died after the last
 * byte of the request). Times are milliseconds since the run started.
 */
export type OpType = 'invoke' | 'ok' | 'fail' | 'info'

export interface Op {
  readonly index: number
  readonly time: number
  /** A producer (`w1`), the reader, or `nemesis`. */
  readonly process: string
  readonly type: OpType
  readonly f: string
  readonly value?: unknown
  readonly error?: string
  /** Completions: the index of the invoke they answer. */
  readonly invoke?: number
}

export class History {
  readonly ops: Op[] = []
  readonly #now: () => number

  constructor(now: () => number = clock()) {
    this.#now = now
  }

  /** Records an invocation and returns its index for `complete`. */
  invoke(process: string, f: string, value?: unknown): number {
    return this.#push({ process, type: 'invoke', f, value })
  }

  complete(invoke: number, type: Exclude<OpType, 'invoke'>, value?: unknown, error?: string): Op {
    const inv = this.ops[invoke] as Op
    const index = this.#push({ process: inv.process, type, f: inv.f, value, error, invoke })
    return this.ops[index] as Op
  }

  /** An instantaneous ok operation (a nemesis step whose effect is the call itself). */
  event(process: string, f: string, value?: unknown): Op {
    return this.complete(this.invoke(process, f, value), 'ok', value)
  }

  #push(op: Omit<Op, 'index' | 'time'>): number {
    const index = this.ops.length
    const defined = Object.entries(op).filter(([, v]) => v !== undefined)
    this.ops.push({ index, time: this.#now(), ...Object.fromEntries(defined) } as Op)
    return index
  }

  toJsonl(): string {
    return this.ops.map((op) => JSON.stringify(op)).join('\n') + (this.ops.length ? '\n' : '')
  }

  static parse(text: string): Op[] {
    return text
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Op)
  }
}

function clock(): () => number {
  const start = performance.now()
  return () => Math.round((performance.now() - start) * 1000) / 1000
}
