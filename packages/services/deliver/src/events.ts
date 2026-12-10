import diagnostics_channel from 'node:diagnostics_channel'
import type { LocalRecipientsEnded } from '@haraka/queue'
import { readMessageId } from '@haraka/queue'

const channel = diagnostics_channel.channel('haraka:delivery:local')

/** True while event export (`@haraka/bulk-events`) listens; without it nothing is read or built. */
export const localSubscribed = (): boolean => channel.hasSubscribers

/** The Message-ID the events carry; an unreadable body costs the events their Message-ID, never the delivery. */
export async function eventMessageId(open: () => Promise<ReadableStream<Uint8Array>>): Promise<string | null> {
  try {
    return await readMessageId(await open())
  } catch {
    return null
  }
}

export function publishLocal(m: LocalRecipientsEnded): void {
  if (m.recipients.length > 0) channel.publish(m)
}
