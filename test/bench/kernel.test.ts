import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { budgets, formatBudgets, kernelWith, legacyWith, registerKernelBenches } from '../../bench/kernel/cases.ts'

describe('kernel benchmarks', () => {
  it('every case runs and returns what the kernel would', async () => {
    const names: string[] = []
    const pending: unknown[] = []
    await registerKernelBenches({
      group: (_name, fn) => fn(),
      bench: (name, fn) => {
        names.push(name)
        pending.push(fn())
      },
      do_not_optimize: (v) => v,
    })
    await Promise.all(pending)
    assert.ok(names.includes('kernel sync 50') && names.includes('runner legacy 10') && names.includes('config read'))
    const { kernel, session } = kernelWith([() => undefined])
    assert.equal((kernel.decide('helo', session, 'h') as { decision: unknown }).decision, undefined)
    const legacy = legacyWith(2)
    legacy.own()
    assert.equal((legacy.runner.run('helo', legacy.target, undefined) as { retval: number }).retval, 900)
  })

  it('budgets: per hook over own work, the marginal slope and the config read', () => {
    const rows = [
      ['own sync 10', 10],
      ['own sync 50', 50],
      ['kernel sync 10', 200],
      ['kernel sync 50', 600],
      ['own async 50', 1000],
      ['kernel async 50', 3000],
      ['own legacy 50', 100],
      ['runner legacy 50', 1200],
      ['config read', 1],
    ].map(([name, p50_ns]) => ({ name: `kernel/${name}`, p50_ns: p50_ns as number }))
    const b = budgets(rows)
    assert.deepEqual(
      b.map((x) => [Math.round(x.measured_ns), x.ok]),
      [
        [11, true],
        [10, true],
        [40, true],
        [22, true],
        [1, true],
        [190, true],
      ],
    )
    const text = formatBudgets([...rows, { name: 'kernel/x' }])
    assert.match(text, /ok +11\.0 ns {2}<= 20 ns/)
    assert.match(text, /reported/)
    assert.match(
      budgets([])
        .map((x) => String(x.ok))
        .join(),
      /false/,
    )
  })
})
