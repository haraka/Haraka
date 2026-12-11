import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = path.resolve(root, '../../../node_modules/typescript/bin/tsc')

/**
 * The browser apps (ui/, with DOM types and JSX) and their Playwright tests (e2e/) are outside the root `tsc` check,
 * which has Node types only; this runs their own configs so `npm run ci` still type-checks them.
 */
for (const config of [
  'ui/webmail/tsconfig.json',
  'e2e/webmail/tsconfig.json',
  'ui/admin-ui/tsconfig.json',
  'e2e/admin-ui/tsconfig.json',
  'ui/lists/tsconfig.json',
]) {
  test(`tsc -p ${config}`, async () => {
    const run = await promisify(execFile)(process.execPath, [tsc, '-p', path.join(root, config)]).catch(
      (e: { stdout: string; code: number }) => e,
    )
    assert.equal('code' in run ? run.code : 0, 0, 'stdout' in run ? run.stdout : '')
  })
}
