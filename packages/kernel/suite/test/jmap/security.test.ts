import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { evaluatePointer } from '../../src/jmap/dispatch.ts'
import { MethodError, SetError } from '../../src/jmap/errors.ts'
import { applyPatch } from '../../src/jmap/standard.ts'
import type { AccountId } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import { createInProcessNotifier, createMemoryBlobStore, createMemoryDriver, createStoreService } from '#store'
import { waitFor } from '@haraka/testing'
import { ALICE, type Harness, harness, type Json, USING } from './support.ts'

const A = ALICE.accountId

function deepFilter(depth: number, leaf: Record<string, unknown>): Record<string, unknown> {
  let f: Record<string, unknown> = leaf
  for (let i = 0; i < depth; i++) f = { operator: 'AND', conditions: [f] }
  return f
}

describe('JMAP security hardening', () => {
  let h: Harness

  before(async () => {
    h = await harness({ server: { maxPingSeconds: 1 } })
  })

  after(async () => {
    await h.close()
  })

  it('bounds EventSource ping interval floor (no sub-second timer flood) and caps concurrent streams per user', async () => {
    // Fractional ping < 1 s must not fire tight sub-second timers
    const res = await h.fetch('/jmap/eventsource?types=*&closeafter=no&ping=0.001')
    assert.equal(res.status, 200)
    const reader = (res.body as ReadableStream<Uint8Array>).getReader()
    const chunks: string[] = []
    const dec = new TextDecoder()
    const first = await reader.read()
    if (first.value) chunks.push(dec.decode(first.value))
    // Wait 120 ms; with ping=0.001 unguarded this would emit ~100 ping events
    const next = await Promise.race([
      reader.read().then((r) => (r.value ? dec.decode(r.value) : '')),
      new Promise<string>((r) => setTimeout(() => r(''), 120)),
    ])
    await reader.cancel()
    assert.doesNotMatch(chunks.join('') + next, /event: ping/, 'fractional ping must not emit sub-second pings')

    // Open up to the per-user EventSource limit; excess streams must be rejected with 429
    const open: ReadableStreamDefaultReader<Uint8Array>[] = []
    let limitedStatus = 0
    try {
      for (let i = 0; i < 40; i++) {
        const r = await h.fetch('/jmap/eventsource?types=Email&closeafter=no&ping=0')
        if (r.status === 429) {
          limitedStatus = r.status
          break
        }
        assert.equal(r.status, 200)
        const rd = (r.body as ReadableStream<Uint8Array>).getReader()
        await rd.read()
        open.push(rd)
      }
      assert.equal(limitedStatus, 429, 'per-user EventSource stream cap must reject excess streams with 429')
    } finally {
      await Promise.all(open.map((rd) => rd.cancel().catch(() => undefined)))
    }
  })

  it('returns 400 (not 500) on malformed percent-encoding in upload and download paths', async () => {
    const up = await h.fetch('/jmap/upload/%E0%A4%A/', { method: 'POST', body: 'hi' })
    assert.equal(up.status, 400)
    const dl = await h.fetch('/jmap/download/%E0%A4%A/blob/name')
    assert.equal(dl.status, 400)
  })

  it('rejects deeply nested filters at the shared filter choke point (Email/query, Principal/query)', async () => {
    const deep = deepFilter(40, { text: 'hello' })
    const res = (await h.call([['Email/query', { accountId: A, filter: deep }, 'q']], { using: USING })) as Json[]
    assert.equal(res[0][0], 'error')
    assert.equal(res[0][1].type, 'unsupportedFilter')
  })

  it('bounds Blob/upload data source count and rejects huge ResultReference wildcard fan-out', async () => {
    // ResultReference wildcard fan-out cap
    const big = { a: Array.from({ length: 100 }, () => Array.from({ length: 200 }, () => 'x')) }
    assert.throws(
      () => evaluatePointer(big, '/a/*/*'),
      (e: unknown) => e instanceof MethodError && e.type === 'invalidResultReference',
    )

    // Blob/upload with excessive data array elements
    const data = Array.from({ length: 2000 }, () => ({ 'data:asText': 'a' }))
    const res = (await h.call([['Blob/upload', { accountId: A, create: { b1: { data } } }, 'u']], {
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:blob'],
    })) as Json[]
    const notCreated = res[0][1].notCreated
    assert.ok(notCreated?.b1, 'Blob/upload must reject excessive data source lists')
  })

  it('rejects prototype-pollution paths in JMAP PatchObject applyPatch', () => {
    for (const key of ['__proto__/polluted', 'keywords/__proto__', 'a/constructor/prototype', 'prototype']) {
      assert.throws(
        () => applyPatch({ keywords: {}, a: {} }, { [key]: true }),
        (e: unknown) => e instanceof SetError && e.type === 'invalidPatch',
        key,
      )
    }
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })
})

describe('JMAP push channel slots', () => {
  const token = { authorization: 'Bearer alice-token' }
  const CAP = 16

  // the store of a harness whose ensureAccount waits for `gate` and fails while `failing`
  function gatedStore() {
    const real = createStoreService({
      driver: createMemoryDriver(),
      blobs: createMemoryBlobStore(),
      notifier: createInProcessNotifier(),
      indexer: messageIndexer,
    })
    const ctl = { failing: false, gate: Promise.resolve() }
    const store = new Proxy(real, {
      get: (t, k) =>
        k === 'ensureAccount'
          ? async (id: AccountId) => {
              await ctl.gate
              if (ctl.failing) throw new Error('store down')
              return t.ensureAccount(id)
            }
          : Reflect.get(t, k),
    })
    return { store, ctl, close: () => real.close() }
  }

  const connect = (h: Harness) =>
    new Promise<{ ws: WebSocket; code: number | null }>((resolve) => {
      const ws = new WebSocket(`${h.url.replace('http', 'ws')}/jmap/ws`, {
        protocols: ['jmap'],
        headers: token,
      } as unknown as string[])
      ws.onopen = () => resolve({ ws, code: null })
      ws.onclose = (e) => resolve({ ws, code: e.code })
    })
  const closed = (ws: WebSocket) =>
    new Promise<number>((r) => {
      if (ws.readyState === WebSocket.CLOSED) r(-1)
      ws.onclose = (e) => r(e.code)
    })

  it('frees the EventSource slot of a client that leaves or cancels during setup', async () => {
    const h = await harness()
    try {
      for (let i = 0; i < CAP; i++) {
        const ac = new AbortController()
        const pending = h.jmap.handle(new Request(`${h.url}/jmap/eventsource`, { headers: token }), ac.signal)
        ac.abort()
        const res = await pending
        assert.equal((await (res.body as ReadableStream<Uint8Array>).getReader().read()).done, true)
      }
      for (let i = 0; i < CAP; i++) {
        const res = await h.jmap.handle(new Request(`${h.url}/jmap/eventsource?ping=1`, { headers: token }))
        await (res.body as ReadableStream<Uint8Array>).cancel()
      }
      const res = await h.fetch('/jmap/eventsource?types=Email&closeafter=no&ping=0')
      assert.equal(res.status, 200)
      const reader = (res.body as ReadableStream<Uint8Array>).getReader()
      await reader.read()
      assert.equal(h.jmap.stats().channels, 1)
      await reader.cancel()
    } finally {
      await h.close()
    }
  })

  it('frees the EventSource slot when opening the account fails', async () => {
    const g = gatedStore()
    const h = await harness({ server: { store: g.store } })
    try {
      g.ctl.failing = true
      for (let i = 0; i < CAP; i++) assert.equal((await h.fetch('/jmap/eventsource')).status, 500)
      g.ctl.failing = false
      const res = await h.fetch('/jmap/eventsource')
      assert.equal(res.status, 200)
      await (res.body as ReadableStream<Uint8Array>).cancel()
    } finally {
      await h.close()
      await g.close()
    }
  })

  it('closes a WebSocket with 1011 and frees its slot when opening the account fails; the cap holds', async () => {
    const g = gatedStore()
    const h = await harness({ server: { store: g.store } })
    try {
      g.ctl.failing = true
      for (let i = 0; i < CAP + 1; i++) {
        const { ws, code } = await connect(h)
        assert.equal(code ?? (await closed(ws)), 1011)
      }
      g.ctl.failing = false
      const open: WebSocket[] = []
      try {
        for (let i = 0; i < CAP; i++) {
          const { ws, code } = await connect(h)
          assert.equal(code, null)
          open.push(ws)
        }
        // the per-user cap still holds: the handshake gets 429
        assert.equal((await connect(h)).code, 1006)
      } finally {
        for (const ws of open) ws.close()
        await Promise.all(open.map(closed))
      }
    } finally {
      await h.close()
      await g.close()
    }
  })

  it('releases a WebSocket that closes while the account opens', async () => {
    const g = gatedStore()
    const h = await harness({ server: { store: g.store } })
    try {
      let open = () => {}
      g.ctl.gate = new Promise<void>((r) => {
        open = r
      })
      const { ws } = await connect(h)
      ws.close()
      await closed(ws)
      await waitFor(() => h.logs.some((l) => l.includes('websocket closed')), 'the server to see the close')
      open()
      await waitFor(() => h.jmap.stats().accounts > 0, 'the account to open')
      // a leaked channel would be added right after the account opens
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(h.jmap.stats().channels, 0)
    } finally {
      await h.close()
      await g.close()
    }
  })
})
