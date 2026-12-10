import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import type { Writer } from '../../tools/lib/process.ts'
import { docker, runDetached } from '../lib/docker.ts'
import { killHard, spawnServer } from '../lib/spawn.ts'
import { type FileResult, fileResult } from './tap.ts'

const exec = promisify(execFile)

/** Fastmail's JMAP-TestSuite has no licence: it is cloned to a scratch directory and run, never copied in. */
export const suiteRepo = 'https://github.com/fastmail/JMAP-TestSuite.git'
export const suiteCommit = '2fa1934688d0e26249cf9f88b4f6cfa050dbdef4'
export const image = 's-jmap-testsuite-perl'
const here = import.meta.dirname

export interface Expected {
  readonly file: string
  /** a: our bug; b: the suite assumes Cyrus/Fastmail behaviour; c: adapter problem */
  readonly class: 'a' | 'b' | 'c'
  readonly reason: string
  /** passes on some runs (Perl's random hash order, a receivedAt on a whole second); never reported stale */
  readonly flaky?: boolean
}

export interface Summary {
  readonly date: string
  readonly suite: { readonly repo: string; readonly commit: string }
  readonly totals: { readonly files: number; readonly pass: number; readonly fail: number; readonly skip: number }
  readonly files: Readonly<Record<string, FileResult>>
  /** failing files missing from the expected list */
  readonly unexpected: readonly string[]
  /** expected failures that passed */
  readonly stale: readonly string[]
}

export function summarise(
  results: Readonly<Record<string, FileResult>>,
  expected: readonly Expected[],
  date: string,
  commit = suiteCommit,
): Summary {
  const known = new Set(expected.map((e) => e.file))
  const names = Object.keys(results).sort()
  const count = (s: FileResult['status']) => names.filter((n) => results[n]?.status === s).length
  return {
    date,
    suite: { repo: suiteRepo, commit },
    totals: { files: names.length, pass: count('pass'), fail: count('fail'), skip: count('skip') },
    files: Object.fromEntries(names.map((n) => [n, results[n] as FileResult])),
    unexpected: names.filter((n) => results[n]?.status === 'fail' && !known.has(n)),
    stale: expected.filter((e) => !e.flaky && results[e.file] && results[e.file]?.status !== 'fail').map((e) => e.file),
  }
}

/** Every `.t` file under the suite's `t/`, relative to the suite, sorted; `only` keeps those under these prefixes. */
export function testFiles(suite: string, only: readonly string[] = []): string[] {
  const files = fs
    .readdirSync(path.join(suite, 't'), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.t'))
    .map((f) => path.posix.join('t', f.split(path.sep).join('/')))
    .sort()
  return only.length ? files.filter((f) => only.some((o) => f.startsWith(o))) : files
}

/** The suite at the pinned commit in `dir`, cloned when missing. */
export async function fetchSuite(dir: string, git = 'git'): Promise<string> {
  if (fs.existsSync(path.join(dir, 'lib', 'jmaptest.pm'))) return dir
  fs.mkdirSync(dir, { recursive: true })
  for (const args of [
    ['init', '-q'],
    ['fetch', '-q', '--depth', '1', suiteRepo, suiteCommit],
    ['checkout', '-q', 'FETCH_HEAD'],
  ])
    await exec(git, ['-C', dir, ...args])
  return dir
}

/** Builds the Perl image from the suite's cpanfile unless it exists. */
export async function ensureImage(suite: string, bin = 'docker'): Promise<void> {
  const found = await docker(['image', 'ls', '-q', image], bin)
  if (found.trim()) return
  await docker(['build', '-q', '-t', image, '-f', path.join(here, 'Dockerfile'), suite], bin)
}

/** Runs one test file in the container; TAP and diagnostics come back on one stream, in order. */
export async function runFile(container: string, file: string, bin = 'docker', timeoutMs = 300_000) {
  const args = ['exec', container, 'sh', '-c', 'perl -Ilib -I/adapter "$0" 2>&1', file]
  try {
    const { stdout } = await exec(bin, args, { maxBuffer: 64 * 2 ** 20, timeout: timeoutMs })
    return fileResult(stdout, 0)
  } catch (err) {
    const e = err as { stdout: string; code?: number | string; killed?: boolean }
    const exit = typeof e.code === 'number' ? e.code : 1
    return fileResult(`${e.stdout}${e.killed ? `\n# killed after ${timeoutMs} ms` : ''}`, exit)
  }
}

/** Runs `work` over `items`, `jobs` at a time. */
export async function pool<T, R>(items: readonly T[], jobs: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await work(items[i] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker))
  return out
}

export function report(s: Summary, expected: readonly Expected[]): string {
  const why = new Map(expected.map((e) => [e.file, `(${e.class}) ${e.reason}`]))
  const lines = [`${s.totals.files} files: ${s.totals.pass} pass, ${s.totals.fail} fail, ${s.totals.skip} skip`]
  for (const [file, r] of Object.entries(s.files)) {
    if (r.status !== 'fail') continue
    lines.push(`FAIL ${file} ${why.get(file) ?? 'UNEXPECTED'}`)
    for (const f of r.failures.slice(0, 5)) lines.push(`  - ${f}`)
  }
  for (const file of s.stale) lines.push(`STALE ${file}: expected to fail, but did not`)
  return `${lines.join('\n')}\n`
}

export interface RunOptions {
  readonly suite: string
  readonly files: readonly string[]
  readonly port: number
  readonly adminPort: number
  /** the host the container reaches the server at */
  readonly host: string
  readonly network?: string
  readonly jobs: number
}

/** Starts server.ts, then runs each file in one long-lived container. */
export async function runSuite(o: RunOptions, bin = 'docker'): Promise<Record<string, FileResult>> {
  await ensureImage(o.suite, bin)
  const server = await spawnServer<{ port: number; adminPort: number }>({
    command: process.execPath,
    args: [path.join(here, 'server.ts'), '--port', String(o.port), '--admin-port', String(o.adminPort)],
  })
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 's-jmap-testsuite-'))
  let container: Awaited<ReturnType<typeof runDetached>> | undefined
  try {
    fs.writeFileSync(
      path.join(cfg, 'adapter.json'),
      JSON.stringify({
        adapter: 'Haraka',
        base_uri: `http://${o.host}:${server.endpoints.port}`,
        admin_uri: `http://${o.host}:${server.endpoints.adminPort}`,
      }),
    )
    container = await runDetached(
      's-jmap-testsuite',
      [
        ...(o.network ? ['--network', o.network] : []),
        ...['-v', `${path.resolve(o.suite)}:/suite:ro`, '-v', `${path.join(here, 'perl')}:/adapter:ro`],
        ...['-v', `${cfg}:/cfg:ro`, '-w', '/suite', '-e', 'JMAP_SERVER_ADAPTER_FILE=/cfg/adapter.json'],
        image,
        'sleep',
        'infinity',
      ],
      bin,
    )
    const name = container.name
    const results = await pool(o.files, o.jobs, (f) => runFile(name, f, bin))
    return Object.fromEntries(o.files.map((f, i) => [f, results[i] as FileResult]))
  } finally {
    await container?.stop()
    await killHard(server.child)
    fs.rmSync(cfg, { recursive: true, force: true })
  }
}

/**
 * usage: node conformance/jmap/run.ts [--suite /tmp/sjmap-ts/JMAP-TestSuite] [--only t/Mailbox ...] [--jobs 8]
 *   [--port 25600] [--admin-port 25601] [--host host.docker.internal] [--network host]
 *   [--expected conformance/jmap/expected-failures.json] [--output conformance/jmap/results/<date>.json]
 * Exits 1 on a failure missing from --expected or an expected failure that passed.
 */
export async function main(
  argv: string[],
  out: Writer = process.stdout,
  run: typeof runSuite = runSuite,
  today = new Date(),
  git = 'git',
): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      suite: { type: 'string', default: path.join(os.tmpdir(), 'sjmap-ts', 'JMAP-TestSuite') },
      only: { type: 'string', multiple: true, default: [] },
      jobs: { type: 'string', default: '8' },
      port: { type: 'string', default: '25600' },
      'admin-port': { type: 'string', default: '25601' },
      host: { type: 'string', default: 'host.docker.internal' },
      network: { type: 'string' },
      expected: { type: 'string', default: path.join(here, 'expected-failures.json') },
      output: { type: 'string' },
    },
  })
  const date = today.toISOString().slice(0, 10)
  const expected = JSON.parse(fs.readFileSync(values.expected, 'utf8')) as Expected[]
  const suite = await fetchSuite(values.suite, git)
  const files = testFiles(suite, values.only)
  const results = await run({
    suite,
    files,
    port: Number(values.port),
    adminPort: Number(values['admin-port']),
    host: values.host,
    ...(values.network ? { network: values.network } : {}),
    jobs: Number(values.jobs),
  })
  const scoped = values.only.length ? expected.filter((e) => files.includes(e.file)) : expected
  const summary = summarise(results, scoped, date)
  const output = values.output ?? path.join(here, 'results', `${date}.json`)
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, `${JSON.stringify(summary, null, 2)}\n`)
  out.write(report(summary, scoped))
  out.write(`results: ${output}\n`)
  return summary.unexpected.length || summary.stale.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
