import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  ensureImage,
  type Expected,
  fetchSuite,
  main,
  pool,
  report,
  runFile,
  runSuite,
  summarise,
  suiteCommit,
  testFiles,
} from '../../conformance/jmap/run.ts'
import type { FileResult } from '../../conformance/jmap/tap.ts'
import { Sink, tmpDir, writeTree } from '../support/tmp.ts'

const dir = tmpDir('jmap-run')
const log = path.join(dir, 'calls.log')
/** stands in for docker and git: logs its arguments; `exec` prints TAP chosen by the test file's name */
const fake = path.join(dir, 'fake')
fs.writeFileSync(
  fake,
  `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
if (args[0] === 'image') process.stdout.write(process.env.FAKE_IMAGE ?? '')
if (args[0] === 'exec') {
  const file = args.at(-1)
  if (file.includes('slow')) setTimeout(() => {}, 10000)
  else if (file.includes('fail')) { process.stdout.write('not ok 1 - broken\\n1..1\\n'); process.exit(1) }
  else process.stdout.write('ok 1 - fine\\n1..1\\n')
}
`,
)
fs.chmodSync(fake, 0o755)
const calls = () => {
  const text = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
  fs.rmSync(log, { force: true })
  return text
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[])
}

const suite = path.join(dir, 'suite')
writeTree(suite, {
  'lib/jmaptest.pm': '',
  't/basic.t': '',
  't/Mailbox/get/fail.t': '',
  't/Mailbox/README': '',
  't/core/session.t': '',
})

const pass: FileResult = { status: 'pass', exit: 0, tests: 1, failed: 0, failures: [] }
const fail: FileResult = { status: 'fail', exit: 1, tests: 1, failed: 1, failures: ['tests > x'] }
const skip: FileResult = { status: 'skip', exit: 0, tests: 0, failed: 0, skipReason: 'pool', failures: [] }

describe('JMAP-TestSuite runner', () => {
  it('lists the test files, optionally under prefixes', () => {
    assert.deepEqual(testFiles(suite), ['t/Mailbox/get/fail.t', 't/basic.t', 't/core/session.t'])
    assert.deepEqual(testFiles(suite, ['t/core', 't/basic']), ['t/basic.t', 't/core/session.t'])
  })

  it('summarises against the expected failures', () => {
    const expected: Expected[] = [
      { file: 't/a.t', class: 'a', reason: 'bug' },
      { file: 't/b.t', class: 'b', reason: 'cyrus' },
      { file: 't/c.t', class: 'a', reason: 'random order', flaky: true },
      { file: 't/gone.t', class: 'c', reason: 'not run' },
    ]
    const s = summarise({ 't/b.t': pass, 't/a.t': fail, 't/c.t': pass, 't/d.t': fail, 't/e.t': skip }, expected, 'D')
    assert.deepEqual(s.totals, { files: 5, pass: 2, fail: 2, skip: 1 })
    assert.deepEqual(Object.keys(s.files), ['t/a.t', 't/b.t', 't/c.t', 't/d.t', 't/e.t'])
    assert.deepEqual([s.unexpected, s.stale, s.suite.commit, s.date], [['t/d.t'], ['t/b.t'], suiteCommit, 'D'])
    assert.equal(
      report(s, expected),
      '5 files: 2 pass, 2 fail, 1 skip\nFAIL t/a.t (a) bug\n  - tests > x\nFAIL t/d.t UNEXPECTED\n  - tests > x\nSTALE t/b.t: expected to fail, but did not\n',
    )
  })

  it('runs work a few at a time, in order', async () => {
    let running = 0
    let most = 0
    const out = await pool([1, 2, 3, 4, 5], 2, async (n) => {
      most = Math.max(most, ++running)
      await new Promise((r) => setTimeout(r, 6 - n))
      running--
      return n * 10
    })
    assert.deepEqual([out, most], [[10, 20, 30, 40, 50], 2])
    assert.deepEqual(await pool([], 0, async () => 1), [])
  })

  it('clones the suite at the pinned commit only when missing', async () => {
    assert.equal(await fetchSuite(suite, fake), suite)
    assert.deepEqual(calls(), [])
    const fresh = path.join(dir, 'fresh')
    await fetchSuite(fresh, fake)
    assert.deepEqual(
      calls().map((c) => c.slice(2, 4)),
      [
        ['init', '-q'],
        ['fetch', '-q'],
        ['checkout', '-q'],
      ],
    )
  })

  it('builds the Perl image only when missing', async () => {
    process.env.FAKE_IMAGE = 'f540efce44b7\n'
    await ensureImage(suite, fake)
    delete process.env.FAKE_IMAGE
    assert.equal(calls().length, 1)
    await ensureImage(suite, fake)
    const [, build] = calls()
    assert.deepEqual([build?.[0], build?.at(-1)], ['build', suite])
  })

  it('turns one file run into a result, including a hang', async () => {
    assert.equal((await runFile('c', 't/ok.t', fake)).status, 'pass')
    assert.deepEqual((await runFile('c', 't/fail.t', fake)).failures, ['broken'])
    const hung = await runFile('c', 't/slow.t', fake, 300)
    assert.equal(hung.status, 'fail')
    assert.match(hung.diag ?? '', /killed after 300 ms/)
    assert.deepEqual(calls()[0], ['exec', 'c', 'sh', '-c', 'perl -Ilib -I/adapter "$0" 2>&1', 't/ok.t'])
  })

  it('runs the files against server.ts in one container', async () => {
    const results = await runSuite(
      {
        suite,
        files: ['t/basic.t', 't/Mailbox/get/fail.t'],
        port: 0,
        adminPort: 0,
        host: 'h',
        network: 'host',
        jobs: 2,
      },
      fake,
    )
    assert.deepEqual(
      Object.entries(results).map(([f, r]) => [f, r.status]),
      [
        ['t/basic.t', 'pass'],
        ['t/Mailbox/get/fail.t', 'fail'],
      ],
    )
    const verbs = calls().map((c) => c[0])
    assert.deepEqual(verbs.slice(0, 4), ['image', 'build', 'ps', 'run'])
    assert.deepEqual(verbs.slice(-1), ['rm'])
    await runSuite({ suite, files: [], port: 0, adminPort: 0, host: 'h', jobs: 1 }, fake)
    assert.ok(!calls().some((c) => c.includes('--network')))
  })

  it('writes the summary and gates on it', async () => {
    const expectedFile = path.join(dir, 'expected.json')
    fs.writeFileSync(expectedFile, JSON.stringify([{ file: 't/Mailbox/get/fail.t', class: 'a', reason: 'bug' }]))
    const output = path.join(dir, 'out', 'r.json')
    const seen: string[][] = []
    const run: typeof runSuite = async (o) => {
      seen.push([...o.files])
      return Object.fromEntries(o.files.map((f) => [f, f.includes('fail') ? fail : pass]))
    }
    const out = new Sink()
    const args = ['--suite', suite, '--expected', expectedFile, '--output', output]
    assert.equal(await main([...args, '--network', 'host'], out, run, new Date('2026-11-29T12:00:00Z')), 0)
    assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).date, '2026-11-29')
    assert.match(out.text, /3 files: 2 pass, 1 fail, 0 skip\nFAIL t\/Mailbox\/get\/fail.t \(a\) bug/)
    // with --only, expected failures outside the selection are not stale
    assert.equal(await main([...args, '--only', 't/core'], new Sink(), run), 0)
    assert.deepEqual(seen[1], ['t/core/session.t'])
    fs.writeFileSync(expectedFile, '[]')
    assert.equal(await main(args, new Sink(), run), 1)
    fs.writeFileSync(expectedFile, JSON.stringify([{ file: 't/basic.t', class: 'b', reason: 'x' }]))
    assert.equal(await main([...args, '--only', 't/basic'], new Sink(), run), 1)
  })
})
