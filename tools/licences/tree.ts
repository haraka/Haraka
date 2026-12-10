import fs from 'node:fs'
import path from 'node:path'

export interface InstalledPackage {
  name: string
  version: string
  /** the SPDX expression, or UNKNOWN when the manifest has none */
  licence: string
  dev: boolean
  path: string
}

interface LockEntry {
  link?: boolean
  version?: string
  license?: string
  /** `devOptional` packages are also optional deps of production code, so only `dev` counts as dev-only */
  dev?: boolean
}

type Manifest = { name?: string; version?: string; license?: unknown; licenses?: unknown }

/** reads `license`, the legacy `{ type }` object and the legacy `licenses` array (alternatives, so joined by OR) */
export function licenceOf(manifest: Manifest): string {
  const typeOf = (v: unknown) => (typeof v === 'string' ? v : (v as { type?: unknown } | null)?.type)
  const single = typeOf(manifest.license)
  if (typeof single === 'string' && single.trim()) return single.trim()
  if (Array.isArray(manifest.licenses)) {
    const types = manifest.licenses.map(typeOf).filter((t): t is string => typeof t === 'string')
    if (types.length) return types.length === 1 ? (types[0] as string) : `(${types.join(' OR ')})`
  }
  return 'UNKNOWN'
}

/**
 * Walks every package in package-lock.json and reads each licence from the package.json on disk (the code that
 * actually runs). Optional packages for other platforms are not installed here; their licence comes from the lock, so
 * the record is the same on every OS and CPU.
 */
export function installedPackages(root = process.cwd()): InstalledPackage[] {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, LockEntry>
  }
  const out: InstalledPackage[] = []
  for (const [rel, entry] of Object.entries(lock.packages)) {
    if (!rel.includes('node_modules/') || entry.link) continue
    const manifestFile = path.join(root, rel, 'package.json')
    const manifest: Manifest = fs.existsSync(manifestFile)
      ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
      : { version: entry.version, license: entry.license }
    const name = manifest.name ?? rel.slice(rel.lastIndexOf('node_modules/') + 'node_modules/'.length)
    out.push({
      name,
      version: manifest.version ?? '0.0.0',
      licence: licenceOf(manifest),
      dev: entry.dev === true,
      path: rel,
    })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
}
