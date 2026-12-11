import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Decision, HookKernel } from 'haraka/core'
import { waitFor } from '@haraka/testing'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import type { ImapHooks } from '../../src/imap/index.ts'
import { startImap } from './support/fixtures.ts'

const last = (lines: string[]) => lines.at(-1) as string

/** A kernel seam: each hook answers with the decision the test sets; `seen` records hook names in order. */
function kernel(answers: Partial<Record<keyof ImapHooks, (...args: unknown[]) => Decision | undefined>>) {
  const seen: string[] = []
  const k = {
    decide: (hook: keyof ImapHooks, _target: unknown, ...args: unknown[]) => {
      seen.push(hook)
      return { decision: answers[hook]?.(...args), decidedBy: null, findings: {} }
    },
    transform: (hook: keyof ImapHooks, _target: unknown, value: readonly string[]) => {
      seen.push(hook)
      return { value: [...value, 'XHOOKED'], decision: undefined, decidedBy: null }
    },
    observe: (hook: keyof ImapHooks) => {
      seen.push(hook)
    },
  }
  return { kernel: k as unknown as HookKernel<ImapHooks>, seen }
}

const reject = (text: string): Decision => ({ action: 'reject', code: 550, enhanced: '5.7.1', text })
const tempfail = (text: string): Decision => ({ action: 'tempfail', code: 451, enhanced: '4.3.0', text })

describe('imap hooks', () => {
  it('imap_connect refuses with BYE or replaces the greeting', async () => {
    const a = kernel({ imap_connect: () => reject('go away') })
    const s = await startImap({ kernel: a.kernel })
    const c = new RawImap(s.port)
    assert.equal(await c.greeting, '* BYE go away')
    await c.closed
    await s.close()
    const b = kernel({ imap_connect: () => ({ action: 'accept', text: 'welcome' }) })
    const s2 = await startImap({ kernel: b.kernel })
    const d = new RawImap(s2.port)
    assert.match(await d.greeting, /\] welcome$/)
    d.close()
    await s2.close()
  })

  it('imap_command, imap_auth, imap_append, imap_capabilities and imap_disconnect', async (t) => {
    const k = kernel({
      imap_command: (cmd) => {
        const c = cmd as { name: string; verb?: string }
        if (c.name === 'X-UNKNOWN' && c.verb === 'XHELLO')
          return { action: 'reply', reply: { code: 250, lines: ['hi'] } }
        if (c.name === 'X-UNKNOWN' && c.verb === 'XBUSY')
          return { action: 'reply', reply: { code: 451, lines: ['later'] } }
        if (c.name === 'DELETE') return reject('no deleting')
        if (c.name === 'RENAME') return tempfail('try later')
        if (c.name === 'EXPUNGE') return { action: 'disconnect', text: 'bye now' }
        return undefined
      },
      imap_auth: (identity) =>
        (identity as { username: string }).username === 'bob' ? reject('bob is blocked') : undefined,
      imap_append: (info) => ((info as { size: number }).size > 15 ? reject('too big for policy') : undefined),
    })
    const s = await startImap({ kernel: k.kernel })
    t.after(() => s.close())
    const c = new RawImap(s.port)
    await c.greeting
    const b = new RawImap(s.port)
    await b.greeting
    assert.match(last(await b.run('LOGIN bob pw')), /NO \[AUTHORIZATIONFAILED\] bob is blocked/)
    b.close()
    await c.run('LOGIN alice pw')
    assert.match((await c.run('CAPABILITY'))[0] as string, / XHOOKED$/)
    assert.match(last(await c.run('XHELLO')), /OK hi/)
    assert.match(last(await c.run('XBUSY')), /NO \[UNAVAILABLE\] later/)
    assert.match(last(await c.run('DELETE INBOX')), /NO no deleting/)
    assert.match(last(await c.run('RENAME INBOX x')), /NO \[UNAVAILABLE\] try later/)
    assert.match(last(await c.run('APPEND INBOX', 'x'.repeat(20))), /NO too big for policy/)
    assert.match(last(await c.run('APPEND INBOX', 'Subject: s\r\n\r\n')), /OK/)
    await c.run('SELECT INBOX')
    const bye = await c.run('EXPUNGE')
    assert.deepEqual(bye.slice(0, 1), ['* BYE bye now'])
    await c.closed
    await waitFor(() => k.seen.includes('imap_disconnect'), 'imap_disconnect')
    assert.ok(k.seen.includes('imap_connect'))
  })
})
