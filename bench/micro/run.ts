import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs, promisify } from 'node:util'
import type { MicroRow } from './harness.ts'
import type { Writer } from '../../tools/lib/process.ts'

const exec = promisify(execFile)

export interface MicroRegression {
  name: string
  baseline: number
  current: number
  change: number
}

/** 05 §8.4 item 6: fail on a p50 regression above `tolerance` */
export function compareMicro(current: MicroRow[], baseline: MicroRow[], tolerance = 0.1): MicroRegression[] {
  const before = new Map(baseline.filter((r) => r.p50_ns).map((r) => [r.name, r.p50_ns as number]))
  const out: MicroRegression[] = []
  for (const r of current) {
    const b = before.get(r.name)
    if (!b || !r.p50_ns) continue
    const change = r.p50_ns / b - 1
    if (change > tolerance) out.push({ name: r.name, baseline: b, current: r.p50_ns, change })
  }
  return out
}

/** each file runs in its own process, so JIT state does not leak between suites */
export async function runFiles(files: string[]): Promise<MicroRow[]> {
  const rows: MicroRow[] = []
  for (const file of files) {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'micro-')), 'rows.json')
    await exec(process.execPath, [file], { env: { ...process.env, MICRO_OUT: out } })
    const prefix = path.basename(file, '.bench.ts')
    for (const row of JSON.parse(fs.readFileSync(out, 'utf8')) as MicroRow[])
      rows.push({ ...row, name: `${prefix}: ${row.name}` })
    fs.rmSync(path.dirname(out), { recursive: true, force: true })
  }
  return rows
}

const ns = (v?: number) => (v === undefined ? '-' : v.toFixed(1)).padStart(12)

export async function main(argv: string[], out: Writer = process.stdout): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { out: { type: 'string' }, baseline: { type: 'string' } },
  })
  const files = positionals.length ? positionals : fs.globSync(path.join(import.meta.dirname, '*.bench.ts')).sort()
  const rows = await runFiles(files)
  for (const r of rows)
    out.write(
      `${r.name.padEnd(48)} ${r.error ? `ERROR ${r.error}` : `p50 ${ns(r.p50_ns)} ns  p99 ${ns(r.p99_ns)} ns`}\n`,
    )
  if (values.out) fs.writeFileSync(values.out, `${JSON.stringify({ node: process.version, rows }, null, 1)}\n`)
  const errors = rows.filter((r) => r.error)
  const regressed = values.baseline
    ? compareMicro(rows, (JSON.parse(fs.readFileSync(values.baseline, 'utf8')) as { rows: MicroRow[] }).rows)
    : []
  for (const r of regressed) out.write(`REGRESSION ${r.name}: p50 ${(r.change * 100).toFixed(1)}% slower\n`)
  return errors.length || regressed.length ? 1 : 0
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2))
