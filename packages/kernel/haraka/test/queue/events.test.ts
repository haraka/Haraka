import assert from 'node:assert/strict'
import diagnostics_channel from 'node:diagnostics_channel'
import { test } from 'node:test'
import { messageIdOf, type QueueChannels, type QueueItem, queuedEvents, readMessageId } from '../../src/queue/index.ts'

const stream = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (const s of chunks) c.enqueue(Buffer.from(s, 'latin1'))
      c.close()
    },
  })

const drain = async (s: ReadableStream<Uint8Array>) => {
  let out = ''
  for await (const c of s) out += Buffer.from(c).toString('latin1')
  return out
}

test('messageIdOf: the unfolded field, case-insensitive, cut to one line; null without a value', () => {
  assert.equal(messageIdOf('Subject: x\r\nmessage-ID:  <a@b>  '), '<a@b>')
  assert.equal(messageIdOf('Message-ID:\r\n\t<a@b>'), '<a@b>')
  assert.equal(messageIdOf('Message-ID:   '), null)
  assert.equal(messageIdOf('X-Message-ID: <a@b>'), null)
  assert.equal(messageIdOf(`Message-ID: <${'x'.repeat(2000)}>`)?.length, 998)
})

test('readMessageId: the header block across chunks, without a body, and not past the cap', async () => {
  assert.equal(await readMessageId(stream('Message-ID: <a@b>\r', '\n\r', '\nMessage-ID: <body@b>\r\n')), '<a@b>')
  assert.equal(await readMessageId(stream('Subject: x\r\nMessage-ID: <h@b>')), '<h@b>')
  assert.equal(
    await readMessageId(stream(`X-Long: ${'y'.repeat(70 * 1024)}\r\n`, 'Message-ID: <late@b>\r\n\r\n')),
    null,
  )
})

test('queuedEvents: without a subscriber the body is the request stream and publish is a no-op', () => {
  const body = stream('a')
  const q = queuedEvents(body)
  assert.equal(q.body, body)
  q.publish([])
})

test('queuedEvents: the header block across chunk boundaries, and a header block longer than the cap', async () => {
  const seen: QueueChannels['haraka:queue:queued'][] = []
  const on = (m: unknown) => void seen.push(m as QueueChannels['haraka:queue:queued'])
  diagnostics_channel.subscribe('haraka:queue:queued', on)
  try {
    const split = queuedEvents(stream('Message-ID: <a@b>\r', '\n\r', '\nMessage-ID: <body@b>\r\n'))
    assert.equal(await drain(split.body), 'Message-ID: <a@b>\r\n\r\nMessage-ID: <body@b>\r\n')
    split.publish([{ id: 'q1' } as QueueItem])
    assert.equal(seen[0]?.messageId, '<a@b>')
    assert.equal(seen[0]?.items[0]?.id, 'q1')

    const filler = `X-Long: ${'y'.repeat(70 * 1024)}\r\n`
    const long = queuedEvents(stream(filler, 'Message-ID: <late@b>\r\n\r\nbody'))
    assert.equal((await drain(long.body)).length, filler.length + 28)
    long.publish([])
    assert.equal(seen[1]?.messageId, null)
  } finally {
    diagnostics_channel.unsubscribe('haraka:queue:queued', on)
  }
})
