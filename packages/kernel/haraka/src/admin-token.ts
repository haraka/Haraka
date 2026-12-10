import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** `<root>/admin.token`: the operator token a daemon without `http.ini [admin] token` makes for local tools. */
export const ADMIN_TOKEN_FILE = 'admin.token'

const code = (err: unknown) => (err as NodeJS.ErrnoException).code

/** The token in `<root>/admin.token`, or null when there is none (the CLI side: never creates one). */
export function readAdminToken(root: string): string | null {
  try {
    return fs.readFileSync(path.join(root, ADMIN_TOKEN_FILE), 'utf8').trim() || null
  } catch (err) {
    if (code(err) === 'ENOENT') return null
    throw err
  }
}

/**
 * The install's operator token: read `<root>/admin.token`, or create it (0600, readable only by the user the server
 * runs as). Workers of one install start together, so the file appears whole or not at all: written under a private
 * name, then linked into place, and a worker that loses the race reads the winner's.
 */
export function ensureAdminToken(root: string): string {
  const existing = readAdminToken(root)
  if (existing) return existing
  const file = path.join(root, ADMIN_TOKEN_FILE)
  const token = randomBytes(32).toString('base64url')
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 })
  try {
    fs.linkSync(tmp, file)
    return token
  } catch (err) {
    if (code(err) !== 'EEXIST') throw err
    return readAdminToken(root) as string
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}
