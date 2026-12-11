import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { mailTools } from '../../src/mcp/jmap/mail.ts'
import { operatorTools } from '../../src/mcp/operator.ts'
import { call, caller, message, type World, world } from './support.ts'

describe('MCP security hardening', () => {
  let w: World

  before(async () => {
    w = await world()
    await w.deliver(message({ subject: 'Important inbox mail', body: 'Do not destroy me' }))
  })

  after(() => w.close())

  it('mail_save_draft refuses to destroy a non-draft message via draftId', async () => {
    const s = w.server(mailTools(w.jmap))
    const rw = caller(['mail:read', 'mail:write'])
    const found = await call(s, rw, 'mail_search', { subject: 'Important inbox mail' })
    const inboxEmailId = found.structuredContent.emails[0].id as string

    // Passing a non-draft emailId as draftId must be refused, leaving the original message intact
    const attempt = await call(s, rw, 'mail_save_draft', {
      draftId: inboxEmailId,
      to: ['someone@example.com'],
      subject: 'New draft',
      body: 'hi',
    })
    assert.equal(attempt.isError, true)
    assert.match(attempt.content[0]?.text ?? '', /draft/i)

    // Verify original message was NOT destroyed
    const stillThere = await call(s, rw, 'mail_get_email', { emailId: inboxEmailId })
    assert.equal(stillThere.isError, false)
    assert.equal(stillThere.structuredContent.email.subject, 'Important inbox mail')
  })

  it('operator tools reject dot-segment path traversal (. and ..) before calling admin API', async () => {
    const called: string[] = []
    const s = w.server(
      operatorTools(async (path) => {
        called.push(path)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }),
    )
    const admin = caller(['admin'])

    for (const [tool, args] of [
      ['queue_inspect', { id: '..' }],
      ['queue_discard', { id: '..' }],
      ['queue_discard', { id: '.' }],
      ['dns_doctor', { domain: '..' }],
      ['delivery_results', { id: '..' }],
      ['account_disable', { account: '..' }],
      ['account_app_password', { account: '..', label: 'Phone' }],
    ] as const) {
      const r = await call(s, admin, tool, args)
      assert.equal(r.isError, true, `${tool} with ${JSON.stringify(args)} must fail`)
      assert.match(r.content[0]?.text ?? '', /invalid/i)
    }
    assert.deepEqual(called, [], 'admin API must never be called with dot-segment traversal paths')
  })
})
