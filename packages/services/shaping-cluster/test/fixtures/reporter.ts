import type { ShapingEvent } from '@haraka/outbound'
import { createPostgresShapingBackend, createRedisShapingBackend } from '../../src/index.ts'

/** `node reporter.ts <postgres|redis> <options> <event>`: another host, reporting `threshold` matches of one event. */
async function main(kind: string, options: string, text: string): Promise<void> {
  const e = JSON.parse(text) as ShapingEvent
  const o = JSON.parse(options)
  const b = kind === 'redis' ? createRedisShapingBackend(o) : createPostgresShapingBackend(o)
  await b.ready
  for (let i = 0; i < e.threshold; i++) b.report(e)
  b.close()
  await b.ended
}

if (import.meta.main) await main(process.argv[2] as string, process.argv[3] as string, process.argv[4] as string)
