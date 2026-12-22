import path from 'node:path'

const ABSOLUTE = '@abs'

/** The name of `file` in a set: relative to `root` (`/`-separated) inside it, `@abs/<path>` outside. */
export function toName(root: string, file: string): string {
  const rel = path.relative(root, file)
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
  return outside ? `${ABSOLUTE}${file.split(path.sep).join('/')}` : rel.split(path.sep).join('/')
}

/** The path `toName` named, under `root`. Throws on a name that climbs out of `root`. */
export function fromName(root: string, name: string): string {
  if (name === ABSOLUTE || name.startsWith(`${ABSOLUTE}/`)) return path.resolve(name.slice(ABSOLUTE.length) || '/')
  if (name.split('/').includes('..') || path.isAbsolute(name)) throw new Error(`backup name ${name} leaves the install`)
  return path.join(root, name)
}
