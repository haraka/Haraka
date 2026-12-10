import { createLogger, textSink, type Clock, type LogContext } from '@haraka/core'
import { LogCapture, writerSource } from '../../../tools/log-ids/index.ts'

export interface FakeClock extends Clock {
  advance(ms: number): void
}

export function fakeClock(start = Date.UTC(2026, 10, 29)): FakeClock {
  let now = start
  return {
    now: () => now,
    monotonic: () => now - start,
    advance(ms) {
      now += ms
    },
  }
}

/** a logger writing v3 text lines into a LogCapture, as a listener would hand one in */
export function capturedLog(context: LogContext = { scope: 'worker:0', origin: 'ban' }) {
  const source = writerSource()
  const capture = new LogCapture([source])
  const log = createLogger({ sinks: [textSink((line) => source.write(`${line}\n`))], level: 'debug' }, context)
  return { log, capture }
}
