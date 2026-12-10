import { registerHooks } from 'node:module'

let registered = false

/**
 * A native plugin in the install's plugins/ directory imports `haraka`. A global install has no `node_modules/haraka`
 * on that file's path, so an import of `haraka` (or `haraka/<entry>`) that Node cannot resolve from its importer is
 * resolved from this package: the server that loads the plugin. An install's own haraka still wins.
 */
export function resolveHarakaImports(): void {
  if (registered) return
  registered = true
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context)
      } catch (err) {
        const own = specifier === 'haraka' || specifier.startsWith('haraka/')
        if (!own || (err as { code?: unknown }).code !== 'ERR_MODULE_NOT_FOUND') throw err
        return next(specifier, { ...context, parentURL: import.meta.url })
      }
    },
  })
}
