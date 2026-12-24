import { directoryServiceRef } from '#auth'
import { type Address, clockServiceRef, type Logger, type PrincipalId, type Services } from 'haraka/core'
import type { DeliverServiceOptions, SieveRunner } from '#deliver'
import { type Destination, queueStoreRef } from 'haraka/queue'
import { dkimKeyStoreRef } from 'haraka/outbound'
import { languageOfRef } from '../i18n-server.ts'
import { storeServiceRef } from '#store'
import { createQueueForward, createQueueSender, type ForwardSeal } from './forward.ts'
import { createImapSieveRunner, type ImapSieveRunner } from './imapsieve.ts'
import { createNotifyLimiter } from './notify-limit.ts'
import { metadataTrackingStore } from './tracking.ts'
import { createSieveRunner, type SieveRunnerOptions } from './runner.ts'
import type { SrsOptions } from 'haraka/queue'
import { metadataScriptStore, sieveScriptStoreRef } from './storage.ts'

export interface SieveDeliverySeams {
  readonly sieve: SieveRunner
  readonly forward: NonNullable<DeliverServiceOptions['forward']>
  readonly imapsieve: ImapSieveRunner
}

/**
 * The delivery step's `sieve` and `forward` seams from the server's services: the script store (`sieveScriptStoreRef`,
 * else account metadata), the outbound queue (`queueStoreRef`, read on each send) and the directory (the account's
 * own addresses, and which sender domains are local and need no SRS).
 */
export function sieveDeliverySeams(opts: {
  readonly services: Services
  readonly me: string
  readonly log: Logger
  /** SRS for redirects and forwards; without it the original sender is kept. */
  readonly srs?: Omit<SrsOptions, 'domain'> & { readonly domain?: string }
  /** Seals what the `forward` seam queues (the server's ARC sealer); without it nothing is sealed. */
  readonly seal?: ForwardSeal
  readonly runner?: Partial<SieveRunnerOptions>
}): SieveDeliverySeams {
  const { services } = opts
  const store = services.get(storeServiceRef)
  const directory = services.find(directoryServiceRef)
  const queue = () => services.find(queueStoreRef)
  const scripts = services.find(sieveScriptStoreRef) ?? metadataScriptStore(store)
  const clock = services.find(clockServiceRef)
  const now = clock ? { now: () => clock.now() } : {}
  const isLocal = async (domain: string) => {
    const d = await directory?.domain(domain.toLowerCase())
    return d !== undefined && d !== null && d.kind !== 'relay'
  }
  // our own domains go to the delivery step, as the SMTP queue default routes them
  const route = async (rcpt: Address): Promise<Destination> => {
    const domain = (rcpt.host ?? '').toLowerCase()
    return (await isLocal(domain))
      ? { class: 'local', domain, transport: 'store', relay: null }
      : { class: 'remote', domain, transport: 'smtp', relay: null }
  }
  const send = createQueueSender({ queue, route, dkimKeys: () => services.find(dkimKeyStoreRef) })
  const addresses = async (account: string, signal?: Parameters<NonNullable<SieveRunnerOptions['addresses']>>[1]) =>
    (await directory?.principal(account as PrincipalId, signal))?.emails ?? []
  const notifyLimiter = opts.runner?.notifyLimiter ?? createNotifyLimiter({}, clock ? () => clock.now() : Date.now)
  // one store for both runners: each serialises its own writes, two would lose each other's
  const tracking = opts.runner?.tracking ?? metadataTrackingStore(store, now)
  const language: NonNullable<SieveRunnerOptions['language']> = async (account, signal) =>
    (await services.find(languageOfRef)?.forAccount(account, signal)) ?? 'en'
  const sieve = createSieveRunner({
    scripts,
    store,
    me: opts.me,
    send,
    addresses,
    language,
    notifyLimiter,
    tracking,
    ...now,
    ...opts.runner,
  })
  const r = opts.runner
  const imapsieve = createImapSieveRunner({
    scripts,
    store,
    me: opts.me,
    log: opts.log,
    send,
    addresses,
    notifyLimiter,
    tracking,
    ...now,
    ...(r?.globalScript && { globalScript: r.globalScript }),
    ...(r?.limits && { limits: r.limits }),
    ...(r?.listValues && { listValues: r.listValues }),
    ...(r?.notifyMethods && { notifyMethods: r.notifyMethods }),
  })
  const forward = createQueueForward({
    queue,
    route,
    ...(opts.srs && { srs: { domain: opts.me, ...now, ...opts.srs, local: isLocal } }),
    ...(opts.seal && { seal: opts.seal }),
  })
  return { sieve, forward, imapsieve }
}
