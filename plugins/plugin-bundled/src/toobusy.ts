import { tempfail } from '@haraka/core'
import { definePlugin, valueFile } from './define.ts'

/** How far behind its schedule the event loop runs, smoothed; toobusy-js's measure (a timer's lateness). */
export interface LagMeter {
  lag(): number
  stop(): void
}

/** `now`: a test's clock, so a tick's lateness does not depend on how loaded the host is. */
export function lagMeter(intervalMs = 500, now = () => performance.now()): LagMeter {
  let smoothed = 0
  let expected = now() + intervalMs
  const timer = setInterval(() => {
    const at = now()
    const late = Math.max(0, at - expected)
    expected = at + intervalMs
    // toobusy-js dampens with a factor of 1/3
    smoothed = (late + smoothed * 2) / 3
  }, intervalMs)
  timer.unref()
  return { lag: () => smoothed, stop: () => clearInterval(timer) }
}

/**
 * v3 `toobusy` without the toobusy-js dependency (WTFPL): refuses new connections while the event loop lags more
 * than `toobusy.maxlag` ms (default 70, as toobusy-js). The first busy connection logs at crit, as v3 did.
 */
export function toobusyPlugin(meter: () => LagMeter = lagMeter) {
  // set by setup(), which runs before any connection
  let lags = null as unknown as LagMeter
  let wasBusy = false
  return definePlugin<number>({
    name: 'toobusy',
    config: { file: 'toobusy.maxlag', schema: valueFile(70) },
    setup(env) {
      lags = meter()
      env.onShutdown(() => lags.stop())
    },
    hooks: {
      connect(ctx) {
        const lag = lags.lag()
        if (lag <= ctx.config) {
          wasBusy = false
          return
        }
        if (!wasBusy) ctx.log.crit(`deferring connections: lag=${Math.round(lag)} max=${ctx.config}`)
        wasBusy = true
        return tempfail(421, '4.3.2', 'Too busy; please try again later', { disconnect: true })
      },
    },
  })
}
