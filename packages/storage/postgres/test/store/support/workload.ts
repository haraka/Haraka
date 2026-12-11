import { randomBytes } from 'node:crypto'
import type { BlobId, MailboxId } from 'haraka/core'
import type { AccountDriver, NewMessage } from 'haraka-suite/store'
import { uidSet } from 'haraka-suite/store'
import { buildFixtureIndex } from '../../../../../../conformance/store/fixture-index.ts'
import { message } from '../../../../../../conformance/store/kit.ts'

/** One mutating call's result: the MODSEQ it got and the UIDs it allocated, per mailbox. */
export interface Outcome {
  readonly op: string
  readonly modseq: string | null
  readonly allocated: readonly (readonly [MailboxId, number])[]
}

export function newMessage(n: string, flags: string[] = []): NewMessage {
  const bytes = Buffer.from(message(n))
  const blob = randomBytes(32).toString('hex') as BlobId
  return { blob, index: buildFixtureIndex(bytes, blob, Date.now()), flags, internalDate: Date.now() }
}

const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)] as T

/** A random mix of append, STORE, MOVE, COPY and EXPUNGE against `boxes`, one call at a time. */
export async function workload(d: AccountDriver, boxes: readonly MailboxId[], ops: number, tag: string) {
  const out: Outcome[] = []
  for (let i = 0; i < ops; i++) {
    const box = pick(boxes)
    const uids = [...(await d.uids(box))]
    const some = uidSet(uids.length ? [pick(uids), pick(uids)] : [1])
    const roll = Math.random()
    if (roll < 0.4 || !uids.length) {
      const n = 1 + Math.floor(Math.random() * 3)
      const r = await d.append(
        box,
        Array.from({ length: n }, (_, j) => newMessage(`${tag}-${i}-${j}`)),
      )
      out.push({ op: 'append', modseq: `${r.modseq}`, allocated: r.uids.map((u) => [box, u] as const) })
    } else if (roll < 0.65) {
      const flag = pick(['\\Seen', '\\Flagged', '\\Deleted', 'work'])
      const r = await d.setFlags(box, some, { op: pick(['add', 'remove'] as const), flags: [flag] }, null)
      out.push({ op: 'store', modseq: r.modseq === null ? null : `${r.modseq}`, allocated: [] })
    } else if (roll < 0.9) {
      const to = pick(boxes)
      const r = await d.copy(box, some, to, Math.random() < 0.7)
      out.push({
        op: 'copy',
        modseq: r.mapping.length ? `${r.modseq}` : null,
        allocated: r.mapping.map(([, u]) => [to, u] as const),
      })
    } else {
      const r = await d.expunge(box, null)
      out.push({ op: 'expunge', modseq: r.modseq === null ? null : `${r.modseq}`, allocated: [] })
    }
  }
  return out
}
