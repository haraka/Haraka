import type { OnboardText } from '#admin-ui/onboard-text'
import type { DnsRecord } from '../records.ts'
import { english, say } from '../text.ts'

/** The values of one name and type in a zone (an RRset), in presentation form; TXT unquoted. */
export interface RecordSet {
  readonly name: string
  readonly type: string
  readonly ttl: number
  readonly values: readonly string[]
  /** Cloudflare's proxy (orange cloud) answers with its own addresses, which mail and clients cannot use. */
  readonly proxied?: boolean
}

/**
 * `create`/`update` apply as they are (an update replaces only values this server published); a `conflict` replaces
 * someone else's values and applies only once accepted; `manual` names are outside the zone.
 */
export type ChangeKind = 'create' | 'update' | 'unchanged' | 'conflict' | 'manual'

export interface PlannedChange {
  readonly id: string
  readonly kind: ChangeKind
  readonly record: DnsRecord
  /** What the zone has now for this record. */
  readonly found: readonly string[]
  /** The value written: the record's, or for an SPF conflict the merge. */
  readonly value: string
  /** Values of this name and type the change replaces. */
  readonly replaces: readonly string[]
  /** Sets of another type at the name the change deletes (a CNAME shares its name with nothing). */
  readonly removes: readonly RecordSet[]
  /** English, for API clients; `text` is the same sentence as a message code for the admin UI. */
  readonly reason: string
  readonly text: OnboardText
}

export interface AppliedPlan {
  readonly upserts: readonly RecordSet[]
  readonly deletes: readonly RecordSet[]
  /** `ownedKey`s of the values written, for the ledger of what this server published. */
  readonly written: readonly string[]
  /** `ownedKey`s of the values replaced or deleted. */
  readonly released: readonly string[]
}

const HOSTLIKE = new Set(['MX', 'SRV', 'CNAME'])

/** Compares values as DNS does: host names case-insensitive, absolute or not. */
function norm(type: string, value: string): string {
  const v = value.trim()
  return HOSTLIKE.has(type) ? v.toLowerCase().replace(/(?<=\S)\.$/, '') : type === 'TXT' ? v : v.toLowerCase()
}

const lower = (name: string) => name.toLowerCase().replace(/\.$/, '')

export const ownedKey = (type: string, name: string, value: string): string =>
  `${type} ${lower(name)} ${norm(type, value)}`

/** The TXT record kind (`v=spf1`, `v=dmarc1`, `path=`); values of one kind at a name replace each other. */
function txtKind(value: string): string {
  const v = value.trim().toLowerCase()
  if (v.startsWith('path=')) return 'path='
  return /^v=[a-z0-9]+/.exec(v)?.[0] ?? v
}

const isAll = (t: string) => /^[-~?+]?all$/i.test(t)

/** One SPF record from several: every existing term, then this server's missing mechanisms; the existing `all` wins. */
export function mergeSpf(existing: readonly string[], wanted: string): string {
  const terms = (v: string) => v.trim().split(/\s+/).slice(1)
  const have = existing.flatMap(terms)
  const all = have.find(isAll) ?? terms(wanted).find(isAll)
  const mechanisms = [...new Set(have.filter((t) => !isAll(t) && !t.includes('=')))]
  const lowered = new Set(mechanisms.map((t) => t.toLowerCase()))
  const added = terms(wanted).filter((t) => !isAll(t) && !lowered.has(t.toLowerCase()))
  const modifiers = [...new Set(have.filter((t) => t.includes('=')))]
  const redirect = modifiers.some((m) => m.toLowerCase().startsWith('redirect='))
  // RFC 7208 §6.1: redirect= is ignored when the record has an `all`
  return ['v=spf1', ...mechanisms, ...added, ...modifiers, ...(redirect && !have.some(isAll) ? [] : [all])].join(' ')
}

/** The reason of a change: the English sentence and the message code. */
const reasoned = (text: OnboardText): Pick<PlannedChange, 'reason' | 'text'> => ({ reason: english(text), text })

function conflictReason(r: DnsRecord, found: readonly string[], value: string): OnboardText {
  const shown = found.join(', ')
  if (r.type === 'MX') {
    const exchanges = found.map((f) => lower(f.split(/\s+/)[1] ?? f))
    return exchanges.every((e) => e === '')
      ? say('plan.conflict.mx-null', { name: r.name })
      : say('plan.conflict.mx', { name: r.name, exchanges: exchanges.join(', ') })
  }
  if (r.type === 'TXT' && txtKind(r.value) === 'v=spf1') {
    const kept = [...new Set(found.flatMap((f) => f.trim().split(/\s+/).slice(1)))].filter((t) => !isAll(t))
    const added = value
      .split(/\s+/)
      .slice(1)
      .filter((t) => !isAll(t) && !kept.includes(t))
    return say('plan.conflict.spf', {
      count: found.length,
      found: shown,
      kept: kept.join(' '),
      added: added.length ? added.join(' ') : say('plan.nothing-new'),
    })
  }
  if (r.type === 'TXT' && txtKind(r.value) === 'v=dmarc1') return say('plan.conflict.dmarc', { found: shown })
  return say('plan.conflict.other', { name: r.name, type: r.type, found: shown })
}

/**
 * What publishing `desired` to `zone` changes, record by record. `owned` holds the `ownedKey`s of the values this
 * server published before: those it may replace without asking. It never plans to remove anything else unasked.
 */
export function planChanges(
  desired: readonly DnsRecord[],
  zone: string,
  sets: readonly RecordSet[],
  owned: ReadonlySet<string>,
): PlannedChange[] {
  const apex = lower(zone)
  const at = (name: string) => sets.filter((s) => lower(s.name) === lower(name))
  const wantedValues = new Map<string, Set<string>>()
  for (const r of desired) {
    const k = `${lower(r.name)} ${r.type}`
    wantedValues.set(k, (wantedValues.get(k) ?? new Set()).add(norm(r.type, r.value)))
  }
  const claimed = new Set<string>()
  const isOwned = (s: RecordSet, v: string) => owned.has(ownedKey(s.type, s.name, v))

  return desired.map((r): PlannedChange => {
    const base = { id: r.id, record: r, value: r.value, replaces: [] as string[], removes: [] as RecordSet[] }
    const name = lower(r.name)
    if (name !== apex && !name.endsWith(`.${apex}`))
      return {
        ...base,
        kind: 'manual',
        found: [],
        ...reasoned(say('plan.manual', { name: r.name, zone: apex })),
      }
    const here = at(name)
    const blocking = here.filter((s) => (r.type === 'CNAME') !== (s.type === 'CNAME') && s.values.length > 0)
    const same = here.find((s) => s.type === r.type)
    const values = same?.values ?? []
    const want = norm(r.type, r.value)
    const mates =
      r.type === 'TXT'
        ? values.filter((v) => txtKind(v) === txtKind(r.value))
        : values.filter((v) => !wantedValues.get(`${name} ${r.type}`)?.has(norm(r.type, v)))
    const present = values.some((v) => norm(r.type, v) === want)

    if (blocking.length) {
      const mine = blocking.every((s) => s.values.every((v) => isOwned(s, v)))
      const found = blocking.flatMap((s) => s.values.map((v) => `${s.type} ${v}`))
      return {
        ...base,
        kind: mine ? 'update' : 'conflict',
        found,
        removes: blocking,
        ...reasoned(
          mine
            ? say('plan.replaces-owned', { found: found.join(', ') })
            : say('plan.cname-conflict', { name: r.name, found: found.join(', '), type: r.type, value: r.value }),
        ),
      }
    }
    if (r.type === 'TXT' && txtKind(r.value) === 'v=spf1' && mates.length === 1 && same)
      return planSpf(base, r, same, mates[0] as string, owned)
    if (present && same?.proxied)
      return {
        ...base,
        kind: 'conflict',
        found: values,
        replaces: [r.value],
        ...reasoned(say('plan.proxied', { name: r.name })),
      }
    if (present && (r.type !== 'TXT' || mates.length === 1))
      return { ...base, kind: 'unchanged', found: values, ...reasoned(say('plan.unchanged')) }
    if (present || (r.type === 'TXT' && mates.length > 1)) {
      // several records of one kind (two SPF records) are an error at receivers: one merged record replaces them
      const value = txtKind(r.value) === 'v=spf1' ? mergeSpf(mates, r.value) : r.value
      return {
        ...base,
        kind: 'conflict',
        found: mates,
        value,
        replaces: mates,
        ...reasoned(conflictReason(r, mates, value)),
      }
    }
    const extras = r.type === 'TXT' ? mates : mates.filter((v) => !claimed.has(`${name} ${r.type} ${v}`))
    for (const v of extras) claimed.add(`${name} ${r.type} ${v}`)
    if (extras.length === 0) return { ...base, kind: 'create', found: values, reason: r.purpose, text: r.purposeText }
    if (same && extras.every((v) => isOwned(same, v)))
      return {
        ...base,
        kind: 'update',
        found: values,
        replaces: extras,
        ...reasoned(say('plan.replaces-owned', { found: extras.join(', ') })),
      }
    const value = r.type === 'TXT' && txtKind(r.value) === 'v=spf1' ? mergeSpf(extras, r.value) : r.value
    return {
      ...base,
      kind: 'conflict',
      found: extras,
      value,
      replaces: extras,
      ...reasoned(conflictReason(r, extras, value)),
    }
  })
}

const spfTerms = (v: string) => v.trim().split(/\s+/).slice(1)
/** A ledger key for one SPF term this server added: a merged record also holds the domain's own terms. */
export const spfTermKey = (name: string, term: string) => `SPF ${lower(name)} ${term.toLowerCase()}`
const sameTerms = (a: string, b: string) =>
  spfTerms(a)
    .map((t) => t.toLowerCase())
    .sort()
    .join(' ') ===
  spfTerms(b)
    .map((t) => t.toLowerCase())
    .sort()
    .join(' ')

/**
 * One SPF record at the name. The target is the record without the terms this server added before (an old address),
 * merged with this server's terms: the domain's own includes stay. Someone else's record that already covers this
 * server is left alone, as the doctor accepts it.
 */
function planSpf(
  base: Pick<PlannedChange, 'id' | 'record' | 'removes'>,
  r: DnsRecord,
  set: RecordSet,
  current: string,
  owned: ReadonlySet<string>,
): PlannedChange {
  const mine = owned.has(ownedKey('TXT', set.name, current))
  const kept = spfTerms(current).filter((t) => !(mine && owned.has(spfTermKey(r.name, t))))
  const value = mergeSpf([['v=spf1', ...kept].join(' ')], r.value)
  const change = { ...base, found: [current], value, replaces: [current] }
  if (sameTerms(value, current))
    return { ...change, kind: 'unchanged', value: current, replaces: [], ...reasoned(say('plan.unchanged')) }
  if (mine) return { ...change, kind: 'update', ...reasoned(say('plan.spf-updates', { current, value })) }
  const have = new Set(spfTerms(current).map((t) => t.toLowerCase()))
  const covered = spfTerms(r.value).every((t) => isAll(t) || have.has(t.toLowerCase()))
  if (covered)
    return {
      ...change,
      kind: 'unchanged',
      value: current,
      replaces: [],
      ...reasoned(say('plan.spf-covered')),
    }
  return { ...change, kind: 'conflict', ...reasoned(conflictReason(r, [current], value)) }
}

/**
 * The writes for a plan: the creates and updates, and the conflicts in `accepted` (by record id). Each changed set is
 * written whole (its other values kept); deletions come first, since a CNAME's name must be free before it is added.
 */
export function applyPlan(
  plan: readonly PlannedChange[],
  accepted: ReadonlySet<string>,
  sets: readonly RecordSet[],
): AppliedPlan {
  const work = new Map<string, { name: string; type: string; ttl: number; values: string[] }>()
  const deletes: RecordSet[] = []
  const written: string[] = []
  const released: string[] = []
  for (const c of plan) {
    if (!(c.kind === 'create' || c.kind === 'update' || (c.kind === 'conflict' && accepted.has(c.id)))) continue
    const r = c.record
    for (const s of c.removes) {
      deletes.push(s)
      released.push(...s.values.map((v) => ownedKey(s.type, s.name, v)))
    }
    const k = `${lower(r.name)} ${r.type}`
    const existing = c.removes.length ? undefined : sets.find((s) => `${lower(s.name)} ${s.type}` === k)
    const set = work.get(k) ?? {
      name: r.name,
      type: r.type,
      ttl: existing?.ttl ?? r.ttl,
      values: [...(existing?.values ?? [])],
    }
    const drop = new Set(c.replaces.map((v) => norm(r.type, v)))
    set.values = set.values.filter((v) => !drop.has(norm(r.type, v)))
    released.push(...c.replaces.map((v) => ownedKey(r.type, r.name, v)))
    if (!set.values.some((v) => norm(r.type, v) === norm(r.type, c.value))) set.values.push(c.value)
    written.push(ownedKey(r.type, r.name, c.value))
    if (r.type === 'TXT' && txtKind(r.value) === 'v=spf1') {
      written.push(
        ...spfTerms(r.value)
          .filter((t) => !isAll(t))
          .map((t) => spfTermKey(r.name, t)),
      )
      released.push(
        ...c.replaces
          .flatMap(spfTerms)
          .filter((t) => !isAll(t))
          .map((t) => spfTermKey(r.name, t)),
      )
    }
    work.set(k, set)
  }
  return { upserts: [...work.values()], deletes, written, released: released.filter((k) => !written.includes(k)) }
}
