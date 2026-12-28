import type { HarakaService, ServiceContext } from 'haraka'
import { clockServiceRef, dnsServiceRef } from 'haraka'
import { queueStoreRef } from 'haraka/queue'
import { request as queueRequest, type RequestSpec } from '../../../../../../../conformance/server/queue/kit.ts'
import { TestClock } from '../../../../test/admin-ui/support/clock.ts'
import { Zone } from '../../../../test/admin-ui/support/zone.ts'

export interface EnqueueSpec extends RequestSpec {
  /** Quarantine each queued item with this reason. */
  readonly quarantine?: string
  /** Lease each queued item for this long, so it reads as under delivery. */
  readonly leaseMs?: number
  /** Queue the mail as of this long ago (the queue's clock is stopped that far back while it is written). */
  readonly ageMs?: number
}

/**
 * The audit's test hooks on `/__test`: queue mail of a tenant, campaign and pool, optionally quarantined or leased
 * (answers the item ids); publish records in the test zone; freeze and run the server's clock.
 */
export function service(ctx: ServiceContext): HarakaService {
  const zone = ctx.services.get(dnsServiceRef)
  if (!(zone instanceof Zone)) throw new Error('test hooks need the test zone as dnsServiceRef')
  const clock = ctx.services.get(clockServiceRef)
  if (!(clock instanceof TestClock)) throw new Error('test hooks need a TestClock as clockServiceRef')
  const handle = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    if (request.method === 'POST' && path === '/__test/enqueue') {
      const spec = (await request.json()) as EnqueueSpec
      const store = ctx.services.get(queueStoreRef)
      if (spec.ageMs !== undefined) clock.freeze(clock.now() - spec.ageMs)
      const items = await store.enqueue(queueRequest(spec)).finally(() => clock.run())
      let leased = 0
      // a request of 10 000 items quarantined one by one outlasts a loaded machine's test timeout
      const reason = spec.quarantine
      if (reason !== undefined)
        for (let i = 0; i < items.length; i += 50)
          await Promise.all(items.slice(i, i + 50).map((it) => store.quarantine(it.id, reason)))
      if (spec.leaseMs !== undefined)
        for (const it of items) leased += (await store.lease(it.destination, items.length, spec.leaseMs)).length
      return Response.json({ queued: items.length, ids: items.map((i) => i.id), leased })
    }
    if (request.method === 'POST' && path === '/__test/dns') {
      const { records } = (await request.json()) as { records: { name: string; type: string; value: string }[] }
      for (const r of records) zone.publish(r.name, r.type, r.value)
      return Response.json({ published: records.length })
    }
    if (request.method === 'POST' && path === '/__test/clock') {
      clock.freeze(((await request.json()) as { at: number }).at)
      return new Response(null, { status: 204 })
    }
    if (request.method === 'DELETE' && path === '/__test/clock') {
      clock.run()
      return new Response(null, { status: 204 })
    }
    return new Response('not found', { status: 404 })
  }
  return { name: 'a4-test-hooks', http: [{ prefix: '/__test', auth: 'none', handle }] }
}
