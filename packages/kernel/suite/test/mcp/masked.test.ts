import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { migrate, openSqliteDb, SqlDirectory } from '#auth'
import type { DomainName } from 'haraka/core'
import { maskedTools } from '../../src/mcp/jmap/masked.ts'
import { ALICE, call, caller, type World, world } from './support.ts'

describe('masked address tools', () => {
  let w: World
  const db = openSqliteDb(':memory:')
  const dir = new SqlDirectory({ db })
  before(async () => {
    await migrate(db)
    await dir.admin.upsertDomain({ name: 'example.com' as DomainName, tenant: null, kind: 'local' })
    await dir.admin.upsertPrincipal({ ...ALICE, name: 'alice' })
    w = await world({ masked: () => dir.masked })
  })
  after(async () => {
    await w.close()
    await db.close()
  })
  const server = () => w.server(maskedTools(w.jmap))
  const rw = caller(['mail:write'])

  it('creates an enabled address named by the client, lists it, and changes its state and label', async () => {
    const s = server()
    const made = await call(s, rw, 'masked_email_create', {
      description: 'Newsletter',
      forDomain: 'https://news.example',
    })
    assert.equal(made.isError, false, made.content[0]?.text)
    const m = made.structuredContent
    assert.match(m.email, /@example\.com$/)
    assert.deepEqual([m.state, m.description, m.forDomain], ['enabled', 'Newsletter', 'https://news.example'])
    assert.equal((await dir.masked.list(ALICE.id))[0]?.createdBy, 'test-client')
    const list = await call(s, caller(['mail:read']), 'masked_email_list')
    assert.deepEqual(
      list.structuredContent.maskedEmails.map((x: { email: string }) => x.email),
      [m.email],
    )
    assert.equal(list.structuredContent.total, 1)
    const changed = await call(s, rw, 'masked_email_update', { id: m.id, state: 'disabled', description: 'Old news' })
    assert.equal(changed.isError, false, changed.content[0]?.text)
    assert.deepEqual([changed.structuredContent.state, changed.structuredContent.description], ['disabled', 'Old news'])
  })

  it('reports what it cannot do', async () => {
    const s = server()
    const text = async (args: Record<string, unknown>) =>
      String((await call(s, rw, 'masked_email_update', args)).content[0]?.text)
    assert.match(await text({ id: 'nope', state: 'enabled' }), /notFound/)
    assert.match(await text({ id: 'nope' }), /give a state/)
    const prefixed = await call(s, rw, 'masked_email_create', { emailPrefix: 'shop' })
    assert.match(prefixed.structuredContent.email, /^shop\d+@/)
    const gone = prefixed.structuredContent.id
    await call(s, rw, 'masked_email_update', { id: gone, state: 'deleted' })
    await dir.masked.destroy(ALICE.id, gone)
    assert.match(await text({ id: gone, description: 'x' }), /notFound/)
    await assert.rejects(call(s, caller(['mail:read']), 'masked_email_create', {}), /mail:write/)
  })
})
