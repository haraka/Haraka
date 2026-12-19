import { HarakaError } from '../errors.ts'
import type { ExtensionPoint, ServiceRef, Services } from '../services.ts'

/** Root services by id. Plugin-scoped refs are resolved per binding by whoever builds the plugin's env. */
export class ServiceRegistry implements Services {
  readonly #impls = new Map<string, unknown>()
  readonly #owners = new Map<string, string>()
  readonly #points = new Map<string, { owner: string; api: unknown }>()

  /** `owner` names the plugin or service providing the ref, so a duplicate says which two it is between. */
  provide<T>(ref: ServiceRef<T>, impl: T, owner?: string): void {
    if (this.#impls.has(ref.id)) {
      const first = this.#owners.get(ref.id)
      const both = [first, owner].filter((o) => o !== undefined)
      throw new HarakaError(
        'SERVICE_DUPLICATE',
        both.length === 2
          ? `service ${ref.id} is provided by ${both[0]} and ${both[1]}`
          : `service ${ref.id} is already provided`,
      )
    }
    this.#impls.set(ref.id, impl)
    if (owner !== undefined) this.#owners.set(ref.id, owner)
  }

  get<T>(ref: ServiceRef<T>): T {
    if (!this.#impls.has(ref.id)) throw new HarakaError('SERVICE_MISSING', `no plugin provides service ${ref.id}`)
    return this.#impls.get(ref.id) as T
  }

  find<T>(ref: ServiceRef<T>): T | undefined {
    return this.#impls.get(ref.id) as T | undefined
  }

  publish<T>(owner: string, point: ExtensionPoint<T>, api: T): void {
    const held = this.#points.get(point.id)
    if (held !== undefined) {
      throw new HarakaError('EXTENSION_POINT_DUPLICATE', `${point.id} is published by ${held.owner} and ${owner}`)
    }
    this.#points.set(point.id, { owner, api })
  }

  /** The API of an extension point for a plugin that declared `extends: [owner]`. */
  extensionPoint<T>(plugin: string, allowed: readonly string[], point: ExtensionPoint<T>): T {
    const held = this.#points.get(point.id)
    if (held === undefined) throw new HarakaError('EXTENSION_POINT_MISSING', `nothing publishes ${point.id}`)
    if (!allowed.includes(held.owner)) {
      throw new HarakaError('EXTENSION_POINT_DENIED', `${plugin} must list ${held.owner} in extends to use ${point.id}`)
    }
    return held.api as T
  }
}
