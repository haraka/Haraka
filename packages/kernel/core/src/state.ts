import type { PluginName } from './ids.ts'
import type { JsonValue } from './util.ts'

export type NoteScope = 'server' | 'session' | 'transaction'

/** A typed note key. Values are JSON so transaction notes survive the queue file (01 §10 C3). */
export interface NoteKey<T extends JsonValue> {
  readonly name: string
  readonly scope: NoteScope
  readonly init?: () => T
  /** Phantom field carrying T; never set. */
  readonly type?: T
}

export const defineNote = <T extends JsonValue>(name: string, scope: NoteScope, init?: () => T): NoteKey<T> =>
  init === undefined ? { name, scope } : { name, scope, init }

export interface Notes {
  get<T extends JsonValue>(key: NoteKey<T>): T | undefined
  /** Returns the value, creating it with `key.init` first when absent. */
  ensure<T extends JsonValue>(key: NoteKey<T>): T
  set<T extends JsonValue>(key: NoteKey<T>, value: T): void
  delete(key: NoteKey<JsonValue>): boolean
  /**
   * The `haraka-notes` object v3 plugins read and write. Typed keys live in it under `key.name`, so native and legacy
   * plugins share one store. Untyped access is the legacy path only.
   */
  readonly legacy: Record<string, unknown>
}

/** One plugin's entry in a results store; the haraka-results shape. Check findings are stored as top-level keys. */
export interface ResultEntry {
  readonly pass: readonly string[]
  readonly fail: readonly string[]
  readonly skip: readonly string[]
  readonly err: readonly string[]
  readonly msg: readonly string[]
  readonly [key: string]: unknown
}

export interface ResultInput {
  pass?: string | readonly string[]
  fail?: string | readonly string[]
  skip?: string | readonly string[]
  err?: string | Error
  msg?: string
  /** Also log the collated line (once, at info). */
  emit?: boolean
  [key: string]: unknown
}

/** A stored value equal to a string, number or boolean, or a string the RegExp matches. */
export type ResultSearch = string | number | boolean | RegExp

/** The haraka-results API over session or transaction results, readable by every plugin. */
export interface ResultStore {
  add(plugin: PluginName | string, input: ResultInput): void
  incr(plugin: PluginName | string, counters: Readonly<Record<string, number>>): void
  push(plugin: PluginName | string, values: Readonly<Record<string, unknown>>): void
  get(plugin: PluginName | string): ResultEntry | undefined
  has(plugin: PluginName | string, list: string, search: ResultSearch): boolean
  collate(plugin: PluginName | string): string | undefined
}

/** `ctx.results`: the same store with the calling plugin bound (00 §4.3). */
export interface PluginResults {
  add(input: ResultInput): void
  incr(counters: Readonly<Record<string, number>>): void
  push(values: Readonly<Record<string, unknown>>): void
  get(): ResultEntry | undefined
  has(list: string, search: ResultSearch): boolean
  /** Read another plugin's results. */
  of(plugin: PluginName | string): ResultEntry | undefined
}
