import path from 'node:path'
import { createServiceRef } from 'haraka/core'
import { dkimKeyStoreRef, dkimSignConfigShape } from 'haraka/outbound'
import { schema } from '@haraka/config/schema'
import { configDirOf, type HarakaService, type ServiceContext, type ServiceFactory } from 'haraka'
import { onboardConfigShape } from './config.ts'
import { DkimKeyDirectory } from './dkim.ts'

/** The install's DKIM key directory, for the services that manage keys (onboard). */
export const dkimKeysRef = createServiceRef<DkimKeyDirectory>('onboard.dkimKeys')

/**
 * `onboard.ini [dkim] dir`, else `dkim_sign.ini [main] keys_dir`, relative to the config directory; `[dkim]
 * retire_after` applies at start.
 */
export async function openDkimKeys(ctx: ServiceContext, now?: () => number): Promise<DkimKeyDirectory> {
  const [onboard, sign] = await Promise.all([
    ctx.config.load('onboard.ini', schema(onboardConfigShape)),
    ctx.config.load('dkim_sign.ini', schema(dkimSignConfigShape)),
  ])
  const { dir, retire_after } = onboard.current().value.dkim
  const keysDir = path.resolve(configDirOf(ctx.root), dir || sign.current().value.main.keys_dir)
  return new DkimKeyDirectory(keysDir, now, retire_after)
}

/**
 * The `haraka-suite/onboard/dkim` service: each domain's DKIM keys, in one place. It provides `dkimKeyStoreRef`, which
 * `dkim_sign` (relayed mail), the outbound DSNs and TLS reports and deliver's ARC sealer sign with, and `dkimKeysRef`,
 * through which onboard generates, activates and removes keys. List it before `deliver` and `outbound`.
 */
export function dkimKeysService(opts: { readonly now?: () => number } = {}): ServiceFactory {
  return async (ctx): Promise<HarakaService> => {
    const keys = await openDkimKeys(ctx, opts.now)
    ctx.log.child({ scope: 'boot', origin: 'dkim' }).info(`DKIM keys in ${keys.dir}`)
    return {
      name: 'dkim',
      provides: [
        { ref: dkimKeyStoreRef, impl: keys },
        { ref: dkimKeysRef, impl: keys },
      ],
    }
  }
}

export const service: ServiceFactory = dkimKeysService()
