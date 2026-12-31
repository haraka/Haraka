import { type InspectOptions, inspect } from 'node:util'
import HarakaNotes from '@haraka/notes'
import type { JsonValue } from '../util.ts'
import type { NoteKey, Notes, NoteScope } from '../state.ts'

const RESERVED = new Set<PropertyKey>(['get', 'set', 'ensure', 'delete', 'legacy'])

const reserved = (name: PropertyKey): TypeError =>
  new TypeError(`"${String(name)}" is reserved for the notes API and cannot be a note name`)

const isPath = (key: unknown): key is string | readonly string[] => typeof key === 'string' || Array.isArray(key)

/**
 * Property access, `in`, `delete` and key listing go to the legacy store; the API names answer from the target. The
 * target keeps the API as plain closures because a method called through the Proxy has the Proxy as `this`.
 */
const storeTraps: ProxyHandler<Notes> = {
  get: (api, name) => (RESERVED.has(name) ? api[name as 'get'] : api.legacy[name as string]),
  set(api, name, value) {
    if (RESERVED.has(name)) throw reserved(name)
    api.legacy[name as string] = value
    return true
  },
  has: (api, name) => RESERVED.has(name) || Reflect.has(api.legacy, name),
  deleteProperty(api, name) {
    if (RESERVED.has(name)) throw reserved(name)
    return Reflect.deleteProperty(api.legacy, name)
  },
  defineProperty(api, name, descriptor) {
    if (RESERVED.has(name)) throw reserved(name)
    return Reflect.defineProperty(api.legacy, name, descriptor)
  },
  ownKeys: (api) => Reflect.ownKeys(api.legacy).filter((name) => !RESERVED.has(name)),
  getOwnPropertyDescriptor: (api, name) =>
    RESERVED.has(name) ? undefined : Reflect.getOwnPropertyDescriptor(api.legacy, name),
}

/**
 * Notes over one haraka-notes object. `legacy` is that object, so a v3 plugin's `connection.notes.x`, a native
 * plugin's `notes.x` and its `notes.get(key)` share one store; pass the compat layer's object to share it.
 */
export function createNotes(scope: NoteScope, legacy: HarakaNotes = new HarakaNotes()): Notes {
  const check = (key: NoteKey<JsonValue>): void => {
    if (key.scope !== scope) throw new TypeError(`note ${key.name} is ${key.scope}-scoped, not ${scope}`)
  }
  const api = {
    legacy,
    [inspect.custom]: (_depth: number, options: InspectOptions) => inspect(legacy, options),
    get(key: NoteKey<JsonValue> | string | readonly string[]): unknown {
      if (isPath(key)) return legacy.get(key as string | string[])
      check(key)
      return legacy[key.name]
    },
    set(key: NoteKey<JsonValue> | string | readonly string[], value: unknown, onlyWhenUndefined?: boolean): void {
      if (isPath(key)) {
        legacy.set(key as string | string[], value, onlyWhenUndefined)
        return
      }
      check(key)
      legacy[key.name] = value
    },
    ensure(key: NoteKey<JsonValue>): JsonValue {
      check(key)
      if (!(key.name in legacy)) {
        if (key.init === undefined) throw new TypeError(`note ${key.name} has no init`)
        legacy[key.name] = key.init()
      }
      return legacy[key.name] as JsonValue
    },
    delete(key: NoteKey<JsonValue>): boolean {
      check(key)
      if (!(key.name in legacy)) return false
      delete legacy[key.name]
      return true
    },
  }
  return new Proxy(api as unknown as Notes, storeTraps)
}
