import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from 'haraka/core'
import { trustedAuthserv } from '../src/auth-results.ts'

const log = createLogger({ sinks: [] }, { scope: 'boot' })

test('trusts this server (auth_results.ini, else config/me) and a front MTA of another name', async () => {
  const cases: [Record<string, unknown>, string, readonly string[]][] = [
    [{}, 'mail.example', ['mail.example']],
    [{ auth_results: { main: { authserv_id: 'MX.example' } } }, 'mx.example', ['mx.example']],
    [{ lists: { main: { trusted_authserv_id: 'Front.example' } } }, 'mail.example', ['mail.example', 'front.example']],
    [{ lists: { main: { trusted_authserv_id: 'mail.example' } } }, 'mail.example', ['mail.example']],
  ]
  for (const [objects, own, trusted] of cases) {
    const config = createConfigLoader({ kind: 'objects', objects, env: false }, log)
    try {
      const a = await trustedAuthserv({ config, me: 'Mail.Example' })
      assert.equal(a.own(), own)
      assert.deepEqual(a.trusted(), trusted)
    } finally {
      await config.close()
    }
  }
})
