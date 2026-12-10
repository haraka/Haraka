import diagnostics_channel from 'node:diagnostics_channel'

/**
 * The adapter the harness needs from a logger: a way to receive every line it writes. `attach` starts delivery and
 * returns a detach function. Chunks may hold several lines or part of one.
 */
export interface LogSource {
  name: string
  attach(write: (chunk: string) => void): () => void
}

export type Mark =
  | { type: 'session-start'; conn: string }
  | { type: 'session-end'; conn: string }
  | { type: 'txn-start'; conn: string; txn: number }
  | { type: 'txn-end'; conn: string; txn: number }
  | { type: 'delivery-start'; queue: string }
  | { type: 'delivery-end'; queue: string }

export type TimelineEntry = { kind: 'line'; source: string; line: string } | { kind: 'mark'; mark: Mark }

/** a source the logger under test writes into: hand `write` to it as its destination */
export function writerSource(name = 'logger'): LogSource & { write(chunk: string): void } {
  let target: ((chunk: string) => void) | undefined
  return {
    name,
    write: (chunk: string) => target?.(chunk),
    attach(write) {
      target = write
      return () => {
        target = undefined
      }
    },
  }
}

/**
 * A structural match for `LogSink` (core/log.ts): hand `sink` to the logger and every record becomes a JSON
 * line, checked by its `conn_id`/`txn_id`/`queue_id`/`scope` fields.
 */
export function recordSource(name = 'records'): LogSource & { sink: { format: 'json'; write(record: object): void } } {
  const source = writerSource(name)
  return { ...source, sink: { format: 'json', write: (record) => source.write(`${JSON.stringify(record)}\n`) } }
}

/**
 * process.stdout and process.stderr, so `console.*` and stray writes that bypass the logger are caught too.
 * While attached the writes are captured, not printed.
 */
export function stdioSource(): LogSource {
  return {
    name: 'stdio',
    attach(write) {
      const streams = [process.stdout, process.stderr]
      const originals = streams.map((s) => s.write)
      for (const s of streams) {
        s.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
          write(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
          const done = rest.find((r) => typeof r === 'function') as (() => void) | undefined
          done?.()
          return true
        }) as typeof s.write
      }
      return () => {
        for (const [i, s] of streams.entries()) s.write = originals[i] as typeof s.write
      }
    },
  }
}

export class LogCapture {
  readonly timeline: TimelineEntry[] = []
  #detach: (() => void)[] = []
  #partial = new Map<string, string>()

  constructor(sources: LogSource[]) {
    for (const source of sources) this.#detach.push(source.attach((chunk) => this.#take(source.name, chunk)))
  }

  #take(source: string, chunk: string): void {
    const text = (this.#partial.get(source) ?? '') + chunk
    const lines = text.split('\n')
    this.#partial.set(source, lines.pop() as string)
    for (const line of lines) this.timeline.push({ kind: 'line', source, line: line.replace(/\r$/, '') })
  }

  mark(mark: Mark): void {
    this.timeline.push({ kind: 'mark', mark })
  }

  sessionStart(conn: string): void {
    this.mark({ type: 'session-start', conn })
  }
  sessionEnd(conn: string): void {
    this.mark({ type: 'session-end', conn })
  }
  txnStart(conn: string, txn: number): void {
    this.mark({ type: 'txn-start', conn, txn })
  }
  txnEnd(conn: string, txn: number): void {
    this.mark({ type: 'txn-end', conn, txn })
  }
  deliveryStart(queue: string): void {
    this.mark({ type: 'delivery-start', queue })
  }
  deliveryEnd(queue: string): void {
    this.mark({ type: 'delivery-end', queue })
  }

  get lines(): string[] {
    return this.timeline.flatMap((e) => (e.kind === 'line' ? [e.line] : []))
  }

  /** detaches every source and keeps a trailing partial line */
  stop(): void {
    for (const detach of this.#detach.splice(0)) detach()
    for (const [source, rest] of this.#partial) if (rest) this.timeline.push({ kind: 'line', source, line: rest })
    this.#partial.clear()
  }
}

/** diagnostics_channel names whose messages carry `{ conn, txn?, queue? }`; the core's names bind here */
export interface MarkChannels {
  sessionStart: string
  sessionEnd: string
  txnStart: string
  txnEnd: string
  deliveryStart: string
  deliveryEnd: string
}

export const defaultMarkChannels: MarkChannels = {
  sessionStart: 'haraka:session:start',
  sessionEnd: 'haraka:session:end',
  txnStart: 'haraka:txn:start',
  txnEnd: 'haraka:txn:end',
  deliveryStart: 'haraka:delivery:start',
  deliveryEnd: 'haraka:delivery:end',
}

/** records session and transaction boundaries from diagnostics_channel; returns the unsubscribe function */
export function marksFromChannels(capture: LogCapture, names: MarkChannels = defaultMarkChannels): () => void {
  type Msg = { conn: string; txn: number; queue: string }
  const handlers: [string, (m: Msg) => void][] = [
    [names.sessionStart, (m) => capture.sessionStart(m.conn)],
    [names.sessionEnd, (m) => capture.sessionEnd(m.conn)],
    [names.txnStart, (m) => capture.txnStart(m.conn, m.txn)],
    [names.txnEnd, (m) => capture.txnEnd(m.conn, m.txn)],
    [names.deliveryStart, (m) => capture.deliveryStart(m.queue)],
    [names.deliveryEnd, (m) => capture.deliveryEnd(m.queue)],
  ]
  const subscribed = handlers.map(([name, fn]) => {
    const listener = (message: unknown) => fn(message as Msg)
    diagnostics_channel.subscribe(name, listener)
    return () => diagnostics_channel.unsubscribe(name, listener)
  })
  return () => {
    for (const off of subscribed) off()
  }
}
