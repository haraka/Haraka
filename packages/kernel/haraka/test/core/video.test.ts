import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServiceRef, ServiceRegistry, videoProviderRef, VideoProviderError } from '#core'

const provider = {
  id: 'fake',
  meeting: async () => ({ hostPath: '/book/p/h/t', guestPath: '/book/p/j/t' }),
  join: async () => 'https://meet.example/room',
}

test('a video provider is one service per server, and its ref is typed', () => {
  assert.equal(videoProviderRef.id, 'video.provider')
  assert.equal(videoProviderRef.scope, 'root')
  const reg = new ServiceRegistry()
  assert.equal(reg.find(videoProviderRef), undefined)
  reg.provide(videoProviderRef, provider)
  assert.equal(reg.get(videoProviderRef), provider)
  // a ref of another id is another service
  assert.equal(reg.find(createServiceRef<typeof provider>('video.other')), undefined)
})

test('a second provider fails the start naming both', () => {
  const reg = new ServiceRegistry()
  reg.provide(videoProviderRef, provider, 'jitsi')
  assert.throws(
    () => reg.provide(videoProviderRef, provider, 'zoom'),
    (err: unknown) =>
      err instanceof Error &&
      (err as { code?: string }).code === 'SERVICE_DUPLICATE' &&
      err.message === 'service video.provider is provided by jitsi and zoom',
  )
})

test("a provider says it cannot serve a meeting with 'unavailable'", () => {
  const err = new VideoProviderError('unavailable', 'the room service is down')
  assert.equal(err.code, 'unavailable')
  assert.equal(err.name, 'VideoProviderError')
  assert.equal(err.temporary, false)
  assert.match(String(err), /room service is down/)
})
