import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, it } from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-open-race-'))
after(() => fs.rmSync(dir, { recursive: true, force: true }))

// several workers (smtp.ini nodes > 0) open one new directory.sqlite at the same moment
it('processes opening a new directory database together all succeed', async () => {
  const src = path.resolve(import.meta.dirname, '../../src/auth/directory/sqlite.ts')
  for (let round = 0; round < 3; round++) {
    const file = path.join(dir, `directory-${round}.sqlite`)
    const code = `const { openSqliteDb } = await import(${JSON.stringify(src)}); openSqliteDb(${JSON.stringify(file)})`
    const runs = Array.from({ length: 8 }, () =>
      exec(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, NODE_V8_COVERAGE: '' } }),
    )
    const failed = (await Promise.allSettled(runs)).filter((r) => r.status === 'rejected')
    assert.deepEqual(
      failed.map((r) => String((r as PromiseRejectedResult).reason).slice(0, 200)),
      [],
    )
  }
})
