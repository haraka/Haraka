import diagnostics_channel from 'node:diagnostics_channel'
import type { QueueItem } from './item.ts'

/** `node:diagnostics_channel` messages of the queue stores (core `DiagnosticChannels` style). */
export interface QueueChannels {
  /** The items one `enqueue` made durable, published once they are. */
  'haraka:queue:queued': {
    readonly items: readonly QueueItem[]
    /** The message's `Message-ID` field, unfolded; null without one. */
    readonly messageId: string | null
  }
}

const queuedChannel = diagnostics_channel.channel('haraka:queue:queued')

/** The header block is read up to this many bytes; a longer one has no Message-ID as far as events go. */
const HEAD_MAX = 64 * 1024
/** RFC 5322 §2.1.1 line limit: an event carries no more of a Message-ID than a line can hold. */
const MESSAGE_ID_MAX = 998

/** The unfolded `Message-ID` field of a header block (latin1 text), cut to `MESSAGE_ID_MAX`; null without one. */
export function messageIdOf(head: string): string | null {
  const m = /(?:^|\n)message-id:([^\n]*(?:\n[ \t][^\n]*)*)/i.exec(head)
  if (!m) return null
  const value = (m[1] as string).replace(/\r?\n/g, '').trim()
  return value === '' ? null : value.slice(0, MESSAGE_ID_MAX)
}

/**
 * Watches the header block of a message as `body` is read: `seen` once the block (or the first `HEAD_MAX` bytes of it)
 * went by, and `messageId()` its Message-ID.
 */
export function watchMessageId(body: ReadableStream<Uint8Array>): {
  readonly body: ReadableStream<Uint8Array>
  readonly seen: boolean
  messageId(): string | null
} {
  let head = ''
  let complete = false
  const reader = body.getReader()
  // a pull source, not `pipeThrough`: the pipe machinery cost more per message than the rest of event export
  const watched = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { value, done } = await reader.read()
        if (done) return controller.close()
        if (!complete) {
          const from = Math.max(0, head.length - 3)
          head += Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('latin1')
          const end = head.slice(from).search(/\r?\n\r?\n/)
          if (end >= 0) head = head.slice(0, from + end)
          complete = end >= 0 || head.length >= HEAD_MAX
          if (head.length > HEAD_MAX) head = head.slice(0, HEAD_MAX)
        }
        controller.enqueue(value)
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  )
  return {
    body: watched,
    get seen() {
      return complete
    },
    messageId: () => messageIdOf(head),
  }
}

/** The `Message-ID` of the message `stream` starts with; reads the header block only. */
export async function readMessageId(stream: ReadableStream<Uint8Array>): Promise<string | null> {
  const w = watchMessageId(stream)
  const reader = w.body.getReader()
  try {
    while (!w.seen && !(await reader.read()).done);
    return w.messageId()
  } finally {
    await reader.cancel()
  }
}

/**
 * The `haraka:queue:queued` publisher of one `enqueue`: a store reads the message from `body` and calls `publish` once
 * the items are durable. Only with a subscriber does `body` watch the header block go by; without one it is the
 * request's own stream and `publish` does nothing.
 */
export function queuedEvents(body: ReadableStream<Uint8Array>): {
  readonly body: ReadableStream<Uint8Array>
  publish(items: readonly QueueItem[]): void
} {
  if (!queuedChannel.hasSubscribers) return { body, publish: () => undefined }
  const w = watchMessageId(body)
  return { body: w.body, publish: (items) => queuedChannel.publish({ items, messageId: w.messageId() }) }
}
