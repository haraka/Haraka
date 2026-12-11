import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { it } from 'node:test'
import { createSqliteDriver } from '#store-sqlite'
import {
  type GroupwareCrashTarget,
  groupwareCrashTest,
  groupwareHostTarget,
  groupwareProcessTarget,
} from '../../../../../conformance/store/groupware-crash.ts'
import { ensureSqliteAccount } from '../../../../../conformance/store/groupware-sqlite.ts'

const host = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'conformance', 'store', 'sqlite-host.ts')
const ITERATIONS = Number(process.env.CRASH_ITERATIONS ?? 10)

async function run(name: string, target: (dir: string) => GroupwareCrashTarget, prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  try {
    const result = await groupwareCrashTest(target(dir), { iterations: ITERATIONS })
    assert.deepEqual(result.failures, [])
    assert.equal(result.iterations, ITERATIONS)
    // the kit kills only after an acknowledged PUT in each iteration
    assert.ok(result.counts.put >= ITERATIONS, JSON.stringify(result.counts))
    process.stdout.write(`# ${name}: ${JSON.stringify(result)}\n`)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

it(`groupware: kill -9 of a process running store-sqlite in-process: ${ITERATIONS} iterations`, () =>
  run('groupware crash', (dir) => groupwareHostTarget(host, dir), 'haraka-d3-crash-'))

it(`groupware: kill -9 of a store process under a protocol process: ${ITERATIONS} iterations`, () =>
  run(
    'groupware store-process crash',
    (dir) =>
      groupwareProcessTarget(dir, async () => {
        const driver = createSqliteDriver({ dir: path.join(dir, 'meta') })
        return {
          groupware: driver.groupware,
          ensureAccount: ensureSqliteAccount(() => driver),
          close: () => driver.close(),
        }
      }),
    'h4gc-',
  ))
