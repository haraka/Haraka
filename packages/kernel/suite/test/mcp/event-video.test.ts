import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createMemoryKv } from 'haraka/ban'
import type { AccountId } from 'haraka/core'
import { principalFromDirectory } from '#jmap'
import { readPage } from '../../src/booking/pages.ts'
import { SlugRegistry } from '../../src/booking/registry.ts'
import { calendarTools } from '../../src/mcp/jmap/pim.ts'
import { ALICE, call, caller, type World, world } from './support.ts'

const CALENDARS = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars']
// biome-ignore lint/suspicious/noExplicitAny: tests walk JMAP JSON responses freely
type Json = Record<string, any>

const principal = principalFromDirectory(ALICE) as NonNullable<ReturnType<typeof principalFromDirectory>>

/** The calendar tool's `video` flag reaches the server's CalendarEvent/set, which mints the call. */
describe('calendar_create_event with a video call', () => {
  let w: World
  const kv = createMemoryKv()
  const minted: string[] = []
  const get = async (id: string): Promise<Json> => {
    const res = await w.jmap.call(principal, {
      using: CALENDARS,
      methodCalls: [['CalendarEvent/get', { accountId: ALICE.account, ids: [id] }, 'c']],
    })
    return (res.methodResponses[0] as [string, Json, string])[1].list[0]
  }
  before(async () => {
    const registry = new SlugRegistry(
      () => kv,
      async (ref, slug) => (await readPage(w.store, ref.account as AccountId, ref.page))?.slug === slug,
    )
    w = await world({
      booking: {
        registry,
        allowed: async () => true,
        url: 'https://mail.example/book/',
        meetings: {
          available: async () => true,
          mint: async (e) => {
            minted.push(e.uid)
            return `https://mail.example/book/ev/h/${encodeURIComponent(e.uid)}`
          },
        },
      },
    })
  })
  after(async () => {
    kv.close()
    await w.close()
  })
  const create = (args: Record<string, unknown>) =>
    call(w.server(calendarTools(w.jmap)), caller(['calendar:write']), 'calendar_create_event', {
      title: 'Sync',
      start: '2026-12-01T09:00',
      ...args,
    })

  it('adds the call when asked, and by default an event with no invitees has none', async () => {
    const asked = await create({ video: true })
    assert.equal(asked.isError, false, asked.content[0]?.text)
    const event = await get(asked.structuredContent.eventId)
    assert.match(event.virtualLocations.video.uri, /^https:\/\/mail\.example\/book\/ev\/h\//)
    assert.match(event.description, /^Video call: https:\/\/mail\.example\/book\/ev\/h\//)
    for (const args of [{}, { video: false }]) {
      const plain = await create(args)
      assert.equal((await get(plain.structuredContent.eventId)).virtualLocations, undefined)
    }
    assert.equal(minted.length, 1)
  })
})

describe('calendar_create_event on a server without video calls', () => {
  let w: World
  before(async () => {
    w = await world()
  })
  after(() => w.close())

  it('says so when a video call is asked for, and saves the event when it is not', async () => {
    const s = w.server(calendarTools(w.jmap))
    const rw = caller(['calendar:write'])
    const asked = await call(s, rw, 'calendar_create_event', { title: 'Sync', start: '2026-12-01T09:00', video: true })
    assert.equal(asked.isError, true)
    assert.match(asked.content[0]?.text ?? '', /not created/)
    const plain = await call(s, rw, 'calendar_create_event', { title: 'Sync', start: '2026-12-01T09:00' })
    assert.equal(plain.isError, false, plain.content[0]?.text)
  })
})
