import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ACME_ENVELOPE, ACME_MESSAGE, GOLDEN } from '../../../../conformance/sieve/golden.ts'
import { compile, run, SieveMessage } from '../src/index.ts'
import { summary } from './support.ts'

for (const c of GOLDEN) {
  test(`${c.source}: ${c.name}`, async () => {
    const compiled = compile(c.script)
    if (!Array.isArray(c.expect) && (c.expect as { error: string }).error === 'compile') {
      assert.equal(compiled.ok, false, 'expected a compile error')
      const want = (c.expect as { match?: string }).match
      if (want) assert.match((compiled as { error: { message: string } }).error.message, new RegExp(want))
      return
    }
    if (!compiled.ok) assert.fail(`compile: ${compiled.error.message}`)
    const message = new SieveMessage(new TextEncoder().encode((c.message ?? ACME_MESSAGE).join('\r\n')))
    const r = await run(compiled.script, {
      message,
      envelope: c.envelope ?? ACME_ENVELOPE,
      now: () => Date.parse(c.now ?? '2026-11-29T00:00:00Z'),
      localZone: () => 0,
      mailboxExists: (name) => name === 'Partners',
      specialUseExists: (_mailbox, uses) => uses.every((u) => u === '\\Junk'),
      environment: { phase: 'during', name: 'Haraka' },
      ...(c.spam !== undefined && { spam: c.spam }),
      ...(c.virus !== undefined && { virus: c.virus }),
    })
    if (Array.isArray(c.expect)) {
      assert.equal(r.error, null, r.error?.message)
      assert.deepEqual(summary(r), c.expect)
    } else {
      assert.ok(r.error, 'expected a runtime error')
      const want = (c.expect as { match?: string }).match
      if (want) assert.match(r.error.message, new RegExp(want))
      assert.deepEqual(summary(r), ['keep(implicit)'])
    }
  })
}
