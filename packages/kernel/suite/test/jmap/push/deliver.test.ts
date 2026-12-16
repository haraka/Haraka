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
  it('pushes once per endpoint, with the types of the verified subscriptions that share it', async () => {
    const h = await harness()
    try {
      const account = new JmapAccount(await h.account(), ALICE)
      const sub = (url: string, types: string[] | null, verified = true) => ({
        deviceClientId: 'phone',
        url,
        keys: null,
        expires: '2999-01-01T00:00:00Z',
        types,
        verificationCode: verified ? 'v' : null,
        expectedCode: 'v',
      })
      await account.updateObjects(
        'PushSubscription',
        () =>
          new Map([
            ['p1', sub('https://push.example/phone', ['EmailDelivery'])],
            ['p2', sub('https://push.example/phone', ['Email'])],
            ['p3', sub('https://push.example/phone', null, false)],
            ['p4', sub('https://push.example/laptop', ['Mailbox'])],
          ]),
      )
      const sent: { url: string; changed: Changed }[] = []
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
        fetch: async (input, init) => {
          sent.push({
            url: String(input),
            changed: JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)).changed,
          })
          return new Response(null, { status: 201 })
        },
      })
      await push.refresh(account)
      deliver({ A: { Email: '1', EmailDelivery: '2', Mailbox: '3', Thread: '4' } })
      await waitFor(() => sent.length === 2, 'one message per endpoint')
      await new Promise((r) => setTimeout(r, 50))
      assert.deepEqual(
        sent.sort((a, b) => a.url.localeCompare(b.url)),
        [
          { url: 'https://push.example/laptop', changed: { A: { Mailbox: '3' } } },
          { url: 'https://push.example/phone', changed: { A: { Email: '1', EmailDelivery: '2' } } },
        ],
      )
      push.close()
    } finally {
      await h.close()
    }
  })

  it('a gone endpoint destroys every subscription with its url', async () => {
    const h = await harness()
    try {
      const account = new JmapAccount(await h.account(), ALICE)
      const sub = (url: string, verified = true) => ({
        deviceClientId: 'phone',
        url,
        keys: null,
        expires: '2999-01-01T00:00:00Z',
        types: null,
        verificationCode: verified ? 'v' : null,
        expectedCode: 'v',
      })
      await account.updateObjects(
        'PushSubscription',
        () =>
          new Map([
            ['p1', sub('https://push.example/gone')],
            ['p2', sub('https://push.example/gone', false)],
            ['p3', sub('https://push.example/ok')],
          ]),
      )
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
        fetch: async (input) => new Response(null, { status: String(input).endsWith('/gone') ? 410 : 201 }),
      })
      await push.refresh(account)
      deliver({ A: { Email: '1' } })
      await waitFor(async () => (await account.live('PushSubscription')).size === 1, 'the gone endpoint dropped')
      assert.deepEqual([...(await account.live('PushSubscription')).keys()], ['p3'])
      push.close()
    } finally {
      await h.close()
    }
  })
})
