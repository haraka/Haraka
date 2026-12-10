import path from 'node:path'
import type { AccountId, PrincipalId } from '@haraka/core'
import { normalizeRights } from '@haraka/core'
import { spawnServer } from '../lib/spawn.ts'
import { ipcCaller } from '../store/crash-kit.ts'
import { CAST } from './principals.ts'
import { openWorld, sqliteDirHarness } from './world.ts'

const HOST = path.join(import.meta.dirname, 'crash-host.ts')
const BOXES = ['Team', 'Board', 'Archive'] as const
const GRANTEES: readonly (PrincipalId | 'anyone')[] = [CAST.bob.id, CAST.carol.id, CAST.team.id, 'anyone']
const RIGHTS = ['lr', 'lrs', 'lrswite', null] as const

export interface SharingCrashResult {
  readonly iterations: number
  readonly grants: number
  readonly repaired: number
  readonly failures: readonly string[]
}

/**
 * kill -9 while a process writes ACLs through the sharing service, over and over: every acknowledged grant must
 * survive with its rights (the one in flight may or may not), the store must verify, and `verifyIndex` must repair
 * whatever index rows the kill left behind and then find nothing.
 */
export async function sharingCrashLoop(dir: string, iterations: number): Promise<SharingCrashResult> {
  const acked = new Map<string, string | null>()
  const failures: string[] = []
  let grants = 0
  let repaired = 0
  let seed = 7
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31
    return seed % n
  }
  for (let i = 0; i < iterations; i++) {
    const s = await spawnServer<Record<string, never>>({ command: process.execPath, args: [HOST, dir] })
    const call = ipcCaller(s.child)
    let inflight: { key: string; rights: string | null } | null = null
    const killAt = Date.now() + 20 + random(80)
    while (Date.now() < killAt) {
      const box = BOXES[random(BOXES.length)] as string
      const grantee = GRANTEES[random(GRANTEES.length)] as string
      const rights = RIGHTS[random(RIGHTS.length)] ?? null
      const key = `${box}\u0000${grantee}`
      inflight = { key, rights }
      const pending = call('grant', [box, grantee, rights])
      if (Date.now() + 5 > killAt) {
        s.child.kill('SIGKILL')
        await pending.catch(() => {})
        break
      }
      await pending
      acked.set(key, rights === null ? null : normalizeRights('mailbox', rights))
      inflight = null
      grants++
    }
    if (s.child.exitCode === null && s.child.signalCode === null) {
      const exited = new Promise((r) => s.child.once('exit', r))
      s.child.kill('SIGKILL')
      await exited
    }
    const w = await openWorld(sqliteDirHarness(dir))
    try {
      const store = await w.store.open('alice' as AccountId)
      const boxes = await store.mailboxes()
      for (const [key, rights] of acked) {
        const [box, grantee] = key.split('\u0000') as [string, string]
        const mb = boxes.find((m) => m.name === box)
        const entry = mb && (await store.getAcl(mb.id)).find((e) => e.identifier === grantee)
        const have = entry ? normalizeRights('mailbox', entry.rights) : null
        const maybe = inflight?.key === key ? normalizeRights('mailbox', inflight.rights ?? '') || null : undefined
        if (have !== rights && have !== maybe) failures.push(`${i}: ${box} ${grantee}: ${have}, acked ${rights}`)
        if (inflight?.key === key) acked.set(key, have)
      }
      await store.close()
      const report = await w.store.verify('alice' as AccountId)
      if (!report.ok) failures.push(`${i}: verify ${JSON.stringify(report.problems)}`)
      repaired += (await w.sharing.verifyIndex(['alice' as AccountId], true)).problems.length
      const again = await w.sharing.verifyIndex(['alice' as AccountId], false)
      if (again.problems.length) failures.push(`${i}: index after repair ${JSON.stringify(again.problems)}`)
    } finally {
      await w.close()
    }
  }
  return { iterations, grants, repaired, failures }
}
