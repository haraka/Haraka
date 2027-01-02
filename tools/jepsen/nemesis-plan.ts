import type { Rng } from './rng.ts'

export type NemesisMode = 'kill9' | 'pause' | 'mixed'

/** One fault, applied `at` ms into the run. The harness restarts a killed server `restartAfterMs` later. */
export type NemesisStep =
  | { readonly at: number; readonly action: 'kill9'; readonly restartAfterMs: number }
  | { readonly at: number; readonly action: 'pause'; readonly pauseMs: number }
  /** kill, restart at once, and kill again after each gap: a crash loop that hits recovery itself */
  | { readonly at: number; readonly action: 'storm'; readonly gapsMs: readonly number[] }

/** The whole schedule is drawn up front from the seed, so a run and its replay apply the same faults in the same order. */
export function planNemesis(rng: Rng, durationMs: number, mode: NemesisMode): NemesisStep[] {
  const steps: NemesisStep[] = []
  let at = rng.int(2000, 4000)
  while (at < durationMs - 1000) {
    const action = mode === 'mixed' ? rng.pick(['kill9', 'kill9', 'pause', 'storm'] as const) : mode
    if (action === 'kill9') steps.push({ at, action, restartAfterMs: rng.int(0, 2500) })
    else if (action === 'pause') steps.push({ at, action, pauseMs: rng.int(500, 6000) })
    else
      steps.push({
        at,
        action: 'storm',
        gapsMs: Array.from({ length: rng.int(3, 6) }, () => rng.int(150, 1500)),
      })
    at += rng.int(4000, 9000)
  }
  return steps
}
