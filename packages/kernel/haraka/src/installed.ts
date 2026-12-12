import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Imports `name` as the install at `root` resolves it (its own node_modules), else as this package does. This
 * package's own modules come from this copy: in an install that has Haraka v3 as a dependency, `haraka` is v3.
 */
export async function importInstalled(name: string, root: string | null): Promise<unknown> {
  if (name === 'haraka' || name.startsWith('haraka/')) return import(name)
  let url: string
  try {
    url = pathToFileURL(createRequire(path.join(root ?? process.cwd(), 'package.json')).resolve(name)).href
  } catch {
    url = name
  }
  return import(url)
}
