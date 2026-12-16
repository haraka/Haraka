import type { PatchObject } from '../jscalendar.ts'
import { invalid } from './lines.ts'

type Obj = Record<string, unknown>

/** RFC 6901 segments: `~` as `~0`, `/` as `~1`. */
export const pointer = (...segs: string[]): string =>
  segs.map((s) => s.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')

const segments = (ptr: string): string[] =>
  ptr
    .replace(/^\//, '')
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** `table[key]` for its own keys only: a key from the data such as `constructor` would read Object.prototype. */
export const ownValue = <T>(table: Readonly<Record<string, T>>, key: string): T | undefined =>
  Object.hasOwn(table, key) ? table[key] : undefined

/** An own property also for the key `__proto__`, which an assignment would take as the prototype. */
export function setOwn(target: Obj, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
}

/** The object holding the last segment, or null when a segment is unsafe or a parent is missing or not an object. */
function parentOf(target: Obj, path: readonly string[]): Obj | null {
  if (path.some((seg) => UNSAFE_KEYS.has(seg))) return null
  let obj = target
  for (const seg of path.slice(0, -1)) {
    if (!Object.hasOwn(obj, seg)) return null
    const next = obj[seg]
    if (typeof next !== 'object' || next === null || Array.isArray(next)) return null
    obj = next as Obj
  }
  return obj
}

/**
 * JSPROP (draft-ietf-calext-jscalendar-icalendar §4.2.5, RFC 9555 §3.2.1): sets a value only where the parent exists
 * and the property does not.
 */
export function setIfAbsent(target: Obj, ptr: string, value: unknown): void {
  const path = segments(ptr)
  const parent = parentOf(target, path)
  const last = path.at(-1) as string
  if (parent && !Object.hasOwn(parent, last)) parent[last] = value
}

/** A PatchObject (JSCalendar §1.5.9) applied to a copy; null removes. */
export const applyPatch = <T extends object>(base: T, patch: PatchObject): T =>
  patchShared(structuredClone(base), patch)

/**
 * A PatchObject applied with copies of only the objects on each patched path; everything else stays shared with
 * `base` (and the patch), so the result is for reading. Copying the whole base per override of a large series costs
 * overrides × its size.
 */
export function patchShared<T extends object>(base: T, patch: PatchObject): T {
  const out: Obj = { ...(base as Obj) }
  const copies = new Set<object>([out])
  for (const [ptr, value] of Object.entries(patch)) {
    const path = segments(ptr)
    if (path.some((seg) => UNSAFE_KEYS.has(seg))) throw invalid('recurrence', `patch ${ptr} has no parent`)
    let parent = out
    for (const seg of path.slice(0, -1)) {
      const next = Object.hasOwn(parent, seg) ? parent[seg] : undefined
      if (typeof next !== 'object' || next === null || Array.isArray(next))
        throw invalid('recurrence', `patch ${ptr} has no parent`)
      let own = next as Obj
      if (!copies.has(own)) {
        own = { ...own }
        copies.add(own)
        parent[seg] = own
      }
      parent = own
    }
    const last = path.at(-1) as string
    if (value === null) delete parent[last]
    else parent[last] = value
  }
  return out as T
}
