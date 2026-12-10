import { domainTableRef, definePluginFor, type MessageBody, type StandardSchemaV1 } from '@haraka/core'
import { type OutboundHooks, queueStoreRef } from '@haraka/queue'
import type { SmtpHooks } from '@haraka/smtp'

export interface LmtpTarget {
  readonly host: string
  readonly port: number
}

export interface LmtpConfig {
  readonly main: LmtpTarget
  readonly domains: ReadonlyMap<string, LmtpTarget>
}

const target = (s: Record<string, unknown>, base: LmtpTarget): LmtpTarget => ({
  host: s.host === undefined || s.host === '' ? base.host : String(s.host),
  port: s.port === undefined || s.port === '' ? base.port : Number(s.port),
})

/** lmtp.ini as v3 read it: `[main]` host (127.0.0.1) and port (24), and a section per domain. */
export const lmtpSchema: StandardSchemaV1<unknown, LmtpConfig> = {
  '~standard': {
    version: 1,
    vendor: 'haraka',
    validate(input) {
      const ini = (input ?? {}) as Record<string, Record<string, unknown>>
      const main = target(ini.main ?? {}, { host: '127.0.0.1', port: 24 })
      const domains = new Map<string, LmtpTarget>()
      for (const [name, s] of Object.entries(ini)) if (name !== 'main') domains.set(name.toLowerCase(), target(s, main))
      return { value: { main, domains } }
    },
  },
}

/**
 * Native `queue/lmtp`: queues the transaction for LMTP delivery to the lmtp.ini target of each recipient's domain.
 * As v3 (haraka/Haraka#3716) it queues to outbound, and its `route` hook names the target on every attempt, so an
 * lmtp.ini change reaches queued mail. A unix socket `path` is not supported.
 */
export const lmtpPlugin = definePluginFor<SmtpHooks<MessageBody> & OutboundHooks>()<LmtpConfig>({
  name: 'queue/lmtp',
  config: { file: 'lmtp.ini', schema: lmtpSchema },
  hooks: {
    async queue(ctx) {
      const txn = ctx.txn
      const accepted = txn.rcpts.filter((r) => r.status === 'accepted')
      const wants = (txn.notes.legacy.queue as { wants?: string } | undefined)?.wants
      // haraka-plugin-aliases#25: cross-domain aliases set queue.wants=outbound even when the target domain
      // is configured in lmtp.ini; honour LMTP when every accepted recipient's domain has an lmtp.ini route.
      const allLmtpDomains =
        accepted.length > 0 && accepted.every((r) => ctx.config.domains.has(String(r.address.host).toLowerCase()))
      if (wants && wants !== 'lmtp' && !(wants === 'outbound' && allLmtpDomains)) return
      const queue = ctx.services.get(queueStoreRef)
      const rcpts = accepted.map((r) => ({
        address: r.address,
        params: r.params,
        destination: {
          class: 'remote',
          domain: String(r.address.host).toLowerCase(),
          transport: 'lmtp',
          relay: null,
        } as const,
      }))
      const items = await queue.enqueue(
        {
          traceId: txn.traceId,
          tenant: txn.tenant,
          mailFrom: txn.mailFrom as NonNullable<typeof txn.mailFrom>,
          mailParams: txn.mailParams,
          rcpts,
          notes: {},
          origin: {
            session: ctx.session.id,
            txn: txn.id,
            remoteIp: ctx.session.remote.ip,
            auth: ctx.session.auth,
          },
          dsn: {},
          body: (txn.body as NonNullable<typeof txn.body>).stream(),
        },
        ctx.signal,
      )
      const ids = items.map((i) => i.id).join(',')
      ctx.log.info(`queued for LMTP: ${ids}`)
      return { id: ids }
    },
    /**
     * LMTP for the mail it queued, mail to a local domain (relayed mail and bounces too) and mail to a domain with its
     * own lmtp.ini section; other mail goes to its MX. Mail another plugin claimed with the deprecated `queue.wants`
     * or `queue.next_hop` notes is left to it, and v3's `using_lmtp` note asks for LMTP.
     */
    async route(ctx, dest) {
      const notes = ctx.delivery.item.notes
      const queue = (notes.queue ?? {}) as { wants?: unknown; next_hop?: unknown }
      if ((queue.wants && queue.wants !== 'lmtp') || queue.next_hop) return
      const section = ctx.config.domains.get(dest.domain.toLowerCase())
      const queued = dest.transport === 'lmtp' || notes.using_lmtp === true
      if (!section && !queued && (await ctx.services.get(domainTableRef).kind(dest.domain, ctx.signal)) !== 'local')
        return
      const t = section ?? ctx.config.main
      return { ...dest, transport: 'lmtp', relay: { host: t.host, port: t.port } }
    },
  },
})
