import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = path.resolve(root, '../../../node_modules/typescript/bin/tsc')

/** The archive script (ui/) and its Playwright test (e2e/) are outside the root `tsc` check, which has no DOM types. */
test('tsc -p tsconfig.json', async () => {
  const run = await promisify(execFile)(process.execPath, [tsc, '-p', path.join(root, 'tsconfig.json')]).catch(
    (e: { stdout: string; code: number }) => e,
  )
  assert.equal('code' in run ? run.code : 0, 0, 'stdout' in run ? run.stdout : '')
})
