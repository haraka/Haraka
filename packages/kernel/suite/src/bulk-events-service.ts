import fs from 'node:fs/promises'
import path from 'node:path'
import {
  bulkEventsSchema,
  type EventExporter,
  exporterSettings,
  sinksFromConfig,
  startEventExporter,
} from '@haraka/bulk-events'
import { metricsServiceRef } from '@haraka/core'
import type { HarakaService, ServiceContext } from 'haraka'
import { firstProcess } from 'haraka/extension'

/** The worker indexes running now: 0 alone without a supervisor, else 1..HARAKA_WORKERS. */
const running = (n: number, env: NodeJS.ProcessEnv): boolean => {
  const workers = Number(env.HARAKA_WORKERS ?? 0)
  return workers === 0 ? n === 0 : n >= 1 && n <= workers
}

/**
 * The `bulk-events` service: delivery event export (`@haraka/bulk-events`) with bulk-events.ini. Each process records
 * the events it publishes in its own log, `<dir>/<worker>`, and ships them; the first process also ships the logs of
 * worker indexes no longer running (after a change of `smtp.ini nodes`). Without a sink it records nothing.
 */
export async function bulkEventsService(ctx: ServiceContext): Promise<HarakaService> {
  const cfg = (await ctx.config.load('bulk-events.ini', bulkEventsSchema)).current().value
  const log = ctx.log.child({ origin: 'bulk-events' })
  const sinkContext = { config: ctx.config, log, root: ctx.root }
  const sinks = await sinksFromConfig(cfg, sinkContext)
  if (sinks.length === 0) {
    log.warn(
      'bulk-events.ini configures no sink ([webhook] url, [s3] bucket, [file] path, [main] modules): nothing is exported',
    )
    return { name: 'bulk-events' }
  }
  const metrics = ctx.services.find(metricsServiceRef)
  const settings = exporterSettings(cfg, ctx.root, Number(process.env.HARAKA_WORKER ?? 0))
  // subscribed here, not in start(), so the events of services started before this one are recorded too
  const exporters: EventExporter[] = [
    await startEventExporter({ ...settings, sinks, log, ...(metrics && { metrics }) }),
  ]
  if (firstProcess()) {
    const base = path.dirname(settings.dir)
    const names = await fs.readdir(base)
    for (const name of names.filter((n) => /^\d+$/.test(n) && !running(Number(n), process.env))) {
      log.info(`shipping the event log of worker ${name}, which no longer runs`)
      exporters.push(
        await startEventExporter({
          ...settings,
          dir: path.join(base, name),
          types: new Set(),
          sinks: await sinksFromConfig(cfg, sinkContext),
          log,
        }),
      )
    }
  }
  log.info(`exporting delivery events to ${sinks.map((s) => s.name).join(', ')}`)
  return {
    name: 'bulk-events',
    async drain(deadlineMs) {
      await Promise.all(exporters.map((e) => e.close(deadlineMs)))
    },
  }
}
