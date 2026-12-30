import { queueStoreRef } from 'haraka/queue'
import { directoryServiceRef } from '#auth'
import type { PrincipalId } from 'haraka/core'
import type { HarakaService, ServiceContext } from 'haraka'
import { clockServiceRef, dnsServiceRef } from 'haraka'
import type { FakeCfZone } from '../../../../../../../conformance/admin/dns/cloudflare.ts'
import type { FakeZone } from '../../../../../../../conformance/admin/dns/route53.ts'
import { request as queueRequest, type RequestSpec } from '../../../../../../../conformance/server/queue/kit.ts'
import { TestClock } from '../../../../test/admin-ui/support/clock.ts'
import { fakeCloudflareRef, fakeRoute53Ref } from './suite.ts'
import { Zone } from '../../../../test/admin-ui/support/zone.ts'

/**
 * Test-only controls on `/__test` (Playwright and the dev server): publish and clear records in the test zone; add a
 * hosted zone to the fake Route 53; stop and restart the server's clock; queue mail of a tenant, campaign and pool
 * (what bulk injection queues) without the injection plugin; make a user's masked address, which only the user's own
 * clients can.
 */
export function service(ctx: ServiceContext): HarakaService {
  const zone = ctx.services.get(dnsServiceRef)
  if (!(zone instanceof Zone)) throw new Error('test hooks need the test zone as dnsServiceRef')
  const clock = ctx.services.get(clockServiceRef)
  if (!(clock instanceof TestClock)) throw new Error('test hooks need a TestClock as clockServiceRef')
  const handle = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    if (request.method === 'POST' && path === '/__test/dns') {
      const { records } = (await request.json()) as { records: { name: string; type: string; value: string }[] }
      for (const r of records) zone.publish(r.name, r.type, r.value)
      return Response.json({ published: records.length })
    }
    // a resolver cache still holding "no record" for these names; DELETE lets it expire
    if (request.method === 'POST' && path === '/__test/dns/hold') {
      const { names, resolver, ttl } = (await request.json()) as { names: string[]; resolver?: string; ttl?: number }
      if (resolver) zone.holdAt(resolver, names, ttl ?? 300)
      else zone.hold(names)
      return new Response(null, { status: 204 })
    }
    // a recursive resolver of the check that fails every query (SERVFAIL, timeout or refused); `fail: null` repairs it
    if (request.method === 'POST' && path === '/__test/dns/fail') {
      const { resolver, fail } = (await request.json()) as { resolver: string; fail: 'DNS_SERVFAIL' | null }
      zone.failAt(resolver, fail)
      return new Response(null, { status: 204 })
    }
    if (request.method === 'DELETE' && path === '/__test/dns/hold') {
      zone.release()
      return new Response(null, { status: 204 })
    }
    if (request.method === 'DELETE' && path === '/__test/dns') {
      zone.clear()
      return new Response(null, { status: 204 })
    }
    if (request.method === 'POST' && path === '/__test/route53') {
      ctx.services.get(fakeRoute53Ref).zones.push((await request.json()) as FakeZone)
      return new Response(null, { status: 204 })
    }
    if (request.method === 'POST' && path === '/__test/cloudflare') {
      ctx.services.get(fakeCloudflareRef).zones.push((await request.json()) as FakeCfZone)
      return new Response(null, { status: 204 })
    }
    if (request.method === 'POST' && path === '/__test/clock') {
      const { at } = (await request.json()) as { at: number }
      clock.freeze(at)
      return new Response(null, { status: 204 })
    }
    if (request.method === 'POST' && path === '/__test/enqueue') {
      const items = await ctx.services.get(queueStoreRef).enqueue(queueRequest((await request.json()) as RequestSpec))
      return Response.json({ queued: items.length })
    }
    if (request.method === 'POST' && path === '/__test/masked') {
      const { principal, description } = (await request.json()) as { principal: PrincipalId; description: string }
      const masked = ctx.services.get(directoryServiceRef).masked
      return Response.json(await masked?.create(principal, { state: 'enabled', description, createdBy: 'test' }))
    }
    if (request.method === 'DELETE' && path === '/__test/clock') {
      clock.run()
      return new Response(null, { status: 204 })
    }
    return new Response('not found', { status: 404 })
  }
  return { name: 'test-hooks', http: [{ prefix: '/__test', auth: 'none', handle }] }
}
