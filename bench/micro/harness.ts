import fs from 'node:fs'
import { run } from 'mitata'

export { bench, boxplot, do_not_optimize, group, summary } from 'mitata'

export interface MicroRow {
  name: string
  avg_ns?: number
  p50_ns?: number
  p99_ns?: number
  min_ns?: number
  error?: string
}

/** runs every registered mitata benchmark of this process and returns one row per run */
export async function collect(): Promise<MicroRow[]> {
  const res = await run({ format: 'quiet', throw: false })
  const rows: MicroRow[] = []
  for (const b of res.benchmarks) {
    for (const r of b.runs) {
      if (!r.stats) rows.push({ name: r.name, error: String(r.error) })
      else
        rows.push({ name: r.name, avg_ns: r.stats.avg, p50_ns: r.stats.p50, p99_ns: r.stats.p99, min_ns: r.stats.min })
    }
  }
  return rows
}

/** a .bench.ts file ends with `if (import.meta.main) await report()`; MICRO_OUT names the JSON file to write */
export async function report(file = process.env.MICRO_OUT): Promise<MicroRow[]> {
  const rows = await collect()
  if (file) fs.writeFileSync(file, JSON.stringify(rows))
  else process.stdout.write(`${JSON.stringify(rows, null, 1)}\n`)
  return rows
}
