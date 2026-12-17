import { type Cancellable, clockServiceRef, definePluginFor } from 'haraka/core'
import type { DeliverHooks } from '#deliver'
import { groupwareParser, type ImipInbound, imipServiceRef } from '#groupware'
import type { MessageIndex, MimePart } from '@haraka/message-index'
import { type StoreService, storeServiceRef } from '#store'
import { authservId } from 'haraka/mailauth/authserv'
import { trustedAuthservRef } from '../../auth-results.ts'
import { authenticates } from './auth-results.ts'
import { calAddress } from './itip.ts'
import { itipMessage } from './scheduler.ts'

export { type ResInfo, resinfos } from './auth-results.ts'

/** The first `text/calendar` part with a METHOD parameter (RFC 6047 §2.4): the iTIP message of a mail. */
export function calendarPart(part: MimePart): MimePart | null {
  const t = part.contentType
  if (t.type === 'text' && t.subtype === 'calendar' && t.params.method) return part
  for (const c of part.children) {
    const found = calendarPart(c)
    if (found) return found
  }
  return null
}

/**
 * Whether the first Authentication-Results field says the From domain is authenticated, when one of `trusted` wrote it
 * (RFC 8601 §5): this server adds its own on top of every message it accepts and renames any other claiming its
 * authserv-id to Original-Authentication-Results.
 */
export function alignedFrom(header: string, fromDomain: string, trusted: readonly string[]): boolean {
  const field = /^Authentication-Results:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(header)?.[1] ?? ''
  return trusted.includes(authservId(field)) && authenticates(field, fromDomain)
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  for await (const c of stream) chunks.push(c)
  return Buffer.concat(chunks)
}

const decoder = new TextDecoder()

/**
 * iMIP inbound: after a mail with an iTIP part is stored for a local recipient, the scheduling service
 * applies it to the recipient's calendars. It never affects the delivery: failures are logged.
 */
export const imipPlugin = definePluginFor<DeliverHooks>()({
  name: 'imip',
  hooks: {
    async delivered_local(ctx, outcome) {
      if (outcome.outcome !== 'stored') return
      const imip = ctx.services.find(imipServiceRef)
      const stores = ctx.services.find(storeServiceRef)
      const { index, item, rcpt } = ctx.delivery
      const part = calendarPart(index.root)
      if (!imip || !stores || !part) return
      try {
        const inbound = await inboundOf(
          outcome.account,
          rcpt.address.address,
          item.mailFrom.address,
          part,
          index,
          stores,
          ctx.services.find(clockServiceRef)?.now() ?? Date.now(),
          ctx.services.find(trustedAuthservRef)?.trusted() ?? [],
          ctx.signal,
        )
        const result = await imip.receive(
          { ...inbound, stored: { mailbox: outcome.mailbox.id, uid: outcome.uid } },
          ctx.signal,
        )
        const detail = result.outcome === 'ignored' ? `ignored (${result.reason})` : result.outcome
        ctx.log.info(`iMIP ${inbound.message.method} ${inbound.message.uid} from ${inbound.message.from}: ${detail}`)
      } catch (err) {
        ctx.log.warn(`iMIP for ${outcome.account} not applied: ${(err as Error).message}`)
      }
    },
  },
})

async function inboundOf(
  account: ImipInbound['account'],
  recipient: string,
  envelopeFrom: string,
  part: MimePart,
  index: MessageIndex,
  stores: StoreService,
  now: number,
  trusted: readonly string[],
  signal: Cancellable,
): Promise<ImipInbound> {
  const mail = await stores.open(account, signal)
  try {
    const body = await readAll(
      await mail.openPart(
        { blob: index.blob, start: part.body.start, end: part.body.end, decode: true, encoding: part.transferEncoding },
        signal,
      ),
    )
    const header = decoder.decode(
      await readAll(
        await mail.openPart({ blob: index.blob, start: index.header.start, end: index.header.end }, signal),
      ),
    )
    const sender = index.envelope.from?.[0]
    const headerFrom = sender?.mailbox && sender.host ? `${sender.mailbox}@${sender.host}`.toLowerCase() : ''
    const parsed = groupwareParser.parseItip(body, {
      window: { start: now - 2 * 365 * 86_400_000, end: now + 2 * 365 * 86_400_000 },
    })
    const message = itipMessage(parsed, `mailto:${headerFrom}`)
    // RFC 6047 §5: the iTIP sender must be the authenticated From
    const aligned =
      message.from === calAddress(`mailto:${headerFrom}`) &&
      alignedFrom(header, headerFrom.slice(headerFrom.indexOf('@') + 1), trusted)
    return { account, recipient, sender: { envelopeFrom, headerFrom, aligned }, message, stored: null }
  } finally {
    await mail.close()
  }
}
