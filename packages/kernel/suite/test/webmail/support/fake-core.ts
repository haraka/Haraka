/** What the JMAP fakes share: a method error and the /changes window over a change log. */

export type Obj = Record<string, unknown>

export class MethodError extends Error {
  readonly type: string
  readonly extra: Obj
  constructor(type: string, description?: string, extra: Obj = {}) {
    super(description ?? type)
    this.type = type
    this.extra = extra
  }
}

export interface Change {
  state: number
  id: string
  kind: 'created' | 'updated' | 'destroyed'
  countsOnly: boolean
}

export interface Window {
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: string[]
  readonly updated: string[]
  readonly destroyed: string[]
  /** Every updated id changed only in a way that moves counts (Mailbox/changes `updatedProperties`). */
  readonly countsOnly: boolean
}

/**
 * RFC 8620 §5.2: what changed after `sinceState` (a number as text), whole commits only, an id created and destroyed
 * inside the window in neither list.
 */
export function windowChanges(log: readonly Change[], current: number, args: Obj): Window {
  const since = Number(args.sinceState)
  if (!Number.isInteger(since) || since > current) throw new MethodError('cannotCalculateChanges')
  const max = typeof args.maxChanges === 'number' ? args.maxChanges : Number.POSITIVE_INFINITY
  const window = log.filter((c) => c.state > since).slice(0, max)
  const upTo = window.at(-1)?.state ?? current
  const kinds = new Map<string, { first: Change['kind']; last: Change['kind']; countsOnly: boolean }>()
  for (const c of window) {
    const k = kinds.get(c.id)
    if (k === undefined) kinds.set(c.id, { first: c.kind, last: c.kind, countsOnly: c.countsOnly })
    else {
      k.last = c.kind
      k.countsOnly &&= c.countsOnly
    }
  }
  const created: string[] = []
  const updated: string[] = []
  const destroyed: string[] = []
  let countsOnly = true
  for (const [id, k] of kinds) {
    if (k.last === 'destroyed') {
      if (k.first !== 'created') destroyed.push(id)
    } else if (k.first === 'created') created.push(id)
    else {
      updated.push(id)
      countsOnly &&= k.countsOnly
    }
  }
  return {
    oldState: String(since),
    newState: String(upTo),
    hasMoreChanges: upTo < current,
    created,
    updated,
    destroyed,
    countsOnly,
  }
}
