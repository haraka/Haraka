import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { waitFor } from '@haraka/testing'
import type { Json } from '../support.ts'
import { READ, type Who, world } from './kit.ts'

type Event = { event: string; data: Json }

/** Reads server-sent events; `ready` resolves with the server's first bytes, which follow its subscription. */
function events(res: Response) {
  const got: Event[] = []
  const reader = (res.body as ReadableStream<Uint8Array>).getReader()
  let buf = ''
  let opened = () => {}
  const ready = new Promise<void>((r) => {
    opened = r
  })
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (done) return
      buf += new TextDecoder().decode(value)
      for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
        const block = buf.slice(0, at)
        buf = buf.slice(at + 2)
        opened()
        const event = /^event: (.*)$/m.exec(block)?.[1]
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (event && data) got.push({ event, data: JSON.parse(data) })
      }
    }
  })()
  return { got, ready, cancel: () => reader.cancel() }
}

const listen = async (who: Who, types: string) => {
  const ev = events(await who.h.fetch(`/jmap/eventsource?types=${types}&closeafter=no&ping=0`, { token: who.token }))
  await ev.ready
  return ev
}

describe('FileNode push (FILENODE.md §14.18)', () => {
  it('PU01 sends the new FileNode state to a listener of FileNode', async () => {
    const { alice } = await world()
    const ev = await listen(alice, 'FileNode')
    await alice.dir('d')
    const change = await waitFor(() => ev.got.find((e) => e.event === 'state'), 'a StateChange')
    assert.equal(change.data.changed[alice.acc].FileNode, await alice.state())
    await ev.cancel()
  })

  it('PU02 sends nothing about a file change to a listener of Email', async () => {
    const { alice } = await world()
    const ev = await listen(alice, 'Email')
    await alice.dir('d')
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(
      ev.got.filter((e) => e.event === 'state'),
      [],
    )
    await ev.cancel()
  })

  it('PU03 sends the same event over a WebSocket', async () => {
    const { alice, h } = await world()
    const ws = new WebSocket(`${h.url.replace('http', 'ws')}/jmap/ws`, {
      protocols: ['jmap'],
      headers: { authorization: `Bearer ${alice.token}` },
    } as never)
    const messages: Json[] = []
    ws.addEventListener('message', (m) => messages.push(JSON.parse(String(m.data))))
    await new Promise((r) => ws.addEventListener('open', r, { once: true }))
    ws.send(JSON.stringify({ '@type': 'WebSocketPushEnable', dataTypes: ['FileNode'] }))
    await new Promise((r) => setTimeout(r, 200))
    await alice.dir('d')
    const change = await waitFor(() => messages.find((m) => m['@type'] === 'StateChange'), 'a StateChange')
    assert.ok(change.changed[alice.acc].FileNode)
    ws.close()
  })

  it('PU04 sends one event with the latest state for quick changes', async () => {
    const { alice } = await world()
    const ev = await listen(alice, 'FileNode')
    const create = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`n${i}`, { '@type': 'Directory', parentId: null, name: `d${i}` }]),
    )
    for (const [k, v] of Object.entries(create)) await alice.set({ create: { [k]: v } })
    await waitFor(() => ev.got.some((e) => e.data.changed?.[alice.acc]?.FileNode === 'f6'), 'the last state')
    assert.ok(ev.got.length < 5)
    await ev.cancel()
  })

  it('PU05 sends a sharee events for the account only when subscribed', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob'] } })
    const d = await alice.dir('d')
    await alice.shareGroup(d, READ)
    const ev = await listen(bob, 'FileNode')
    await alice.dir('e')
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(
      ev.got.some((e) => e.data.changed?.[alice.acc]),
      false,
    )
    await ev.cancel()
  })

  it('PU06 follows a subscription made while connected', async () => {
    const { alice, bob } = await world({ groups: { staff: ['bob'] } })
    const d = await alice.dir('d')
    await alice.shareGroup(d, READ)
    const ev = await listen(bob, 'FileNode')
    await bob.set({ update: { [d]: { isSubscribed: true } } }, alice.acc)
    await new Promise((r) => setTimeout(r, 300))
    await alice.dir('later')
    await waitFor(() => ev.got.find((e) => e.data.changed?.[alice.acc]?.FileNode), 'an event for the shared account')
    await ev.cancel()
  })

  it('PU07 lists Quota with FileNode when a file changes', async () => {
    const { alice } = await world({ quota: 1000 })
    const ev = await listen(alice, '*')
    await alice.file('f', 'x')
    const change = await waitFor(() => ev.got.find((e) => e.data.changed?.[alice.acc]?.FileNode), 'a FileNode change')
    assert.ok(change.data.changed[alice.acc].Quota)
    await ev.cancel()
  })

  it('PU08 sends the current state after a lost beacon', async () => {
    const { alice, h } = await world()
    const ev = await listen(alice, 'FileNode')
    await h.loseFilesBeacon(alice.principal.accountId)
    await alice.dir('d')
    const change = await waitFor(() => ev.got.find((e) => e.event === 'state'), 'a StateChange')
    assert.equal(change.data.changed[alice.acc].FileNode, await alice.state())
    await ev.cancel()
  })
})
