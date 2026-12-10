import type { JsonValue } from '../util.ts'
import type { NoteKey, Notes, NoteScope } from '../state.ts'

class NoteStore implements Notes {
  readonly legacy: Record<string, unknown>
  readonly #scope: NoteScope

  constructor(scope: NoteScope, legacy: Record<string, unknown>) {
    this.#scope = scope
    this.legacy = legacy
  }

  #check(key: NoteKey<JsonValue>): void {
    if (key.scope !== this.#scope) throw new TypeError(`note ${key.name} is ${key.scope}-scoped, not ${this.#scope}`)
  }

  get<T extends JsonValue>(key: NoteKey<T>): T | undefined {
    this.#check(key)
    return this.legacy[key.name] as T | undefined
  }

  ensure<T extends JsonValue>(key: NoteKey<T>): T {
    this.#check(key)
    if (!(key.name in this.legacy)) {
      if (key.init === undefined) throw new TypeError(`note ${key.name} has no init`)
      this.legacy[key.name] = key.init()
    }
    return this.legacy[key.name] as T
  }

  set<T extends JsonValue>(key: NoteKey<T>, value: T): void {
    this.#check(key)
    this.legacy[key.name] = value
  }

  delete(key: NoteKey<JsonValue>): boolean {
    this.#check(key)
    if (!(key.name in this.legacy)) return false
    delete this.legacy[key.name]
    return true
  }
}

/**
 * Typed notes over one plain object. `legacy` is that object, so a v3 plugin's `connection.notes.x` and a native
 * plugin's `notes.get(key)` share one store; pass the compat layer's haraka-notes object to share it.
 */
export function createNotes(scope: NoteScope, legacy: Record<string, unknown> = {}): Notes {
  return new NoteStore(scope, legacy)
}
