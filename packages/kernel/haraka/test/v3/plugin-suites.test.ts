import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { it } from 'node:test'

/**
 * v3 master's own tests of the bundled plugins (master/, README.md there), unmodified, against this package's copies
 * through @haraka/v3-test-fixtures. Each runs in its own process from master/, as v3's run_tests ran them from its tree.
 */
const master = path.join(import.meta.dirname, 'master')
const register = path.join(import.meta.dirname, 'suites', 'register.ts')

/** v3 tests that cannot pass on v4, each with the reason (docs/reference/v3-plugin-parity.md). */
const notRun = {
  // they drive v3 outbound's in-memory queues (delivery_queue, temp_fail_queue, list_queue over v3 queue files);
  // v4 queues elsewhere and answers STATUS QUEUE with its native status plugin
  tests: ['inspect_queue', 'list_queue', 'discard_from_queue', 'push_email_at_queue'],
  // it imports toobusy-js (WTFPL), which v4 does not install; v4's toobusy is native.
  // queue/smtp_bridge is not shipped: it would store each client's password with the queued mail
  files: ['toobusy.js', 'queue/smtp_bridge.js'],
}

const suites = fs
  .readdirSync(path.join(master, 'test', 'plugins'), { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.js') && !notRun.files.includes(f))
  .map((f) => path.join('test', 'plugins', f))

// v3's block_me test removes the blocklist it appends to in an after() hook that can run before the append lands
const configDir = path.join(master, 'test', 'config')
const removeNewConfigFiles = (before: ReadonlySet<string>) => {
  for (const f of fs.readdirSync(configDir)) if (!before.has(f)) fs.rmSync(path.join(configDir, f), { force: true })
}

it("passes v3 master's tests of the bundled plugins", async (t) => {
  const before = new Set(fs.readdirSync(configDir))
  t.after(() => removeNewConfigFiles(before))
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      `--import=${register}`,
      '--test',
      '--test-reporter=tap',
      ...notRun.tests.map((name) => `--test-skip-pattern=^${name}$`),
      ...suites,
    ],
    // without NODE_TEST_CONTEXT the child reports as a run of its own, not as this test's subtests
    { cwd: master, env: { ...process.env, NODE_TEST_CONTEXT: undefined }, maxBuffer: 64 * 1024 * 1024 },
  )
  const count = (what: string) => Number(new RegExp(`^# ${what} (\\d+)$`, 'm').exec(stdout)?.[1])
  assert.ok(count('tests') > 300, `${count('tests')} tests`)
  assert.equal(count('pass'), count('tests'))
})
