import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createS3Client } from '#blob-s3'
import type { ConfigLoader } from '@haraka/config/schema'
import { schema } from '@haraka/config/schema'
import type { Infer } from '@haraka/config/schema'
import { type DeliveryEventType, type EventSink, HarakaError, type Logger } from '#core'
import { addressList } from '#core/public-net'
import type { EventExporterOptions } from './exporter.ts'
import { fileSink } from './sinks/file.ts'
import { s3Sink } from './sinks/s3.ts'
import { webhookSink } from './sinks/webhook.ts'

export const EVENT_TYPES = ['queued', 'delivered', 'deferred', 'bounced', 'expired', 'dsn', 'fbl'] as const

export const bulkEventsShape = {
  main: {
    /** The event types exported. */
    types: `list=${EVENT_TYPES.join(',')}`,
    /** The export log; each process writes `<dir>/<worker>`. Relative to the install root. */
    dir: 'path=queue/events',
    /** The log's size cap; past it new events are dropped and counted (`haraka_events_dropped_total`). */
    max_bytes: 'bytes=1GiB',
    /** The export log is written in segment files of this size. */
    segment_bytes: 'bytes=16MiB',
    /** Off: a power loss can lose events written since the last write-back (a process crash cannot). */
    fsync: 'bool=true',
    /**
     * Every worker fsyncs its own log this often, so the cost grows with `smtp.ini nodes`. An event waits about
     * `batch_wait` in the log before a sink holds it anyway.
     */
    fsync_interval: 'duration=1s',
    /** Events per sink batch. */
    batch_max: { type: 'int', default: 500, min: 1, max: 100_000 },
    /** Bytes per sink batch. */
    batch_bytes: 'bytes=1MiB',
    /** A batch is sent once its first event waited this long. */
    batch_wait: 'duration=1s',
    /** First delay before a failed batch is sent again; it doubles per failure, with jitter. */
    retry_min: 'duration=1s',
    /** Longest delay between retries of a failed batch. */
    retry_max: 'duration=5m',
    /** npm modules exporting `createSink(ctx)`, a third-party sink each (Kafka, ClickHouse). */
    modules: 'list=',
  },
  webhook: {
    /** An https URL; unset: no webhook sink. */
    url: 'url?',
    /** The key of the `X-Haraka-Signature` HMAC; unset: unsigned. */
    secret: 'secret?',
    /** One POST may take this long. */
    timeout: 'duration=30s',
    /** CIDRs reachable although not public (a collector on the LAN); everything else must be a public address. */
    allow: 'list=',
    /** The body goes gzipped (`Content-Encoding: gzip`); the receiver must accept it. */
    gzip: 'bool=false',
  },
  s3: {
    /** Unset: no S3 sink. */
    bucket: 'string?',
    /** S3 endpoint URL (AWS: `https://s3.<region>.amazonaws.com`); required with `bucket`. */
    endpoint: 'url?',
    /** S3 region. */
    region: 'string=us-east-1',
    /** S3 access key; required with `bucket`. */
    access_key_id: 'secret?',
    /** S3 secret key; required with `bucket`. */
    secret_access_key: 'secret?',
    /** S3 session token of temporary credentials. */
    session_token: 'secret?',
    /** Key prefix of the objects. */
    prefix: 'string=events/',
    /** `<endpoint>/<bucket>/<key>` URLs, which most S3-compatible servers other than AWS need. */
    force_path_style: 'bool=false',
    /** Objects are gzipped: `.ndjson.gz`, `Content-Encoding: gzip`. */
    gzip: 'bool=true',
  },
  file: {
    /** An NDJSON file, relative to the install root; unset: no file sink. */
    path: 'path?',
    /** The file is rotated at this size. */
    rotate_bytes: 'bytes=100MiB',
    /** A rotated file is compressed to `<path>.<epoch ms>.gz`. */
    gzip: 'bool=false',
  },
} as const

export const bulkEventsSchema = schema(bulkEventsShape)
export type BulkEventsConfig = Infer<typeof bulkEventsShape>

/** What a third-party sink module's `createSink` gets: the config loader for its own file, a logger, the install root. */
export interface SinkModuleContext {
  readonly config: ConfigLoader
  readonly log: Logger
  readonly root: string | null
}

const invalid = (why: string) => new HarakaError('CONFIG_INVALID', `bulk-events.ini ${why}`)

/** The sinks bulk-events.ini configures, built-in ones first, then each module's. */
export async function sinksFromConfig(cfg: BulkEventsConfig, ctx: SinkModuleContext): Promise<EventSink[]> {
  const base = ctx.root ?? process.cwd()
  const sinks: EventSink[] = []
  const w = cfg.webhook
  if (w.url) {
    if (new URL(w.url).protocol !== 'https:') throw invalid('[webhook] url must be https')
    sinks.push(
      webhookSink({
        name: 'webhook',
        url: w.url,
        secret: w.secret,
        timeoutMs: w.timeout,
        gzip: w.gzip,
        ...(w.allow.length && { allow: addressList(w.allow) }),
      }),
    )
  }
  const s = cfg.s3
  if (s.bucket) {
    if (!s.endpoint || !s.access_key_id || !s.secret_access_key)
      throw invalid('[s3] needs endpoint, access_key_id and secret_access_key')
    const client = createS3Client({
      endpoint: s.endpoint,
      bucket: s.bucket,
      region: s.region,
      accessKeyId: s.access_key_id,
      secretAccessKey: s.secret_access_key,
      ...(s.session_token && { sessionToken: s.session_token }),
      forcePathStyle: s.force_path_style,
    })
    sinks.push(s3Sink({ name: 's3', client, prefix: s.prefix, gzip: s.gzip }))
  }
  if (cfg.file.path) {
    sinks.push(
      fileSink({
        name: 'file',
        path: path.resolve(base, cfg.file.path),
        rotateBytes: cfg.file.rotate_bytes,
        gzip: cfg.file.gzip,
      }),
    )
  }
  for (const name of cfg.main.modules) {
    const url = pathToFileURL(createRequire(path.join(base, 'package.json')).resolve(name)).href
    const mod = (await import(url)) as { createSink?: (c: SinkModuleContext) => EventSink | Promise<EventSink> }
    if (typeof mod.createSink !== 'function') throw invalid(`[main] modules: ${name} exports no createSink`)
    sinks.push(await mod.createSink(ctx))
  }
  return sinks
}

/** The exporter settings of bulk-events.ini for the process `worker`. */
export function exporterSettings(
  cfg: BulkEventsConfig,
  root: string | null,
  worker: number,
): Omit<EventExporterOptions, 'sinks' | 'log' | 'metrics'> {
  const m = cfg.main
  const types = new Set<DeliveryEventType>()
  for (const t of m.types) {
    if (!(EVENT_TYPES as readonly string[]).includes(t)) throw invalid(`[main] types: unknown type ${t}`)
    types.add(t as DeliveryEventType)
  }
  return {
    dir: path.resolve(root ?? process.cwd(), m.dir, String(worker)),
    types,
    segmentBytes: m.segment_bytes,
    maxBytes: m.max_bytes,
    fsyncMs: m.fsync ? Math.max(1, m.fsync_interval) : 0,
    batchMax: m.batch_max,
    batchBytes: m.batch_bytes,
    batchWaitMs: m.batch_wait,
    retryMinMs: m.retry_min,
    retryMaxMs: m.retry_max,
  }
}
