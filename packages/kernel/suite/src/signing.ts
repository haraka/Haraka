import path from 'node:path'
import { dnsServiceRef } from 'haraka/core'
import { schema } from '@haraka/config/schema'
import type { ArcSealer } from 'haraka/mailauth'
import { type DkimKeyStore, dkimKeyStoreRef, dkimSignConfigShape, fileKeyStore } from 'haraka/outbound'
import { configDirOf, type ServiceContext } from 'haraka'

/** The DKIM keys the server signs with: a `dkimKeyStoreRef` service, else dkim_sign.ini `keys_dir`. */
export async function dkimKeys(ctx: ServiceContext): Promise<DkimKeyStore> {
  const { keys_dir } = (await ctx.config.load('dkim_sign.ini', schema(dkimSignConfigShape))).current().value.main
  return ctx.services.find(dkimKeyStoreRef) ?? fileKeyStore(path.resolve(configDirOf(ctx.root), keys_dir))
}

/**
 * The sealer of what delivery forwards, from `arc.ini [seal]` (RFC 8617): `d=` is `domain`, signed with that domain's
 * first DKIM key (a `dkimKeyStoreRef` service, else dkim_sign.ini `keys_dir`), recording SPF for the arrival IP and
 * the envelope sender, DKIM, DMARC and the ARC chain. haraka/mailauth is imported only by an install with a `[seal]`
 * section, as `lazyPlugins` imports the checks only when config/plugins names them.
 */
export function arcForwardSeal(ctx: ServiceContext): Promise<ArcSealer | undefined> {
  // delivery and lists both forward: one sealer per server, so its boot line is logged once
  let sealer = sealers.get(ctx.services)
  if (sealer === undefined) {
    sealer = createForwardSeal(ctx)
    sealers.set(ctx.services, sealer)
  }
  return sealer
}

const sealers = new WeakMap<ServiceContext['services'], Promise<ArcSealer | undefined>>()

async function createForwardSeal(ctx: ServiceContext): Promise<ArcSealer | undefined> {
  const raw = (await ctx.config.raw('arc.ini', 'ini').catch(() => null)) as { seal?: unknown } | null
  if (!raw?.seal || typeof raw.seal !== 'object') return undefined
  const { arcSealConfig, createArcSealer } = await import('haraka/mailauth')
  const boot = ctx.log.child({ scope: 'boot', origin: 'arc' })
  const seal = (await ctx.config.load('arc.ini', arcSealConfig)).current().value.seal
  if (!seal.enabled) return undefined
  if (!seal.domain) {
    boot.warn('ARC sealing is off: arc.ini [seal] has no domain')
    return undefined
  }
  const keys = await dkimKeys(ctx)
  boot.info(`ARC sealing of forwarded mail as ${seal.domain}`)
  return createArcSealer({
    domain: seal.domain,
    keys: (domain, signal) => keys.keys(domain, signal),
    dns: ctx.services.get(dnsServiceRef),
    me: seal.authserv_id ?? ctx.me,
    timeoutMs: seal.timeout,
    log: ctx.log,
  })
}
