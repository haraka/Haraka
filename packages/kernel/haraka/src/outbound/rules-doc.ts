import { RE2JS } from 're2js'

// Validation shared by the rule documents (shaping rules, bounce rule packs): YAML or JSON, checked key by key.

/**
 * A rule document (shaping rules, a bounce rule pack) or an operator's shaping override that does not validate; `path`
 * names the bad key.
 */
export class ShapingError extends Error {
  readonly path: readonly string[]
  constructor(path: readonly string[], message: string) {
    super(`${path.length ? `${path.join('.')}: ` : ''}${message}`)
    this.path = path
  }
}

export type Obj = Readonly<Record<string, unknown>>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

export function obj(v: unknown, path: readonly string[]): Obj {
  if (v === undefined || v === null) return {}
  if (!isObj(v)) throw new ShapingError(path, 'expected a mapping')
  return v
}

export function known(o: Obj, keys: readonly string[], path: readonly string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new ShapingError([...path, k], 'unknown key')
}

export function int(v: unknown, path: readonly string[], min = 0): number {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min)
    throw new ShapingError(path, `expected an integer >= ${min}`)
  return n
}

export function str(v: unknown, path: readonly string[]): string {
  if (typeof v !== 'string' || v === '') throw new ShapingError(path, 'expected a string')
  return v
}

export function list(v: unknown): readonly unknown[] {
  if (v === undefined || v === null) return []
  return Array.isArray(v) ? v : [v]
}

export function wrap<T>(path: readonly string[], fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    if (err instanceof ShapingError) throw err
    throw new ShapingError(path, (err as Error).message)
  }
}

/** re2js matches in linear time: a rule file may come from anyone, and a remote server writes the text it runs on. */
export function compileRegex(source: string, path: readonly string[]): RE2JS {
  return wrap(path, () => RE2JS.compile(source))
}
