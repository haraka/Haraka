import type { PluginResults, ResultStore } from '../state.ts'

/** `ctx.results`: the store with the calling plugin bound. */
export function bindResults(store: ResultStore, plugin: string): PluginResults {
  return {
    add: (input) => store.add(plugin, input),
    incr: (counters) => store.incr(plugin, counters),
    push: (values) => store.push(plugin, values),
    get: () => store.get(plugin),
    has: (list, search) => store.has(plugin, list, search),
    of: (other) => store.get(other),
  }
}
