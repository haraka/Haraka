import { type Address, type AnyPluginDefinition, HarakaError, type KernelPlugin } from '@haraka/core'
import { type DeliveryAttempt, routedByDns } from '@haraka/queue'

/** `delivery`: queued for outbound, routed by its owner's `get_mx`. `discard` and `outbound` are core's. */
export type LaneKind = 'delivery' | 'discard' | 'outbound'

export interface Lane {
  /** The owning plugin's name. */
  readonly name: string
  readonly kind: LaneKind
  /** null for core's lanes. */
  readonly owner: string | null
}

const CORE_LANES: readonly Lane[] = [
  { name: 'discard', kind: 'discard', owner: null },
  { name: 'outbound', kind: 'outbound', owner: null },
]

/** The registered lanes (haraka/Haraka#3709, docs/reference/routing-lanes.md): core's, and one per plugin with a `lane` spec. */
export class Lanes {
  readonly #byName = new Map<string, Lane>(CORE_LANES.map((l) => [l.name, l]))

  constructor(defs: readonly Pick<AnyPluginDefinition, 'name' | 'lane'>[] = []) {
    for (const def of defs) {
      if (def.lane === undefined) continue
      const taken = this.#byName.get(def.name)
      if (taken?.owner === def.name) continue
      if (taken !== undefined) throw new HarakaError('CONFIG_INVALID', `plugin ${def.name} names a lane of core`)
      this.#byName.set(def.name, { name: def.name, kind: 'delivery', owner: def.name })
    }
  }

  get(name: string): Lane | undefined {
    return this.#byName.get(name)
  }

  owns(plugin: string): boolean {
    return this.#byName.get(plugin)?.owner === plugin
  }
}

/** The lane a recipient's Address carries, as v3 core tags it (`rcpt.lane`, `rcpt.lane_key`). */
export interface Laned {
  lane?: string
  lane_key?: string
}

/**
 * Tags a recipient with the lane of the plugin that accepted it: the lane the accept names, else the plugin's own.
 * Only the accepting plugin's answer counts, so a lane another plugin left on the Address is cleared. Returns why the
 * named lane can't be used, for a 450.
 */
export function assignLane(
  lanes: Lanes,
  rcpt: Address,
  acceptedBy: string | undefined,
  accept: { readonly lane?: string; readonly key?: string },
  warn: (msg: string) => void,
): string | undefined {
  const tagged = rcpt as Address & Laned
  delete tagged.lane
  delete tagged.lane_key
  if (acceptedBy === undefined) return
  const name = accept.lane ?? (lanes.owns(acceptedBy) ? acceptedBy : undefined)
  if (name === undefined) {
    if (accept.key !== undefined) warn(`${acceptedBy}: ignored key for ${rcpt.format()}: name a lane, or register one`)
    return
  }
  const unavailable = laneUnavailable(lanes, name)
  if (unavailable !== undefined) return unavailable
  tagged.lane = name
  if (accept.key !== undefined) tagged.lane_key = accept.key
}

const laneUnavailable = (lanes: Lanes, name: unknown): string | undefined =>
  typeof name === 'string' && lanes.get(name) !== undefined ? undefined : `lane ${String(name)} is not available`

/** v4 keeps a key as text: an object key reaches `get_mx` as its JSON. */
export const textKey = (key: unknown): string => (typeof key === 'string' ? key : JSON.stringify(key))

/**
 * Moves an accepted recipient to `lane` with `key` (none: no key), checked as a `rcpt` accept's lane is. Returns why it
 * can't, and then the recipient keeps its lane and key.
 */
export function setLane(lanes: Lanes, rcpt: Address, lane: unknown, key: string | undefined): string | undefined {
  const unavailable = laneUnavailable(lanes, lane)
  if (unavailable !== undefined) return unavailable
  const tagged = rcpt as Address & Laned
  tagged.lane = lane as string
  if (key === undefined) delete tagged.lane_key
  else tagged.lane_key = key
}

const laneOf = (a: Address) => (a as Address & Laned).lane

/** Takes the recipients in `discard` out of the message; returns them. */
export function dropDiscarded(txn: { rcpt_to: Address[] }): Address[] {
  const discarded = txn.rcpt_to.filter((a) => laneOf(a) === 'discard')
  if (discarded.length > 0) txn.rcpt_to = txn.rcpt_to.filter((a) => laneOf(a) !== 'discard')
  return discarded
}

/** Outbound groups recipients by lane, key and domain, so a queue item holds one lane. */
export const deliveryGroups = (rcpts: readonly Address[]): Address[][] => {
  const groups = new Map<string, Address[]>()
  for (const a of rcpts) {
    const t = a as Address & Laned
    const key = JSON.stringify([t.lane ?? null, t.lane_key ?? null, String(a.host).toLowerCase()])
    groups.set(key, [...(groups.get(key) ?? []), a])
  }
  return [...groups.values()]
}

/** The plugins that expanded an alias target to itself: they don't check it again (haraka/Haraka#3710). */
const skippedRcpt = new WeakMap<object, ReadonlySet<string>>()

export function withSkipped<T>(txn: object, skip: ReadonlySet<string> | undefined, fn: () => Promise<T>): Promise<T> {
  if (skip === undefined) return fn()
  skippedRcpt.set(txn, skip)
  return fn().finally(() => skippedRcpt.delete(txn))
}

type Hook = (ctx: { readonly delivery?: DeliveryAttempt; readonly txn?: object | null }, ...args: unknown[]) => unknown

/**
 * Selects the plugins a hook runs, as v3 core's `run_hooks` select does. `get_mx` for a laned queue item runs only its
 * owner's hook: any other plugin's answer would send the mail where the owner never chose. A recipient without a lane
 * or in the `outbound` lane is routed by plugins that own no lane, and `rcpt` skips the plugins `withSkipped` names. The binding stays the loader's
 * object (its prototype), which swaps in each reloaded config.
 */
export function scopeHooks(plugins: readonly KernelPlugin[], lanes: Lanes): KernelPlugin[] {
  return plugins.map((plugin) => {
    const def = plugin.definition
    const hooks = def.kind === 'plugin' ? (def.hooks as Record<string, Hook | undefined> | undefined) : undefined
    if (hooks === undefined) return plugin
    const owner = lanes.owns(def.name)
    const runs: Record<string, (ctx: Parameters<Hook>[0]) => boolean> = {
      get_mx: (ctx) => {
        const lane = ctx.delivery?.item.destination.lane
        return routedByDns(lane) ? !owner : lane === def.name
      },
      rcpt: (ctx) => !(ctx.txn && skippedRcpt.get(ctx.txn)?.has(def.name)),
    }
    if (!Object.keys(runs).some((hook) => hooks[hook] !== undefined)) return plugin
    const scoped: Record<string, Hook | undefined> = { ...hooks }
    for (const [hook, when] of Object.entries(runs)) {
      const fn = hooks[hook]
      if (fn !== undefined) scoped[hook] = (ctx, ...args) => (when(ctx) ? fn(ctx, ...args) : undefined)
    }
    return Object.create(plugin, { definition: { value: { ...def, hooks: scoped } } })
  })
}
