import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planNemesis } from '../nemesis-plan.ts'
import { Rng } from '../rng.ts'

test('the same seed plans the same faults', () => {
  assert.deepEqual(planNemesis(new Rng(1), 60_000, 'mixed'), planNemesis(new Rng(1), 60_000, 'mixed'))
  assert.notDeepEqual(planNemesis(new Rng(1), 60_000, 'mixed'), planNemesis(new Rng(2), 60_000, 'mixed'))
})

test('steps are ordered, start after warm-up, and end before the run does', () => {
  const steps = planNemesis(new Rng(5), 60_000, 'mixed')
  assert.ok(steps.length >= 4)
  assert.ok((steps[0]?.at ?? 0) >= 2000)
  assert.ok(steps.every((s, i) => i === 0 || s.at > (steps[i - 1]?.at ?? 0)))
  assert.ok(steps.every((s) => s.at < 59_000))
})

test('a single-fault mode plans only that fault; mixed plans all three', () => {
  assert.ok(planNemesis(new Rng(3), 120_000, 'kill9').every((s) => s.action === 'kill9'))
  assert.ok(planNemesis(new Rng(3), 120_000, 'pause').every((s) => s.action === 'pause'))
  const kinds = new Set(planNemesis(new Rng(3), 600_000, 'mixed').map((s) => s.action))
  assert.deepEqual([...kinds].sort(), ['kill9', 'pause', 'storm'])
})

test('a run too short for a fault plans none', () => {
  assert.deepEqual(planNemesis(new Rng(1), 3000, 'kill9'), [])
})
