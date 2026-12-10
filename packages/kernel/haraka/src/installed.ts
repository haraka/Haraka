import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Imports `name` as the install at `root` resolves it (its own node_modules), else as this package does. */
export async function importInstalled(name: string, root: string | null): Promise<unknown> {
  let url: string
  try {
    url = pathToFileURL(createRequire(path.join(root ?? process.cwd(), 'package.json')).resolve(name)).href
  } catch {
    url = name
  }
  return import(url)
}
