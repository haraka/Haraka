import fc from 'fast-check'

/**
 * Model-based property test scaffolding: random step sequences against a live system, a snapshot after every step,
 * and a check of each transition. `Sys` can be a server reached over its protocol or an AccountStore built by a
 * factory; the scaffolding only needs these functions.
 */
export interface ModelSpec<Sys, Snap, Step, Fx> {
  start(): Promise<Sys>
  stop(sys: Sys): Promise<void>
  snapshot(sys: Sys): Promise<Snap>
  steps: fc.Arbitrary<Step[]>
  /** runs one step; returns the system to continue with (a restart replaces it) and what the step may change */
  apply(sys: Sys, step: Step, prev: Snap): Promise<{ sys: Sys; effects: Fx }>
  /** every broken invariant between two snapshots */
  check(prev: Snap, next: Snap, effects: Fx, step: Step): string[]
  /** end-of-case checks, e.g. a store verify */
  finish?(sys: Sys): Promise<string[]>
}

export interface ModelRunOptions {
  numRuns?: number
  seed?: number
}

export class ModelFailure extends Error {}

export async function runCase<Sys, Snap, Step, Fx>(spec: ModelSpec<Sys, Snap, Step, Fx>, steps: Step[]): Promise<void> {
  let sys: Sys = await spec.start()
  try {
    let prev = await spec.snapshot(sys)
    for (const step of steps) {
      const applied = await spec.apply(sys, step, prev)
      sys = applied.sys
      const next = await spec.snapshot(sys)
      const failures = spec.check(prev, next, applied.effects, step)
      if (failures.length) throw new ModelFailure(`${failures.join('\n')}\nafter step ${JSON.stringify(step)}`)
      prev = next
    }
    const final = (await spec.finish?.(sys)) ?? []
    if (final.length) throw new ModelFailure(final.join('\n'))
  } finally {
    await spec.stop(sys)
  }
}

/** fast-check shrinks a failing case to a short counterexample; PROPERTY_RUNS and PROPERTY_SEED override the options */
export async function runModel<Sys, Snap, Step, Fx>(
  spec: ModelSpec<Sys, Snap, Step, Fx>,
  opt: ModelRunOptions = {},
): Promise<void> {
  const seed = process.env.PROPERTY_SEED ? Number(process.env.PROPERTY_SEED) : opt.seed
  try {
    await fc.assert(
      fc.asyncProperty(spec.steps, (steps) => runCase(spec, steps)),
      {
        numRuns: Number(process.env.PROPERTY_RUNS ?? opt.numRuns ?? 40),
        ...(seed === undefined ? {} : { seed }),
      },
    )
  } catch (err) {
    // fast-check puts the shrunk counterexample in the message and the broken invariant in `cause`
    throw new ModelFailure(`${(err as Error).message}\n${String((err as Error).cause)}`)
  }
}
