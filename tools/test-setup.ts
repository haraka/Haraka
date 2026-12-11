import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import * as adminUi from '../packages/kernel/suite/src/admin-ui/build.ts'
import * as webmail from '../packages/kernel/suite/src/webmail/build.ts'

interface UiDirs {
  readonly webmail: string
  readonly admin: string
}

const APPS: UiDirs = { webmail: webmail.DEFAULT_ASSETS, admin: adminUi.DEFAULT_ASSETS }

/**
 * Builds the browser apps the tests' servers serve. A server started on a package's ui-dist builds it there when it is
 * missing (the webmail's also when stale); test files run in parallel, and one swapping in its build while another
 * server lists the directory makes that server's reads fail. Built once before the run, the directory never changes
 * during it.
 */
export async function buildUis(dirs: UiDirs = APPS): Promise<void> {
  const missing = (dir: string) => !existsSync(path.join(dir, 'index.html'))
  if (missing(dirs.webmail) || (await webmail.uiIsStale(dirs.webmail))) await webmail.buildUi({ outDir: dirs.webmail })
  if (missing(dirs.admin)) await adminUi.buildUi({ outDir: dirs.admin })
}

/** Each app's index.html as `inode:mtime`: a rebuild writes a new one, a removal leaves none. */
async function builtIdentity(dirs: UiDirs): Promise<string> {
  const ids = await Promise.all(
    [dirs.webmail, dirs.admin].map((d) =>
      stat(path.join(d, 'index.html')).then(
        (s) => `${s.ino}:${s.mtimeMs}`,
        () => 'missing',
      ),
    ),
  )
  return ids.join(' ')
}

let built: string | undefined

/** `--test-global-setup` of `npm test`, `test:file` and `test:coverage`. */
export async function globalSetup(dirs: UiDirs = APPS): Promise<void> {
  await buildUis(dirs)
  built = await builtIdentity(dirs)
}

/** Fails the run when a test rebuilt or removed an app after `globalSetup`: the race `buildUis` exists to prevent. */
export async function globalTeardown(
  dirs: UiDirs = APPS,
  err = (text: string) => void process.stderr.write(text),
): Promise<void> {
  if ((await builtIdentity(dirs)) === built) return
  err(
    `a test rebuilt or removed ${dirs.webmail} or ${dirs.admin} during the run; tests build the apps into temporary directories\n`,
  )
  process.exitCode = 1
}
