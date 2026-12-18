import { saslServiceRef } from '#auth'
import { banServiceRef } from 'haraka/ban'
import { schema } from '@haraka/config/schema'
import { storeServiceRef } from '#store'
import type { HarakaService, ListenSpec, ServiceFactory } from 'haraka'
import { pop3ConfigShape } from './config.ts'
import { createPop3Handler } from './handler.ts'
import { createPop3Shared } from './session.ts'

/**
 * The POP3 service: `pop3` (110, STLS) and `pop3s` (995, implicit TLS, RFC 8314). The server owns the listeners and
 * their TLS mode; this only supplies the handlers.
 */
export const createPop3Service: ServiceFactory = async (ctx): Promise<HarakaService> => {
  const handle = await ctx.config.load('pop3.ini', schema(pop3ConfigShape))
  const ban = ctx.services.find(banServiceRef)
  const common = {
    sasl: ctx.services.get(saslServiceRef),
    store: ctx.services.get(storeServiceRef),
    config: () => handle.current().value,
    shared: createPop3Shared(),
    ...(ban ? { ban } : {}),
  }
  const cfg = handle.current().value
  return {
    name: 'pop3',
    // an empty address turns its listener off
    tcp: [
      { listener: 'pop3', address: cfg.listener.pop3, tls: 'starttls' as const, starttls: true },
      { listener: 'pop3s', address: cfg.listener.pop3s, tls: 'implicit' as const, starttls: false },
    ].flatMap(({ listener, address, tls, starttls }) =>
      address === ''
        ? []
        : [{ listener, listen: listenSpec(address, tls), handler: createPop3Handler({ ...common, starttls }) }],
    ),
  }
}

/** `[::]:110`, `0.0.0.0:110` or `110` as a listen spec. */
export function listenSpec(address: string, tls: ListenSpec['tls']): ListenSpec {
  const m = /^(?:\[([^\]]*)\]|([^:]*)):(\d+)$/.exec(address)
  const host = m ? (m[1] ?? m[2] ?? '') : '::'
  return { host: host || '::', port: Number(m ? m[3] : address), protocol: 'pop3', tls }
}

/** `config/services` resolves a package's `service` export. */
export const service = createPop3Service
