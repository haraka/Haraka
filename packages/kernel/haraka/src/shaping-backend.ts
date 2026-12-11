import type { ConfigLoader } from '@haraka/config/schema'
import { HarakaError, importOptional, type Logger } from '@haraka/core'
import { outboundConfigSchema, type ShapingBackend } from '@haraka/outbound'

/** A cluster backend that can be awaited once closed, so the process exits with no connection left open. */
export type ClusterShaping = ShapingBackend & { readonly ended: Promise<void> }

/**
 * The shaping backend outbound.ini `[shaping] backend` names, or null for `memory` (the supervisor's coordinator, or
 * the outbound service's own). Made where the coordinator runs: the supervisor, or a single process.
 */
export async function clusterShaping(loader: ConfigLoader, log: Logger): Promise<ClusterShaping | null> {
  const cfg = (await loader.load('outbound.ini', outboundConfigSchema)).current().value.shaping
  if (cfg.backend === 'memory') return null
  if (!cfg.url) throw new HarakaError('CONFIG_INVALID', `outbound.ini [shaping] backend = ${cfg.backend} needs url`)
  const backend =
    cfg.backend === 'redis'
      ? (await import('@haraka/shaping-cluster')).createRedisShapingBackend({
          url: cfg.url,
          prefix: cfg.prefix,
          pollMs: cfg.poll,
          log,
        })
      : (
          await importOptional(
            import('@haraka/postgres'),
            '@haraka/postgres',
            'outbound.ini [shaping] backend = postgres',
          )
        ).createPostgresShapingBackend({ url: cfg.url, schema: cfg.schema, pollMs: cfg.poll, log })
  // an unreachable database at start is logged; the backend keeps polling and applies overrides once it answers
  backend.ready.catch((err: Error) => log.warn(`shaping database: ${err.message}`))
  return backend
}
