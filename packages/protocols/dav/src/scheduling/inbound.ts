import { type Cancellable, clockServiceRef, definePluginFor } from 'haraka/core'
import type { DeliverHooks } from '@haraka/deliver'
import { groupwareParser, type ImipInbound, imipServiceRef } from 'haraka-suite/groupware'
import type { MessageIndex, MimePart } from '@haraka/message-index'
import { type StoreService, storeServiceRef } from 'haraka-suite/store'
import { calAddress } from './itip.ts'
import { itipMessage } from './scheduler.ts'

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

/** One resinfo of an Authentication-Results field (RFC 8601 §2.2). */
export interface ResInfo {
  readonly method: string
  readonly result: string
  /** `ptype.property` (and `reason`) to value, keys lower-cased. */
  readonly props: ReadonlyMap<string, string>
}

interface Token {
  text: string
  /** Where the first `=` outside a quoted string is; -1 when none. */
  eq: number
}

/**
 * The resinfos of an Authentication-Results value, after the authserv-id. Comments are dropped and a quoted string is
 * only ever part of a value: text a sender controls (a DKIM selector or identity, a reason) never reads as a result.
 * Spaces around `=` and `.` (CFWS) are not read; this parses fields this server writes.
 */
export function resinfos(value: string): ResInfo[] {
  const segments: Token[][] = [[]]
  let token: Token = { text: '', eq: -1 }
  let started = false
  const end = () => {
    if (started) (segments.at(-1) as Token[]).push(token)
    token = { text: '', eq: -1 }
    started = false
  }
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string
    if (c === '(') {
      end()
      for (let depth = 1; depth > 0 && ++i < value.length; ) {
        const d = value[i]
        if (d === '\\') i++
        else if (d === '(') depth++
        else if (d === ')') depth--
      }
    } else if (c === '"') {
      started = true
      for (i++; i < value.length && value[i] !== '"'; i++)
        token.text += value[i] === '\\' ? (value[++i] ?? '') : value[i]
    } else if (c === ';') {
      end()
      segments.push([])
    } else if (/\s/.test(c)) end()
    else {
      if (c === '=' && token.eq < 0) token.eq = token.text.length
      token.text += c
      started = true
    }
  }
  end()
  const out: ResInfo[] = []
  for (const [first, ...rest] of segments.slice(1)) {
    if (!first || first.eq <= 0) continue
    const props = new Map<string, string>()
    for (const t of rest) if (t.eq > 0) props.set(t.text.slice(0, t.eq).toLowerCase(), t.text.slice(t.eq + 1))
    out.push({
      method: (first.text.slice(0, first.eq).split('/')[0] as string).toLowerCase(),
      result: first.text.slice(first.eq + 1).toLowerCase(),
      props,
    })
  }
  return out
}

/**
 * Whether the first Authentication-Results field (the one this server prepended; it removes forged ones with its own
 * authserv-id, and `clean_auth_results` renames the rest) says the From domain is authenticated: DMARC pass for that
 * header.from, or a DKIM pass for that domain (RFC 6047 §5).
 */
export function alignedFrom(header: string, fromDomain: string): boolean {
  const field = /^Authentication-Results:([^\r\n]*(?:\r?\n[ \t][^\r\n]*)*)/im.exec(header)?.[1] ?? ''
  const domain = fromDomain.toLowerCase()
  return resinfos(field.replace(/\r?\n[ \t]+/g, ' ')).some(
    (r) =>
      r.result === 'pass' &&
      ((r.method === 'dmarc' && r.props.get('header.from')?.toLowerCase() === domain) ||
        (r.method === 'dkim' && r.props.get('header.d')?.toLowerCase() === domain)),
  )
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
      alignedFrom(header, headerFrom.slice(headerFrom.indexOf('@') + 1))
    return { account, recipient, sender: { envelopeFrom, headerFrom, aligned }, message, stored: null }
  } finally {
    await mail.close()
  }
}
