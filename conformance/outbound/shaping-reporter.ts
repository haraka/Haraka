import type { ShapingEvent } from '@haraka/outbound'
import type { ClusterShapingBackend } from '@haraka/shaping-cluster'

/** `node shaping-reporter.ts <module> <factory> <options> <event>`: another host, reporting `threshold` matches of one event. */
async function main(module: string, factory: string, options: string, text: string): Promise<void> {
  const e = JSON.parse(text) as ShapingEvent
  const create = (await import(module))[factory] as (o: object) => ClusterShapingBackend
  const b = create(JSON.parse(options))
  await b.ready
  for (let i = 0; i < e.threshold; i++) b.report(e)
  b.close()
  await b.ended
}

if (import.meta.main)
  await main(process.argv[2] as string, process.argv[3] as string, process.argv[4] as string, process.argv[5] as string)
