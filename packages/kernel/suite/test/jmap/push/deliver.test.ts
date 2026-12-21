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

  describe('calendar alerts', () => {
    const alert = {
      '@type': 'CalendarAlert',
      accountId: ALICE.accountId,
      calendarEventId: 'E1',
      uid: 'u1',
      recurrenceId: null,
      alertId: 'a1',
    } as const
    const due = {
      at: Date.parse('2030-01-01T10:00:00Z'),
      alert,
      event: { title: 'Standup', start: '2030-01-01T10:10:00', timeZone: 'Etc/UTC' },
    }
    const sub = (url: string, types: string[] | null) => ({
      deviceClientId: url,
      url,
      keys: null,
      expires: '2999-01-01T00:00:00Z',
      types,
      verificationCode: 'v',
      expectedCode: 'v',
    })

    /** A node: its WebPush over the account's subscriptions, the claims it shares, and what its push service got. */
    async function node(
      h: Awaited<ReturnType<typeof harness>>,
      claimed: Set<string>,
      fail: (url: string) => number | 'throw',
    ) {
      const account = new JmapAccount(await h.account(), ALICE)
      const sent: { url: string; payload: Record<string, unknown> }[] = []
      let fire: (a: typeof alert, d: typeof due) => void = () => {}
      const push = new WebPush({
        subscribe: async () => () => {},
        log: createLogger({ sinks: [textSink(() => {})] }, { scope: 'boot' }),
        maxAgeMs: 86_400_000,
        allowHttp: false,
        now: Date.now,
        alerts: {
          watch: async (_user, emit) => {
            fire = emit as typeof fire
            return () => {}
          },
          claim: async (key) => !claimed.has(key) && !!claimed.add(key),
        },
        fetch: async (input, init) => {
          const url = String(input)
          const how = fail(url)
          if (how === 'throw') throw new Error('push service down')
          if (how === 201) sent.push({ url, payload: JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) })
          return new Response(null, { status: how })
        },
      })
      return { account, push, sent, fire: () => fire(alert, due) }
    }

    it('goes on past a failing endpoint, drops a gone one, and sends only to subscriptions that want alerts', async () => {
      const h = await harness()
      try {
        const n = await node(h, new Set(), (url) =>
          url.endsWith('/down') ? 'throw' : url.endsWith('/gone') ? 410 : 201,
        )
        await n.account.updateObjects(
          'PushSubscription',
          () =>
            new Map([
              ['a', sub('https://push.example/down', null)],
              ['b', sub('https://push.example/gone', ['CalendarAlert'])],
              ['c', sub('https://push.example/ok', ['EmailDelivery', 'CalendarAlert'])],
              ['d', sub('https://push.example/mail', ['EmailDelivery'])],
            ]),
        )
        await n.push.refresh(n.account)
        n.fire()
        await waitFor(async () => (await n.account.live('PushSubscription')).size === 3, 'the gone endpoint dropped')
        await waitFor(() => n.sent.length === 1, 'the notification')
        assert.deepEqual(n.sent, [
          {
            url: 'https://push.example/ok',
            payload: {
              '@type': 'CalendarAlert',
              title: 'Standup',
              body: 'Starts in 10 minutes (10:10 AM Etc/UTC)',
              tag: 'alert-E1-a1',
              url: '#/calendar/day/2030-01-01',
            },
          },
        ])
        n.push.close()
      } finally {
        await h.close()
      }
    })

    it('sends an alert once when two nodes see it', async () => {
      const h = await harness()
      try {
        const claimed = new Set<string>()
        const nodes = await Promise.all([node(h, claimed, () => 201), node(h, claimed, () => 201)])
        await nodes[0]?.account.updateObjects(
          'PushSubscription',
          () => new Map([['a', sub('https://push.example/ok', null)]]),
        )
        for (const n of nodes) await n.push.refresh(n.account)
        for (const n of nodes) n.fire()
        await waitFor(() => nodes.some((n) => n.sent.length), 'the notification')
        await new Promise((r) => setTimeout(r, 100))
        assert.equal(nodes.flatMap((n) => n.sent).length, 1)
        for (const n of nodes) n.push.close()
      } finally {
        await h.close()
      }
    })

    it('retries a failed alert watch on the next refresh, and stops one that was ready after its subscription went', async () => {
      const h = await harness()
      try {
        const account = new JmapAccount(await h.account(), ALICE)
        const warnings: string[] = []
        let attempts = 0
        let stopped = 0
        let finish: (stop: () => void) => void = () => {}
        const push = new WebPush({
          subscribe: async () => () => {},
          log: createLogger({ sinks: [textSink((l) => warnings.push(l))] }, { scope: 'boot' }),
          maxAgeMs: 86_400_000,
          allowHttp: false,
          now: Date.now,
          alerts: {
            watch: async () => {
              attempts++
              if (attempts === 1) throw new Error('no access')
              return new Promise((resolve) => {
                finish = resolve
              })
            },
            claim: async () => true,
          },
        })
        await account.updateObjects('PushSubscription', () => new Map([['a', sub('https://push.example/ok', null)]]))
        await push.refresh(account)
        await waitFor(() => warnings.some((w) => w.includes('calendar alert watch failed')), 'the failure logged')
        await push.refresh(account)
        assert.equal(attempts, 2)
        await account.updateObjects('PushSubscription', () => new Map([['a', null]]))
        await push.refresh(account)
        finish(() => stopped++)
        await waitFor(() => stopped === 1, 'the late watch stopped')
        push.close()
      } finally {
        await h.close()
      }
    })
  })
})
