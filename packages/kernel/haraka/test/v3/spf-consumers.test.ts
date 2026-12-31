import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { after, before, describe, it } from 'node:test'
import { promisify } from 'node:util'
import { lazyValkey } from '../../../../../conformance/lib/valkey.ts'
import { type Observed, scenarios } from './spf-consumers/scenarios.ts'

const valkey = lazyValkey('haraka-v4-spf-consumers')
after(() => valkey.stop())

async function observe(variant: 'native' | 'v3'): Promise<Map<string, Observed>> {
  const { port, password } = await valkey.get()
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [`${import.meta.dirname}/spf-consumers/run.ts`, variant],
    {
      env: { ...process.env, SPF_CONSUMERS_REDIS_PORT: String(port), SPF_CONSUMERS_REDIS_PASSWORD: password },
      maxBuffer: 16 * 1024 * 1024,
    },
  )
  return new Map(JSON.parse(stdout))
}

/** karma.ini `[result_awards]` 150 to 154 */
const karmaAward: Record<string, string> = {
  Fail: '150',
  SoftFail: '151',
  Neutral: '152',
  TempError: '153',
  PermError: '154',
}
const SPF_AWARDS = Object.values(karmaAward)

describe('the v3 consumers of the spf results, with haraka-plugin-spf and with the native check', () => {
  let native: Map<string, Observed>
  let v3: Map<string, Observed>
  before(
    async () => {
      native = await observe('native')
      v3 = await observe('v3')
    },
    { timeout: 180_000 },
  )

  for (const s of scenarios) {
    describe(s.name, () => {
      const seen = () => ({ n: native.get(s.name) as Observed, v: v3.get(s.name) as Observed })

      it('the native entry carries the keys of the v3 plugin, in the store the consumers read', () => {
        const { n, v } = seen()
        assert.equal(n.spf?.result, s.v3Result)
        const compat = (e: Observed['spf']) => e && { scope: e.scope, result: e.result, domain: e.domain, pass: e.pass }
        assert.deepEqual(compat(n.spf), compat(v.spf ?? v.sessionSpf))
      })

      it('karma awards the result as it does for the v3 plugin', () => {
        const { n, v } = seen()
        assert.deepEqual(n.karma, v.karma)
        const spfAwards = (n.karma.awards as string[]).filter((id) => SPF_AWARDS.includes(id))
        assert.deepEqual(spfAwards, karmaAward[s.v3Result] ? [karmaAward[s.v3Result]] : [])
      })

      it('known-senders validates the sender as it does for the v3 plugin', () => {
        const { n, v } = seen()
        assert.deepEqual(n.knownSenders, v.knownSenders)
        assert.equal(n.knownSenders?.auth, s.v3Result === 'Pass' && s.from ? 'spf' : undefined)
      })

      it('headers checks the brand against the passing domain as it does for the v3 plugin', () => {
        const { n, v } = seen()
        assert.equal(n.phish, v.phish)
        assert.equal(n.phish, s.brand && s.v3Result !== 'Pass' ? 'fail' : 'pass')
      })
    })
  }
})
