import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { docker } from '../lib/docker.ts'
import type { Writer } from '../../tools/lib/process.ts'

export const imaptestImage = 'dovecot/imaptest:latest'
/** imaptest's scripts and .mbox fixtures (MIT) are inputs only; the tool runs as a black-box container */
export const imaptestRepo = 'https://github.com/dovecot/imaptest.git'

export interface ImaptestOptions {
  host: string
  port: number
  user: string
  pass: string
  /** directory holding imaptest's src/tests */
  testsDir: string
  mode: 'compliance' | 'stress'
  clients?: number
  secs?: number
  /** `host` for Linux CI, where the server listens on the runner's loopback */
  network?: string
}

export function imaptestArgs(o: ImaptestOptions): string[] {
  const args = [
    'run',
    '--rm',
    ...(o.network ? ['--network', o.network] : []),
    '-v',
    `${path.resolve(o.testsDir)}:/tests:ro`,
    imaptestImage,
  ]
  args.push(`host=${o.host}`, `port=${o.port}`, `user=${o.user}`, `pass=${o.pass}`)
  if (o.mode === 'compliance') args.push('test=/tests')
  else args.push('mbox=/tests/default.mbox', `clients=${o.clients ?? 10}`, `secs=${o.secs ?? 60}`)
  return args
}

export interface ComplianceSummary {
  groups: number
  failedGroups: number
  skippedGroups: number
  base: { failed: number; total: number }
  extensions: { failed: number; total: number }
  /** `<group> command n/m` of each failed command */
  failures: string[]
}

export function parseCompliance(text: string): ComplianceSummary {
  const num = (re: RegExp, i = 1) => Number(text.match(re)?.[i] ?? 0)
  return {
    groups: num(/(\d+) test groups:/),
    failedGroups: num(/test groups: (\d+) failed/),
    skippedGroups: num(/(\d+) skipped due to missing capabilities/),
    base: { failed: num(/base protocol: (\d+)\/(\d+)/), total: num(/base protocol: (\d+)\/(\d+)/, 2) },
    extensions: { failed: num(/extensions: (\d+)\/(\d+)/), total: num(/extensions: (\d+)\/(\d+)/, 2) },
    failures: [...text.matchAll(/^\*\*\* Test (.+? command \d+\/\d+)/gm)].map((m) => m[1] as string),
  }
}

/** stress errors by class: numbers become N and keywords $KW, so counts can be compared across servers */
export function stressClasses(text: string): Record<string, number> {
  const classes: Record<string, number> = {}
  for (const m of text.matchAll(/^Error: (?:imaptest\[\d+\]: )?(.*)$/gm)) {
    const cls = `Error: ${(m[1] as string)
      .replace(/\$\w+/g, '$KW')
      .replace(/\d+/g, 'N')
      .replace(/(\* N \w+).*$/, '$1')}`
    classes[cls] = (classes[cls] ?? 0) + 1
  }
  return classes
}

/** a sparse clone of imaptest's src/tests, the only part used */
export async function fetchTests(dir: string, git = 'git'): Promise<string> {
  const tests = path.join(dir, 'src', 'tests')
  if (fs.existsSync(tests)) return tests
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  await run(git, ['clone', '--depth', '1', '--filter=blob:none', '--sparse', imaptestRepo, dir])
  await run(git, ['-C', dir, 'sparse-checkout', 'set', 'src/tests'])
  return tests
}

export async function runImaptest(o: ImaptestOptions, bin = 'docker'): Promise<string> {
  try {
    return await docker(imaptestArgs(o), bin)
  } catch (err) {
    // imaptest exits non-zero when commands fail; its report is still on stdout
    const stdout = (err as { stdout?: string }).stdout
    if (stdout) return stdout
    throw err
  }
}

/**
 * usage: node conformance/imaptest/run.ts --port 11143 [--host host.docker.internal] [--mode compliance|stress]
 *   [--max-failed 0] [--tests conformance/work/imaptest-src]
 */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker', git = 'git'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string', default: 'host.docker.internal' },
      port: { type: 'string', default: '143' },
      user: { type: 'string', default: 'imaptest' },
      pass: { type: 'string', default: 'pass' },
      mode: { type: 'string', default: 'compliance' },
      clients: { type: 'string', default: '10' },
      secs: { type: 'string', default: '60' },
      network: { type: 'string' },
      tests: { type: 'string', default: 'conformance/work/imaptest-src' },
      'max-failed': { type: 'string', default: '0' },
      output: { type: 'string' },
    },
  })
  const mode = values.mode === 'stress' ? 'stress' : 'compliance'
  const testsDir = await fetchTests(values.tests, git)
  const text = await runImaptest(
    {
      host: values.host,
      port: Number(values.port),
      user: values.user,
      pass: values.pass,
      testsDir,
      mode,
      clients: Number(values.clients),
      secs: Number(values.secs),
      ...(values.network ? { network: values.network } : {}),
    },
    bin,
  )
  if (values.output) fs.writeFileSync(values.output, text)
  const max = Number(values['max-failed'])
  if (mode === 'stress') {
    const classes = stressClasses(text)
    const errors = Object.values(classes).reduce((a, b) => a + b, 0)
    out.write(`${JSON.stringify({ errors, classes }, null, 1)}\n`)
    return errors > max ? 1 : 0
  }
  const summary = parseCompliance(text)
  out.write(`${JSON.stringify(summary, null, 1)}\n`)
  const failed = summary.base.failed + summary.extensions.failed
  return summary.groups === 0 || failed > max ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
