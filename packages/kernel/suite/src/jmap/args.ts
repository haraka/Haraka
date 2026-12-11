import { MethodError } from './errors.ts'

/** Method arguments as parsed JSON. */
export type Args = Readonly<Record<string, unknown>>

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const bad = (name: string, want: string) => new MethodError('invalidArguments', `${name} must be ${want}`)

export function str(args: Args, name: string): string {
  const v = args[name]
  if (typeof v !== 'string') throw bad(name, 'a string')
  return v
}

export function optStr(args: Args, name: string): string | null {
  const v = args[name]
  if (v === undefined || v === null) return null
  if (typeof v !== 'string') throw bad(name, 'a string or null')
  return v
}

export function optBool(args: Args, name: string, fallback: boolean): boolean {
  const v = args[name]
  if (v === undefined || v === null) return fallback
  if (typeof v !== 'boolean') throw bad(name, 'a boolean')
  return v
}

/** RFC 8620 §1.3 `UnsignedInt`: 0 ≤ n ≤ 2^53-1. */
export function optUint(args: Args, name: string): number | null {
  const v = args[name]
  if (v === undefined || v === null) return null
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw bad(name, 'an UnsignedInt')
  return v as number
}

/** RFC 8620 §1.3 `Int`. */
export function optInt(args: Args, name: string): number | null {
  const v = args[name]
  if (v === undefined || v === null) return null
  if (!Number.isSafeInteger(v)) throw bad(name, 'an Int')
  return v as number
}

export function optStrList(args: Args, name: string): string[] | null {
  const v = args[name]
  if (v === undefined || v === null) return null
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw bad(name, 'a list of strings')
  return v
}

export function optObject(args: Args, name: string): Record<string, unknown> | null {
  const v = args[name]
  if (v === undefined || v === null) return null
  if (!isObject(v)) throw bad(name, 'an object')
  return v
}

/** Rejects argument names the method does not define (RFC 8620 §3.6.2 invalidArguments). */
export function only(args: Args, allowed: readonly string[]): void {
  for (const key of Object.keys(args))
    if (!allowed.includes(key)) throw new MethodError('invalidArguments', `unknown argument ${key}`)
}
