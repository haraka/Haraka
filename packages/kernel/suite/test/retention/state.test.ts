import assert from 'node:assert/strict'
import { it } from 'node:test'
import {
  type AuditAction,
  createMemoryArchive,
  createRetentionState,
  type Hold,
  listAll,
  type RunReport,
} from '#retention'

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

it('keeps released holds apart: the active list reads only the holds still in force', async () => {
  const archive = createMemoryArchive()
  const state = createRetentionState(archive)
  const hold = (id: string, releasedAt: number | null): Hold => ({
    id,
    scope: { type: 'tenant', tenant: 't1' } as Hold['scope'],
    reason: 'r',
    createdAt: 0,
    createdBy: 'a',
    releasedAt,
    releasedBy: releasedAt === null ? null : 'a',
  })
  for (const id of ['h1', 'h2', 'h3']) await state.putHold(hold(id, null))
  for (const id of ['h1', 'h3']) await state.putHold(hold(id, 5))
  assert.deepEqual(
    (await state.activeHolds()).map((h) => h.id),
    ['h2'],
  )
  assert.deepEqual(await listAll(archive, 'state/holds/'), ['state/holds/h2.json'])
  assert.deepEqual((await state.holds()).map((h) => `${h.id}:${h.releasedAt}`).sort(), ['h1:5', 'h2:null', 'h3:5'])
})
