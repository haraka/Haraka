import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** The haraka package: v3's tree had plugins/ beside these core modules, as this package does. */
const harakaRoot = path.join(import.meta.dirname, '..', '..')

/** v3 core modules that bundled plugins (and v3's tests of them) load by relative path, and their v4 stand-ins. */
const standIns: Record<string, string> = {
  'connection.js': '#v3/connection',
  'domains.mjs': '#v3/domains',
  outbound: '#v3/outbound',
  'outbound/index.js': '#v3/outbound',
  'outbound/queue.js': '#v3/outbound-queue',
}

/** The stand-in for a relative import of a v3 core module from a v3 tree at `root`; undefined for any other import. */
export function v3StandIn(root: string, specifier: string, parentURL: string | undefined): string | undefined {
  if (!specifier.startsWith('.') || !parentURL?.startsWith('file:')) return undefined
  const target = path
    .relative(root, path.resolve(path.dirname(fileURLToPath(parentURL)), specifier))
    .split(path.sep)
    .join('/')
  return Object.hasOwn(standIns, target) ? standIns[target] : undefined
}

const notFound = (err: unknown) => {
  const code = (err as { code?: unknown }).code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

/** Resolves imports of v3 core modules from the v3 tree at `root` to the v3 layer's stand-ins. */
export function standInHook(root: string): Parameters<typeof registerHooks>[0] {
  return {
    resolve(specifier, context, next) {
      try {
        return next(specifier, context)
      } catch (err) {
        const standIn = notFound(err) ? v3StandIn(root, specifier, context.parentURL) : undefined
        if (standIn === undefined) throw err
        return next(standIn, { ...context, parentURL: import.meta.url })
      }
    },
  }
}

let registered = false

/**
 * Since haraka/Haraka#3730 the bundled plugins are ES modules that import v3 core by path (`../outbound/index.js`).
 * This package has no file there, so such an import gets the v3 layer's stand-in, the object `haraka_require` gives.
 */
export function resolveV3CoreImports(): void {
  if (registered) return
  registered = true
  registerHooks(standInHook(harakaRoot))
}
