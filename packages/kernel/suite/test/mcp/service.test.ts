import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { oauthServiceRef } from '#auth'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger, ServiceRegistry, textSink } from 'haraka/core'
import { jmapServerRef } from '#jmap'
import type { HarakaService, ServiceContext } from 'haraka'
import { allowScope, mcpServiceFactory, service } from '../../src/mcp/index.ts'
import { ALICE, message, world } from './support.ts'

function context(mcp: Record<string, unknown>, services = new ServiceRegistry()) {
  const lines: string[] = []
  const log = createLogger({ sinks: [textSink((l) => lines.push(l))], level: 'info' }, { scope: 'boot' })
  const config = createConfigLoader({ kind: 'objects', objects: { mcp }, env: false }, log)
  // the factory reads config, log and services only
  return { ctx: { config, log, services, me: 'mail.example.test', root: null } as unknown as ServiceContext, lines }
}

const mount = (svc: HarakaService, i: number) =>
  (svc.http as NonNullable<HarakaService['http']>)[i] as NonNullable<HarakaService['http']>[number]

const post = (svc: HarakaService, body: unknown, token = 'hka_x') =>
  mount(svc, 0).handle(
    new Request('http://mail.example.test/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    undefined,
  )

describe('mcp service factory', () => {
  it('is off unless mcp.ini enables it', async () => {
    const svc = await service(context({}).ctx)
    assert.equal(svc.http, undefined)
    assert.deepEqual(svc.health?.(), [{ name: 'mcp', ok: true, detail: 'disabled' }])
  })

  it('without an OAuth server: warns, reports unhealthy and refuses tokens', async () => {
    const { ctx, lines } = context({
      main: { enabled: true, public_url: 'https://mail.example.test', state_secret: 's3cret' },
    })
    const svc = await mcpServiceFactory()(ctx)
    await svc.start?.()
    assert.ok(lines.some((l) => l.includes('no OAuth server')))
    assert.deepEqual(svc.health?.(), [{ name: 'mcp', ok: false, detail: 'no OAuth server' }])
    assert.deepEqual(
      svc.http?.map((m) => [m.prefix, m.auth]),
      [
        ['/mcp', 'none'],
        ['/.well-known/oauth-protected-resource', 'none'],
      ],
    )
    assert.equal((await post(svc, {})).status, 401)
    const meta = await mount(svc, 1).handle(new Request('http://x/.well-known/oauth-protected-resource/mcp'), undefined)
    const body = (await meta.json()) as { resource: string; scopes_supported: string[] }
    assert.equal(body.resource, 'https://mail.example.test/mcp')
    assert.deepEqual(body.scopes_supported, ['mail:read', 'mail:write', 'calendar:read', 'contacts:read'])
  })

  it('offers only configured scopes, and reports a missing JMAP server as a tool error', async () => {
    const w = await world()
    try {
      const services = new ServiceRegistry()
      const verify = {
        registerResource() {},
        async verifyAccessToken() {
          return { principal: ALICE, grant: { id: 'g', clientName: 'c' }, scopes: ['mail:write', 'admin'] }
        },
      }
      services.provide(oauthServiceRef, verify as never)
      const { ctx } = context({ main: { enabled: true, scopes: ['mail:read'] } }, services)
      const svc = await mcpServiceFactory()(ctx)
      await svc.start?.()
      assert.deepEqual(svc.health?.(), [{ name: 'mcp', ok: true, detail: '/mcp' }])
      const list = (await (await post(svc, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()) as {
        result: { tools: { name: string }[] }
      }
      assert.deepEqual(
        list.result.tools.map((t) => t.name),
        [
          'mail_get_email',
          'mail_get_thread',
          'mail_list_accounts',
          'mail_list_mailboxes',
          'mail_search',
          'masked_email_list',
        ],
      )
      const call = {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'mail_list_mailboxes', arguments: {} },
      }
      const missing = (await (await post(svc, call)).json()) as { result: { content: { text: string }[] } }
      assert.match(missing.result.content[0]?.text ?? '', /JMAP is not running/)
      services.provide(jmapServerRef, w.jmap)
      const ok = (await (await post(svc, call)).json()) as { result: { isError: boolean } }
      assert.equal(ok.result.isError, false)
    } finally {
      await w.close()
    }
  })

  it('limits the tools to the history window of the grant behind the token', async () => {
    const w = await world()
    try {
      const day = 86_400_000
      await w.deliver(message({ subject: 'Ancient' }), { date: Date.now() - 100 * day })
      await w.deliver(message({ subject: 'Fresh' }), { date: Date.now() - 2 * day })
      const services = new ServiceRegistry()
      let historyDays: number | undefined = 30
      services.provide(oauthServiceRef, {
        registerResource() {},
        async verifyAccessToken() {
          return {
            principal: ALICE,
            grant: { id: 'g', clientName: 'c', ...(historyDays === undefined ? {} : { historyDays }) },
            scopes: ['mail:read'],
          }
        },
      } as never)
      services.provide(jmapServerRef, w.jmap)
      const svc = await mcpServiceFactory()(context({ main: { enabled: true } }, services).ctx)
      await svc.start?.()
      const search = async () => {
        const res = (await (
          await post(svc, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'mail_search', arguments: {} },
          })
        ).json()) as { result: { structuredContent: { emails: { subject: string }[] } } }
        return res.result.structuredContent.emails.map((e) => e.subject)
      }
      assert.deepEqual(await search(), ['Fresh'])
      historyDays = undefined
      assert.deepEqual((await search()).sort(), ['Ancient', 'Fresh'])
    } finally {
      await w.close()
    }
  })

  it('registers the MCP resource as one that asks for a history window', async () => {
    const services = new ServiceRegistry()
    const registered: { history?: boolean }[] = []
    services.provide(oauthServiceRef, { registerResource: (r: { history?: boolean }) => registered.push(r) } as never)
    const svc = await mcpServiceFactory()(context({ main: { enabled: true } }, services).ctx)
    await svc.start?.()
    assert.equal(registered[0]?.history, true)
  })

  it('offers the files scopes unticked and outside the default scopes', async () => {
    const services = new ServiceRegistry()
    const registered: { scopes: Record<string, string>; sensitive: string[]; defaultScopes: string[] }[] = []
    services.provide(oauthServiceRef, { registerResource: (r: never) => registered.push(r) } as never)
    const svc = await mcpServiceFactory()(context({ main: { enabled: true } }, services).ctx)
    await svc.start?.()
    const [resource] = registered
    assert.ok(resource)
    assert.ok('files:read' in resource.scopes && 'files:write' in resource.scopes)
    assert.ok(resource.sensitive.includes('files:read') && resource.sensitive.includes('files:write'))
    assert.ok(!resource.defaultScopes.some((s) => s.startsWith('files:')))
  })

  it('grants admin only to operators', () => {
    assert.equal(allowScope(ALICE, 'mail:read'), true)
    assert.equal(allowScope(ALICE, 'admin'), false)
    assert.equal(allowScope({ ...ALICE, roles: ['operator'] }, 'admin'), true)
  })
})
