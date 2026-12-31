import type { PluginName } from './ids.ts'
import type { JsonValue } from './util.ts'

/** The notes object a key lives in: the server's, a session's or a transaction's. */
export type NoteScope = 'server' | 'session' | 'transaction'

/**
 * A typed note key, declared once at module level with `defineNote`; values are JSON so transaction notes survive the
 * queue file.
 */
export interface NoteKey<T extends JsonValue> {
  /** The name the value is stored under. */
  readonly name: string
  /** Whether the value lives in server, session or transaction notes. */
  readonly scope: NoteScope
  /** Creates the initial value for `notes.ensure`. */
  readonly init?: () => T
  /** Phantom field carrying T; never set. */
  readonly type?: T
}

/**
 * Declares a typed note key; call it once at module level and read and write the value with `notes.get(key)` and
 * `notes.set(key, value)`.
 */
export const defineNote = <T extends JsonValue>(name: string, scope: NoteScope, init?: () => T): NoteKey<T> =>
  init === undefined ? { name, scope } : { name, scope, init }

/**
 * The notes of one scope. `notes.name` reads and writes the same store as `notes.legacy` and the v3 plugins'
 * `notes.name`; typed keys keep their value in it under `key.name`. Values read by name are `unknown`: a typed key is
 * the way to get and set one with a type. `get`, `set`, `ensure`, `delete` and `legacy` are the API: assigning or
 * deleting one as a note name throws. Transaction notes are queued as JSON, so a value that is not JSON is dropped
 * there.
 * @v3 connection.notes
 * @v3 transaction.notes
 * @v3 server.notes
 */
export interface Notes {
  /**
   * Reads or writes a note by name, shared with v3 plugins; the value is `unknown`.
   * @v3 notes.foo
   */
  [name: string]: unknown
  /** The value of a typed key, or undefined when never set. */
  get<T extends JsonValue>(key: NoteKey<T>): T | undefined
  /**
   * The value at a dot path (`'a.b'`) or an array of segments, as haraka-notes reads it; undefined when absent.
   * @v3 notes.get
   */
  get(path: string | readonly string[]): unknown
  /** Returns the value, creating it with `key.init` first when absent. */
  ensure<T extends JsonValue>(key: NoteKey<T>): T
  /** Sets the value of a typed key. */
  set<T extends JsonValue>(key: NoteKey<T>, value: T): void
  /**
   * Sets the value at a dot path, creating the objects on the way; `undefined` is ignored.
   * @v3 notes.set
   */
  set(path: string | readonly string[], value: unknown, onlyWhenUndefined?: boolean): void
  /** Removes the value of a typed key; true when there was one. */
  delete(key: NoteKey<JsonValue>): boolean
  /**
   * The `haraka-notes` object v3 plugins read and write.
   * @v3 connection.notes
   */
  readonly legacy: Record<string, unknown>
}

/**
 * One plugin's entry in a results store, in the haraka-results shape; the findings of a check are stored as top-level
 * keys.
 */
export interface ResultEntry {
  /** The checks that passed. */
  readonly pass: readonly string[]
  /** The checks that failed. */
  readonly fail: readonly string[]
  /** The checks that were skipped. */
  readonly skip: readonly string[]
  /** The errors a check hit. */
  readonly err: readonly string[]
  /** Free-text messages. */
  readonly msg: readonly string[]
  /** The findings a check stored. */
  readonly [key: string]: unknown
}

/** What `add` takes: lists to append to, counters and any other keys to store. */
export interface ResultInput {
  /** Check names that passed, appended to `pass`. */
  pass?: string | readonly string[]
  /** Check names that failed, appended to `fail`. */
  fail?: string | readonly string[]
  /** Check names that were skipped, appended to `skip`. */
  skip?: string | readonly string[]
  /** An error, appended to `err` by its message; an Error is also logged. */
  err?: string | Error
  /** A free-text message, appended to `msg`. */
  msg?: string
  /** Also log the collated line (once, at info). */
  emit?: boolean
  /** Any other key is stored in the entry as given. */
  [key: string]: unknown
}

/** What `has` looks for: a stored value equal to a string, number or boolean, or a string the RegExp matches. */
export type ResultSearch = string | number | boolean | RegExp

/**
 * The results of every plugin for one session or one transaction, readable by every plugin; the haraka-results API.
 * @v3 connection.results
 * @v3 transaction.results
 */
export interface ResultStore {
  /**
   * Adds to a plugin's results; `plugin` is its name, where v3 took the plugin object (`add(this, {...})`).
   * @v3 connection.results.add
   */
  add(plugin: PluginName | string, input: ResultInput): void
  /**
   * Adds the numbers to the plugin's counters.
   * @v3 connection.results.incr
   */
  incr(plugin: PluginName | string, counters: Readonly<Record<string, number>>): void
  /**
   * Appends the values to lists in the plugin's results.
   * @v3 connection.results.push
   */
  push(plugin: PluginName | string, values: Readonly<Record<string, unknown>>): void
  /**
   * The plugin's results, or undefined.
   * @v3 connection.results.get
   */
  get(plugin: PluginName | string): ResultEntry | undefined
  /**
   * True when the plugin's list holds a value that matches `search`.
   * @v3 connection.results.has
   */
  has(plugin: PluginName | string, list: string, search: ResultSearch): boolean
  /**
   * The plugin's results as one log line.
   * @v3 connection.results.collate
   */
  collate(plugin: PluginName | string): string | undefined
}

/**
 * `ctx.results`: the results store with the calling plugin bound, so each call leaves the plugin out.
 * @v3 connection.results
 */
export interface PluginResults {
  /**
   * Adds to the calling plugin's results; v3 passed the plugin as the first argument.
   * @v3 connection.results.add
   */
  add(input: ResultInput): void
  /**
   * Adds the numbers to the plugin's counters.
   * @v3 connection.results.incr
   */
  incr(counters: Readonly<Record<string, number>>): void
  /**
   * Appends the values to lists in the plugin's results.
   * @v3 connection.results.push
   */
  push(values: Readonly<Record<string, unknown>>): void
  /**
   * The calling plugin's results, or undefined.
   * @v3 connection.results.get
   */
  get(): ResultEntry | undefined
  /**
   * True when the calling plugin's list holds a value that matches `search`.
   * @v3 connection.results.has
   */
  has(list: string, search: ResultSearch): boolean
  /**
   * Another plugin's results, by name.
   * @v3 connection.results.get
   */
  of(plugin: PluginName | string): ResultEntry | undefined
}
