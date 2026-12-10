import fs from 'node:fs'
import { parseArgs } from 'node:util'
import type { AccountId } from '@haraka/core'
import type { PostgresSearchIndex } from '@haraka/search-postgres'
import { benchIndex, benchQueries, formatResult, openDriver, vocabulary } from '../../../../conformance/search/bench.ts'

const quantile = (xs: readonly number[], q: number) =>
  xs.toSorted((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))] as number
const mib = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`

/** conformance/search/bench.ts for postgres and postgres-bm25, plus per-relation sizes and ranked() latency. */
async function bench(
  driver: string,
  messages: number,
  body: [number, number],
  repeat: number,
  out: (s: string) => void,
) {
  // the postgres drivers keep nothing on local disk
  const { index, size } = await openDriver(driver, '')
  const pg = index as PostgresSearchIndex
  try {
    const account = 'bench' as AccountId
    const result = await benchIndex(index, { messages, body, repeat, account, ...(size ? { size } : {}), log: out })
    out(formatResult(result))
    const { relations } = await pg.sizes()
    out(`\n| relation | size |\n| --- | --- |`)
    for (const [name, bytes] of Object.entries(relations)) out(`| ${name} | ${mib(bytes)} |`)
    out(`\n| ranked() query, limit 20 | hits | p50 ms | p95 ms |\n| --- | --- | --- | --- |`)
    const ranked = []
    for (const q of benchQueries(vocabulary(50_000))) {
      if (!['subject', 'body', 'text'].includes(q.term.field)) continue
      const times: number[] = []
      let hits = 0
      for (let r = 0; r < repeat; r++) {
        const t = performance.now()
        hits = (await pg.ranked?.(account, null, { op: 'and', terms: [q.term] }, 20))?.length ?? 0
        times.push(performance.now() - t)
      }
      const row = { name: q.name, hits, p50Ms: quantile(times, 0.5), p95Ms: quantile(times, 0.95) }
      ranked.push(row)
      out(`| ${row.name} | ${hits} | ${row.p50Ms.toFixed(1)} | ${row.p95Ms.toFixed(1)} |`)
    }
    return { ...result, relations, ranked }
  } finally {
    await index.close()
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      driver: { type: 'string', multiple: true, default: ['postgres', 'postgres-bm25'] },
      messages: { type: 'string', default: '100000' },
      body: { type: 'string', default: '1000-4000' },
      repeat: { type: 'string', default: '20' },
      json: { type: 'string' },
    },
  })
  const [lo, hi] = (values.body as string).split('-').map(Number) as [number, number]
  const results = []
  for (const driver of values.driver as string[])
    results.push(await bench(driver, Number(values.messages), [lo, hi], Number(values.repeat), (s) => console.log(s)))
  if (values.json) fs.writeFileSync(values.json, `${JSON.stringify(results, null, 2)}\n`)
}
