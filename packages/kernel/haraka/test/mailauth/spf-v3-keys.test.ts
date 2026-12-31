import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { spfCheck } from '../../src/mailauth/index.ts'
import { deliver, kit } from './support/kit.ts'

const zone = {
  'pass.test': { TXT: ['v=spf1 ip4:192.0.2.1 -all'] },
  'soft.test': { TXT: ['v=spf1 ~all'] },
  'neutral.test': { TXT: ['v=spf1 ?all'] },
  'broken.test': { TXT: ['v=spf1 bogus -all'] },
  'flaky.test': { fail: { code: 'DNS_SERVFAIL' as const } },
  'client.test': { TXT: ['v=spf1 ip4:192.0.2.1 -all'] },
}

const raw = 'From: <a@x.test>\r\nSubject: s\r\n\r\nbody\r\n'

describe('spf findings for v3 plugins', () => {
  const k = kit(zone, [{ definition: spfCheck }])
  const spf = async (from: string, ip = '192.0.2.1') => (await deliver(k, { ip, from, raw })).txn.results.get('spf')

  it('writes the v3 spelling beside the native result, and lists the passing domain', async () => {
    const e = await spf('a@pass.test')
    assert.deepEqual(
      [e?.mfrom, e?.domain, e?.scope, e?.result, e?.pass],
      ['pass', 'pass.test', 'mfrom', 'Pass', ['pass.test']],
    )
  })

  it('maps every native result to the spelling of the v3 spf plugin', async () => {
    const seen = {
      Fail: await spf('a@pass.test', '198.51.100.9'),
      SoftFail: await spf('a@soft.test'),
      Neutral: await spf('a@neutral.test'),
      None: await spf('a@missing.test'),
      PermError: await spf('a@broken.test'),
      TempError: await spf('a@flaky.test'),
    }
    for (const [v3, e] of Object.entries(seen)) assert.equal(e?.result, v3)
    assert.deepEqual(
      Object.values(seen).map((e) => e?.pass),
      [[], [], [], [], [], []],
    )
  })

  it('reports the HELO identity for the null sender', async () => {
    const e = await spf('')
    assert.deepEqual([e?.scope, e?.result, e?.domain, e?.pass], ['helo', 'Pass', 'client.test', ['client.test']])
  })
})
