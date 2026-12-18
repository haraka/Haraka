import { credentialEventsRef, directoryServiceRef, saslServiceRef } from '#auth'
import { banServiceRef } from 'haraka/ban'
import { clockServiceRef, type HookKernel } from 'haraka/core'
import { schema } from '@haraka/config/schema'
import { sharingServiceRef, storeServiceRef } from '#store'
import type { HarakaService, ListenSpec, ServiceFactory } from 'haraka'
import { type ImapConfig, imapConfigShape } from './config.ts'
import { createImapHandler } from './handler.ts'
import { imapSieveRef } from './imapsieve.ts'
import type { ImapHooks } from './session.ts'
import { type ImapSettings, ImapShared } from './session/session.ts'

/** `imap.ini` values as session settings; `starttls` is the listener's (143 offers it, 993 is already TLS). */
export function settingsFromConfig(c: ImapConfig, starttls: boolean, hostname: string): Partial<ImapSettings> {
  const x = c.extensions
  return {
    hostname,
    greeting: c.main.greeting,
    jmapUrl: c.main.jmap_url ?? null,
    sieveUrl: c.main.sieve_url ?? null,
    rev2: c.main.rev2,
    loginRequiresTls: c.main.login_requires_tls,
    starttls,
    literalPlus: !x.disabled.some((cap) => cap.toUpperCase() === 'LITERAL+'),
    appendLimit: c.limits.append_limit,
    maxAuthFailures: c.limits.max_auth_failures,
    sessionsPerAccount: c.limits.sessions_per_account,
    sessionsPerIp: c.limits.sessions_per_ip,
    stepBudgetMs: c.limits.step_budget,
    framer: {
      maxLine: c.limits.max_line,
      maxNonSyncLiteral: c.limits.max_non_sync_literal,
      maxLiteralsPerCommand: c.limits.max_literals,
      streamThreshold: c.limits.stream_threshold,
    },
    parser: {
      maxNesting: c.limits.max_nesting,
      maxSequenceRanges: c.limits.max_sequence_ranges,
      maxSearchKeys: c.limits.max_search_keys,
    },
    preAuthMs: c.timeouts.pre_auth,
    idleMs: c.timeouts.idle,
    compress: x.compress,
    condstore: x.condstore,
    qresync: x.qresync,
    sort: x.sort,
    thread: x.thread,
    acl: x.acl,
    metadata: x.metadata,
    uidonly: x.uidonly,
    notify: x.notify,
    urlauth: x.urlauth,
    multisearch: x.multisearch,
    // CATENATE and UIDBATCHES have no session switch of their own: off means not advertised
    namespaces: { other: c.namespace.other, shared: c.namespace.shared },
    disabled: [...x.disabled, ...(x.catenate ? [] : ['CATENATE']), ...(x.uidbatches ? [] : ['UIDBATCHES'])],
  }
}

/** `[::]:143`, `0.0.0.0:143` or `143` as a listen spec; RFC 9051 §5.4: the idle timer is at least 30 minutes. */
export function listenSpec(address: string, tls: ListenSpec['tls'], idleMs: number): ListenSpec {
  const m = /^(?:\[([^\]]*)\]|([^:]*)):(\d+)$/.exec(address)
  const host = m ? (m[1] ?? m[2] ?? '') : '::'
  const port = Number(m ? m[3] : address)
  return { host: host || '::', port, protocol: 'imap', tls, idleMs: Math.max(idleMs, 30 * 60_000) }
}

/**
 * The IMAP service (08 §3): `imap` (143, STARTTLS) and `imaps` (993, implicit TLS, RFC 8314). The server owns the
 * listeners and their TLS mode; this supplies the handlers. Both share one process-wide session state.
 */
export const createImapService: ServiceFactory = async (ctx): Promise<HarakaService> => {
  const handle = await ctx.config.load('imap.ini', schema(imapConfigShape))
  const shared = new ImapShared()
  const directory = ctx.services.find(directoryServiceRef)
  const ban = ctx.services.find(banServiceRef)
  const clock = ctx.services.find(clockServiceRef)
  const common = {
    store: ctx.services.get(storeServiceRef),
    // without a directory there are no principals to share with: the handler's solo sharing service
    ...(directory ? { sharing: ctx.services.get(sharingServiceRef) } : {}),
    sasl: ctx.services.get(saslServiceRef),
    shared,
    // auth may be composed after IMAP: looked up when a session logs in
    credentialEvents: {
      subscribe: (l: (principal: string) => void) => ctx.services.find(credentialEventsRef)?.subscribe(l) ?? (() => {}),
    },
    imapSieve: () => ctx.services.find(imapSieveRef),
    // HarakaHooks includes ImapHooks; the kernel is generic over the whole map
    kernel: ctx.kernel as unknown as HookKernel<ImapHooks>,
    ...(directory ? { directory } : {}),
    ...(ban ? { ban } : {}),
    ...(clock ? { now: () => clock.now() } : {}),
  }
  const settings = (starttls: boolean) => () => settingsFromConfig(handle.current().value, starttls, ctx.me)
  const cfg = handle.current().value
  const imap = createImapHandler({ ...common, settings: settings(true) })
  const imaps = createImapHandler({ ...common, settings: settings(false) })
  return {
    name: 'imap',
    // an empty address turns its listener off
    tcp: [
      { listener: 'imap', address: cfg.listener.imap, tls: 'starttls' as const, handler: imap },
      { listener: 'imaps', address: cfg.listener.imaps, tls: 'implicit' as const, handler: imaps },
    ].flatMap(({ address, tls, ...m }) =>
      address === '' ? [] : [{ ...m, listen: listenSpec(address, tls, cfg.timeouts.auth_idle) }],
    ),
    health: () => [{ name: 'imap', ok: true, detail: `${imap.sessions.size + imaps.sessions.size} sessions` }],
  }
}

/** `config/services` resolves a package's `service` export. */
export const service = createImapService
