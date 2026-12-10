import assert from 'node:assert/strict'
import { it } from 'node:test'
import { type AuditAction, createMemoryArchive, createRetentionState, type RunReport } from '@haraka/retention'

it('lists audit events and runs of one millisecond in the order they were written', async () => {
  const state = createRetentionState(createMemoryArchive())
  const actions: AuditAction[] = ['policy-create', 'hold-create', 'hold-release', 'run', 'export', 'policy-delete']
  for (const action of actions) await state.audit({ at: 1, actor: 'a', action, target: 't', detail: '' })
  assert.deepEqual(
    (await state.auditTrail(10)).map((a) => a.action),
    actions.toReversed(),
  )
  const ids = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']
  for (const id of ids) await state.putRun({ id, startedAt: 1 } as RunReport)
  assert.deepEqual(
    (await state.runs(10)).map((r) => r.id),
    ids.toReversed(),
  )
})
