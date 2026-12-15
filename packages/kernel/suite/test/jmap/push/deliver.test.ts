import assert from 'node:assert/strict'
import { createECDH, randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import { createLogger, textSink } from 'haraka/core'
import { JmapAccount } from '../../../src/jmap/account.ts'
import type { Changed } from '../../../src/jmap/push/hub.ts'
import { WebPush } from '../../../src/jmap/push/subscription.ts'
import { ALICE, harness } from '../support.ts'

const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url')

describe('Web Push delivery', () => {
  it('sends each subscription its own message, splits a StateChange too big for one record, and goes on past a failure', async () => {
    const h = await harness()
    try {
      const account = new JmapAccount(await h.account(), ALICE)
      const ua = createECDH('prime256v1')
      ua.generateKeys()
      const keys = { p256dh: b64url(ua.getPublicKey()), auth: b64url(randomBytes(16)) }
      const sub = (url: string) => ({
        deviceClientId: url,
        url,
        keys,
        expires: '2999-01-01T00:00:00Z',
        types: null,
        verificationCode: 'v',
        expectedCode: 'v',
      })
      // ids sort the failing endpoint first
      await account.updateObjects(
        'PushSubscription',
        () =>
          new Map([
            ['a-fail', sub('https://push.example/fail')],
            ['b-ok', sub('https://push.example/ok')],
          ]),
      )
      const sent: string[] = []
      let deliver: (changed: Changed) => void = () => {}
      const push = new WebPush({
        subscribe: async (_user, send) => {
          deliver = send
          return () => {}
        },
        log: createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' }),
        maxAgeMs: 86_400_000,
        allowHttp: false,
        now: Date.now,
        fetch: async (input) => {
          if (String(input).endsWith('/fail')) throw new Error('push service down')
          sent.push(String(input))
          return new Response(null, { status: 201 })
        },
      })
      await push.refresh(account)
      const types = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Type${i}`, `state-${i}-0123456789`]))
      const changed: Changed = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`account-${i}`, types]))
      deliver(changed)
      await waitFor(() => sent.length === 30, 'one message per account for the working endpoint')
      assert.ok(sent.every((url) => url === 'https://push.example/ok'))
      push.close()
    } finally {
      await h.close()
    }
  })
})
