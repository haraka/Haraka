import diagnostics_channel from 'node:diagnostics_channel'
import type { AccountId, JsonValue, Logger, QueueId, SessionId, TraceId, TransactionId } from 'haraka/core'
import { createLogger, jsonSink } from 'haraka/core'
import { messageIndexer } from '@haraka/message-index'
import type { LocalRecipientsEnded, QueueItem, QueueRecipient } from 'haraka/queue'
import {
  type AccountStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  DEFAULT_MAILBOXES,
  type StoreService,
  type StoreServiceOptions,
  uidRange,
} from 'haraka-suite/store'
import { toAddress } from '../../src/address.ts'
import { SENDER_AUTH_NOTE } from 'haraka/queue'

export function memoryStore(extra: Partial<StoreServiceOptions> = {}): StoreService {
  return createStoreService({
    driver: createMemoryDriver(),
    blobs: createMemoryBlobStore(),
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
    ...extra,
  })
}

/** Default mailboxes without Junk, so delivery has to create it. */
export const NO_JUNK = DEFAULT_MAILBOXES.filter((m) => m.name !== 'Junk')

export function logger(onLine?: (line: string) => void): { log: Logger; lines: string[] } {
  const lines: string[] = []
  const write = (l: string) => {
    lines.push(l)
    onLine?.(`${l}\n`)
  }
  const log = createLogger({ sinks: [jsonSink(write)], level: 'debug' }, { scope: 'worker:0' })
  return { log, lines }
}

export const MESSAGE =
  'From: sender@example.net\r\nTo: alice@example.com\r\nSubject: hello\r\nMessage-ID: <m1@example.net>\r\n\r\nHi there.\r\n'

export const bodyOf = (text = MESSAGE) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text))
      c.close()
    },
  })

let n = 0
export function makeItem(
  rcpts: readonly (string | Partial<QueueRecipient>)[],
  extra: { notes?: Record<string, JsonValue>; from?: string } = {},
): QueueItem {
  const id = ++n
  return {
    id: `Q${id}` as QueueId,
    traceId: `trace-${id}` as TraceId,
    tenant: null,
    destination: { class: 'local', domain: 'store', transport: 'store', relay: null },
    mailFrom: toAddress(extra.from ?? 'sender@example.net'),
    mailParams: {},
    rcpts: rcpts.map((r) =>
      typeof r === 'string'
        ? { address: toAddress(r), params: {}, status: 'pending', attempts: 0 }
        : { address: toAddress('x@example.com'), params: {}, status: 'pending', attempts: 0, ...r },
    ),
    // received over SMTP from a sender that passed SPF; tests of unverified senders override the note
    notes: { [SENDER_AUTH_NOTE]: { verified: true, by: 'spf', spf: 'pass' }, ...extra.notes },
    origin: { session: `S${id}` as SessionId, txn: `S${id}.1` as TransactionId, remoteIp: '192.0.2.1', auth: null },
    size: MESSAGE.length,
    queuedAt: 1000,
    nextAttemptAt: 1000,
    attempts: 0,
    tlsPolicy: null,
    tlsAttempts: [],
    dsn: {},
    priority: 0,
  }
}

/** Mailbox name → message count for one account. */
export async function counts(store: StoreService, account: string): Promise<Record<string, number>> {
  const s: AccountStore = await store.open(account as AccountId)
  const out: Record<string, number> = {}
  for (const mb of await s.mailboxes()) {
    const st = await s.status(mb.id)
    if (st.messages) out[mb.name] = st.messages
  }
  await s.close()
  return out
}

/** The bytes of the only message in a mailbox. */
export async function stored(store: StoreService, account: string, mailbox: string): Promise<string> {
  const s = await store.open(account as AccountId)
  const mb = (await s.mailboxes()).find((m) => m.name === mailbox)
  if (!mb) throw new Error(`no mailbox ${mailbox}`)
  const out: string[] = []
  for await (const page of s.fetchMeta(mb.id, uidRange(1, 100), ['blob', 'size', 'flags'], {})) {
    for (const m of page) {
      const stream = await s.openPart({ blob: m.blob as NonNullable<typeof m.blob>, start: 0, end: m.size as number })
      out.push(Buffer.from(await new Response(stream).arrayBuffer()).toString())
    }
  }
  await s.close()
  return out.join('')
}

/** Every `haraka:delivery:local` message until `stop()`, as event export receives them. */
export function localEvents(): LocalRecipientsEnded[] & { stop(): void } {
  const got: LocalRecipientsEnded[] = []
  const take = (m: unknown) => void got.push(m as LocalRecipientsEnded)
  diagnostics_channel.subscribe('haraka:delivery:local', take)
  return Object.assign(got, { stop: () => diagnostics_channel.unsubscribe('haraka:delivery:local', take) })
}

/** A `localEvents` message as `[type, attempt, [address, code, account, mailbox][]]`. */
export const eventSummary = (m: LocalRecipientsEnded) =>
  [m.type, m.attempt, m.recipients.map((r) => [r.address, r.reply.code, r.account, r.mailbox])] as const
