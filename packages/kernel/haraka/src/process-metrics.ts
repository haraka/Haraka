import { constants, type PerformanceEntry, PerformanceObserver } from 'node:perf_hooks'
import type { Registry } from './metrics.ts'

const LAG_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
const GC_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1]

const GC_KINDS: Readonly<Record<number, string>> = {
  [constants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [constants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [constants.NODE_PERFORMANCE_GC_WEAKCB]: 'weakcb',
}

/**
 * Node process gauges, read at scrape: memory from `process.memoryUsage()`, event-loop lag as the delay of a one
 * second timer, GC runs and pauses from `PerformanceObserver`. The lag timer and the observer start at the first
 * scrape, so a process nobody scrapes pays nothing; lag and GC then cover the time since the previous scrape.
 */
export function collectProcessMetrics(registry: Registry, now = () => performance.now()): () => void {
  const rss = registry.gauge('node_memory_rss_bytes', 'Resident set size of this process')
  const heapUsed = registry.gauge('node_memory_heap_used_bytes', 'V8 heap in use')
  const heapTotal = registry.gauge('node_memory_heap_total_bytes', 'V8 heap allocated')
  const external = registry.gauge('node_memory_external_bytes', 'Memory outside V8 held by JS objects')
  const lag = registry.histogram('node_event_loop_lag_seconds', 'Event-loop lag, one sample a second', LAG_BUCKETS)
  const gcRuns = registry.counter('node_gc_runs_total', 'Garbage collections by kind', ['kind'])
  const gcPause = registry.histogram(
    'node_gc_pause_seconds',
    'Time a garbage collection paused the event loop',
    GC_BUCKETS,
    ['kind'],
  )
  let timer: ReturnType<typeof setInterval> | undefined
  let observer: PerformanceObserver | undefined
  const uncollect = registry.collector(() => {
    const m = process.memoryUsage()
    rss.set(m.rss)
    heapUsed.set(m.heapUsed)
    heapTotal.set(m.heapTotal)
    external.set(m.external)
    if (timer === undefined) {
      let expected = now() + 1000
      timer = setInterval(() => {
        const at = now()
        lag.observe(Math.max(0, at - expected) / 1000)
        // from this tick, not the previous schedule: a late tick also moves the next one, so a fixed schedule would
        // count one stall again in every later sample
        expected = at + 1000
      }, 1000)
      timer.unref()
    }
    observer ??= new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const kind = GC_KINDS[(e as PerformanceEntry & { detail?: { kind?: number } }).detail?.kind ?? 0] ?? 'other'
        gcRuns.inc({ kind })
        gcPause.observe(e.duration / 1000, { kind })
      }
    })
    observer.observe({ entryTypes: ['gc'] })
  })
  return () => {
    uncollect()
    if (timer !== undefined) clearInterval(timer)
    observer?.disconnect()
  }
}
