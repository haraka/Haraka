import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import type { Principal } from '#auth'
import { createLogger } from 'haraka/core'
import { expandMatrix } from '../../../../../conformance/sharing/matrix.ts'
import { acceptable, type CaseEnv, type Op, runCase } from '../jmap/matrix/cases.ts'
import { CAST, type MatrixWorld, matrixWorld } from '../jmap/matrix/world.ts'
import { mailTools } from '../../src/mcp/jmap/mail.ts'
import { contactTools } from '../../src/mcp/jmap/pim.ts'
import { createMcpServer, type McpServer } from '../../src/mcp/server.ts'
import { expandScopes } from '../../src/mcp/tools.ts'
import { call, caller } from './support.ts'

/**
 * The `mcp` rows of ENFORCEMENT_MATRIX (docs/reference/sharing.md §6): the user tools over the JMAP method layer of the
 * whole server (`createServer`), called through the MCP server core as an OAuth grant would.
 */
const tool = (server: McpServer, who: Principal, name: string, args: Record<string, unknown>) =>
  call(server, caller(['mail:read', 'mail:write', 'mail:send', 'contacts:read'], who), name, args)

/** A tool failure as the matrix names it: `tool error <JMAP error type>`. */
const toolError = (text: string) =>
  `tool error ${/\b(accountNotFound|accountNotSupportedByMethod|forbiddenFrom|forbidden|notFound|invalidProperties)\b/.exec(text)?.[1] ?? text}`

describe('sharing enforcement matrix: MCP rows end to end', () => {
  let w: MatrixWorld
  let server: McpServer
  before(async () => {
    w = await matrixWorld()
    server = createMcpServer({
      name: 'matrix',
      version: '0',
      tools: [...mailTools(w.jmap, { confirmSend: false }), ...contactTools(w.jmap)],
      scopes: expandScopes(['mail:read', 'mail:write', 'mail:send', 'contacts:read']),
      log: createLogger({ sinks: [] }, { scope: 'boot' }),
      limits: { maxResults: 50, maxBodyChars: 2000 },
      callsPerMinute: 0,
    })
  })
  after(() => w.close())

  const OPS: Readonly<Record<string, Op>> = {
    'mcp.mail.read': async (x: CaseEnv) => {
      const r = await tool(server, x.who, 'mail_search', { account: x.account, mailbox: x.object })
      if (r.isError) return toolError(r.content[0]?.text ?? '')
      return (r.structuredContent?.emails as unknown[] | undefined)?.length ? 'allowed' : 'no results'
    },
    'mcp.mail.send-as': async (x: CaseEnv) => {
      const r = await tool(server, x.who, 'mail_send', {
        to: ['someone@elsewhere.example'],
        subject: 'as the owner',
        body: 'hi',
        from: x.owner.emails[0],
      })
      return r.isError ? toolError(r.content[0]?.text ?? '') : 'allowed'
    },
  }

  it('finds colleagues in the company directory book', async () => {
    const r = await tool(server, CAST.bob, 'contacts_search', { text: 'carol' })
    assert.equal(r.isError, false, r.content[0]?.text)
    assert.deepEqual(
      (r.structuredContent?.contacts as { emails?: string[] }[] | undefined)?.map((c) => c.emails),
      [[CAST.carol.emails[0]]],
    )
  })

  const cases = expandMatrix().filter((c) => c.row.protocol === 'mcp')
  it('has an operation for every MCP row', () => {
    assert.deepEqual(
      [...new Set(cases.map((c) => c.row.id))].filter((rowId) => !OPS[rowId]),
      [],
    )
  })
  for (const row of [...new Set(cases.map((c) => c.row))]) {
    it(row.id, async () => {
      const wrong: string[] = []
      for (const c of cases.filter((k) => k.row === row)) {
        const { got, first } = await runCase(w, c, OPS[row.id] as Op)
        if (first !== undefined && first !== 'allowed') wrong.push(`${c.actor}: before revoking ${first}`)
        if (!acceptable(c).includes(got))
          wrong.push(`${c.actor} (${c.grant ?? c.send ?? '-'}): ${got}, expected ${acceptable(c).join('/')}`)
      }
      assert.deepEqual(wrong, [])
    })
  }
})
