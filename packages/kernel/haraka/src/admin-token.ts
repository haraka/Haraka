import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HarakaError } from '#core'

/**
 * `<root>/data/admin.token`: the operator token a daemon without `http.ini [admin] token` makes for local tools. In
 * data/ with the server's other state: a container's install root is often not the server user's.
 */
export const ADMIN_TOKEN_FILE = path.join('data', 'admin.token')

/** Where 4.0.0-alpha.16 and earlier kept it; moved to `ADMIN_TOKEN_FILE` at the next start. */
const OLD_FILE = 'admin.token'

const code = (err: unknown) => (err as NodeJS.ErrnoException).code

function readToken(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8').trim() || null
  } catch (err) {
    if (code(err) === 'ENOENT') return null
    throw err
  }
}

/** The install's token, or null when there is none (the CLI side: never creates one). */
export function readAdminToken(root: string): string | null {
  return readToken(path.join(root, ADMIN_TOKEN_FILE)) ?? readToken(path.join(root, OLD_FILE))
}

const userName = () => {
  try {
    return os.userInfo().username
  } catch {
    // a uid with no passwd entry (a container's --user)
    return `#${process.getuid?.()}`
  }
}

/** Writes `token` to `file` whole (a private name, then a link); a worker that loses the race reads the winner's. */
function link(file: string, token: string): string {
  const dir = path.dirname(file)
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 })
    fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 })
    fs.linkSync(tmp, file)
    return token
  } catch (err) {
    if (code(err) === 'EEXIST') return readToken(file) as string
    if (!['EACCES', 'EPERM', 'EROFS'].includes(code(err) ?? '')) throw err
    throw new HarakaError(
      'CONFIG_INVALID',
      `cannot write ${file}: permission denied (give the user Haraka runs as ${dir}, e.g. sudo install -d -o ${userName()} ${dir}, or set http.ini [admin] token)`,
      { cause: err },
    )
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

/**
 * The install's operator token: read `<root>/data/admin.token`, or create it (0600, readable only by the user the
 * server runs as). One in the install root moves there. Workers of one install start together, so the file appears
 * whole or not at all.
 */
export function ensureAdminToken(root: string): string {
  const file = path.join(root, ADMIN_TOKEN_FILE)
  const existing = readToken(file)
  if (existing) return existing
  const old = path.join(root, OLD_FILE)
  const moved = readToken(old)
  const token = link(file, moved ?? randomBytes(32).toString('base64url'))
  if (moved) {
    try {
      fs.rmSync(old)
    } catch {
      // a root the server may not write keeps the old file; data/ is read first from now on
    }
  }
  return token
}
