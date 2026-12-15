import { createHash, timingSafeEqual } from 'node:crypto'
import path from 'node:path'
import { createS3Client } from 'haraka/blob-s3'
import { directoryServiceRef } from '#auth'
import { schema } from '@haraka/config/schema'
import { HarakaError, metricsServiceRef, type PrincipalId } from 'haraka/core'
import {
  type ArchiveStore,
  createFsArchive,
  createRetention,
  createS3Archive,
  type Retention,
  type RetentionConfig,
  retentionConfigShape,
} from '#retention'
import { adminTokenRef, type HttpClient, type HttpMount, operatorAuthRef, type ServiceContext } from 'haraka'
import { firstProcess } from 'haraka/extension'

const digest = (s: string) => createHash('sha256').update(s).digest()

/** What retention reads of store.ini: the S3 connection, the page size and fsync. */
export interface RetentionStoreSettings {
  readonly s3: {
    readonly endpoint?: string | null
    readonly bucket?: string | null
    readonly region: string
    readonly access_key_id?: string | null
    readonly secret_access_key?: string | null
    readonly session_token?: string | null
    readonly force_path_style: boolean
  }
  readonly pageSize: number
  readonly fsync: boolean
}

function archiveStore(cfg: RetentionConfig['archive'], store: RetentionStoreSettings, base: string): ArchiveStore {
  if (cfg.store === 'fs') return createFsArchive({ dir: path.resolve(base, cfg.dir), fsync: store.fsync })
  const s3 = store.s3
  const bucket = cfg.bucket ?? s3.bucket
  if (!s3.endpoint || !bucket || !s3.access_key_id || !s3.secret_access_key)
    throw new HarakaError(
      'CONFIG_INVALID',
      'retention.ini [archive] store = s3 needs store.ini [s3] endpoint, access_key_id, secret_access_key and a bucket',
    )
  const client = createS3Client({
    endpoint: s3.endpoint,
    bucket,
    region: s3.region,
    accessKeyId: s3.access_key_id,
    secretAccessKey: s3.secret_access_key,
    ...(s3.session_token ? { sessionToken: s3.session_token } : {}),
    forcePathStyle: s3.force_path_style,
  })
  return createS3Archive(client, { bucket, prefix: cfg.prefix })
}

/**
 * retention.ini: null unless `[main] enabled`, so an install without it runs the store exactly as before. The first
 * process of an install schedules runs; the archive store's lease picks one node of a cluster.
 */
export async function openRetention(
  ctx: ServiceContext,
  store: RetentionStoreSettings,
  base: string,
): Promise<{ retention: Retention; mount: HttpMount } | null> {
  const cfg = (await ctx.config.load('retention.ini', schema(retentionConfigShape))).current().value
  if (!cfg.main.enabled) return null
  const log = ctx.log.child({ scope: 'admin', origin: 'retention' })
  const directory = () => ctx.services.find(directoryServiceRef)
  const metrics = ctx.services.find(metricsServiceRef)
  const retention = createRetention({
    archive: archiveStore(cfg.archive, store, base),
    log,
    ...(metrics ? { metrics } : {}),
    async owner(account, signal) {
      const p = await directory()?.principalByAccount?.(account, signal)
      return p ? { principal: p.id, tenant: p.tenant } : null
    },
    async principal(ref, signal) {
      const d = directory()
      const p = (await d?.principal(ref as PrincipalId, signal)) ?? (await d?.lookup(ref, signal))
      return p ? { id: p.id, name: p.name, tenant: p.tenant, account: p.account } : null
    },
    tenantExists: directory()?.admin
      ? async (tenant, signal) => ((await directory()?.admin?.listTenants(signal)) ?? []).some((t) => t.id === tenant)
      : null,
    async actor(request, client) {
      const given = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
      if (timingSafeEqual(digest(given), digest(ctx.services.get(adminTokenRef)))) return 'admin-token'
      // the server let the request through as an operator: without the token, that is an operator's session
      const verified = await ctx.services.get(operatorAuthRef).verifyRequest(request, client as HttpClient)
      return ((verified as { principal?: object }).principal as { name: string }).name
    },
    holdRefreshMs: cfg.hold.refresh,
    intervalMs: cfg.main.interval,
    tombstoneMaxAgeMs: cfg.tombstones.max_age,
    pageSize: store.pageSize,
    schedule: firstProcess(),
  })
  return {
    retention,
    mount: {
      prefix: '/api/v1/retention',
      auth: 'operator',
      maxBodyBytes: 64 * 1024,
      handle: (request, signal, client) => retention.handle(request, signal, client),
    },
  }
}
