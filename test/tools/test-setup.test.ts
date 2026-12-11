import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import * as adminUi from '../../packages/kernel/suite/src/admin-ui/build.ts'
import * as webmail from '../../packages/kernel/suite/src/webmail/build.ts'
import { buildUis, globalSetup, globalTeardown } from '../../tools/test-setup.ts'

it('the browser apps are built before any test file runs', async () => {
  for (const dir of [webmail.DEFAULT_ASSETS, adminUi.DEFAULT_ASSETS])
    assert.ok(existsSync(path.join(dir, 'index.html')), `${dir} is not built`)
  assert.equal(await webmail.uiIsStale(webmail.DEFAULT_ASSETS), false)
})

it('builds a missing app, rebuilds a stale webmail, and leaves built ones alone', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-test-setup-'))
  const dirs = { webmail: path.join(tmp, 'webmail'), admin: path.join(tmp, 'admin') }
  const built = async () =>
    Promise.all([dirs.webmail, dirs.admin].map(async (d) => (await fs.stat(path.join(d, 'index.html'))).mtimeMs))
  try {
    await buildUis(dirs)
    const first = await built()
    await buildUis(dirs)
    assert.deepEqual(await built(), first)
    await fs.utimes(path.join(dirs.webmail, 'index.html'), 0, 0)
    await buildUis(dirs)
    const [webmailAt, adminAt] = await built()
    assert.ok((webmailAt as number) > 0)
    assert.equal(adminAt, first[1])
  } finally {
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

it('the teardown fails the run when a test rebuilt or removed an app after the setup', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-test-setup-'))
  const dirs = { webmail: path.join(tmp, 'webmail'), admin: path.join(tmp, 'admin') }
  const errors: string[] = []
  const err = (t: string) => void errors.push(t)
  const exitCode = process.exitCode
  try {
    await globalSetup(dirs)
    await globalTeardown(dirs, err)
    assert.deepEqual(errors, [])
    await webmail.buildUi({ outDir: dirs.webmail, minify: false })
    await globalTeardown(dirs, err)
    assert.equal(process.exitCode, 1)
    await fs.rm(dirs.admin, { recursive: true })
    await globalTeardown(dirs, err)
    assert.equal(errors.length, 2)
    assert.match(errors.join(''), /a test rebuilt or removed .*webmail or .*admin during the run/)
  } finally {
    process.exitCode = exitCode
    await fs.rm(tmp, { recursive: true, force: true })
  }
})
