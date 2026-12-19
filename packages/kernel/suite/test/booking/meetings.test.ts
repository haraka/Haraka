import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type AccountId, createLogger, joinPaths, textSink, type VideoProvider } from 'haraka/core'
import type { GroupwareService } from '#groupware'
import { BookingError } from '../../src/booking/engine.ts'
import { EventMeetings } from '../../src/booking/meetings.ts'

const provider: VideoProvider = {
  id: 'fake',
  meeting: async (b) => joinPaths(b.slug, b.token),
  join: async () => 'https://meet.example/room',
}

const meetings = (o: { owner?: boolean } = {}) => {
  const logs: string[] = []
  return {
    logs,
    meetings: new EventMeetings({
      groupware: {} as GroupwareService,
      key: new Uint8Array(32).fill(7),
      video: () => provider,
      allowed: async () => true,
      owner: async () => (o.owner === false ? null : {}),
      now: () => 0,
      log: createLogger({ sinks: [textSink((l) => logs.push(l))], level: 'warn' }, { scope: 'boot' }),
    }),
  }
}

const event = (uid: string) => ({
  account: 'A1' as AccountId,
  uid,
  title: 'Planning',
  start: 0,
  end: 1,
  timeZone: 'Etc/UTC',
})

test('a meeting needs an origin to link to, and a UID that fits in a link', async () => {
  const { meetings: m, logs } = meetings()
  assert.equal(await m.mint(event('a@b'), ''), null)
  assert.equal(await m.mint(event('x'.repeat(256)), 'https://mail.test'), null)
  assert.equal(logs.length, 2)
  assert.match((await m.mint(event('a@b'), 'https://mail.test')) ?? '', /^https:\/\/mail\.test\/book\/ev\/h\/[\w.-]+$/)
})

test('a signed link to an account that is gone is the same not-found as any other', async () => {
  const { meetings: m } = meetings({ owner: false })
  const link = ((await m.mint(event('a@b'), 'https://mail.test')) as string).split('/').pop() as string
  const who = { account: async () => null }
  for (const token of [link, 'x']) await assert.rejects(m.join(token, 'guest', who), BookingError)
})
