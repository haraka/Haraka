import type { Address, EsmtpParams, HeaderEditor, HeaderField, Logger, MessageBody, TransactionCtx } from '@haraka/core'
import { Address as EmailAddress } from '@haraka/email-address'
import { Action, type Negotiated, type Packet, Protocol, ProtocolError, Response, splitCstrings } from './protocol.ts'

const NEEDS: Readonly<Record<string, number>> = {
  [Response.addHeader]: Action.addHeaders,
  [Response.insertHeader]: Action.addHeaders,
  [Response.changeHeader]: Action.changeHeaders,
  [Response.addRcpt]: Action.addRcpt,
  [Response.addRcptPar]: Action.addRcptPar,
  [Response.delRcpt]: Action.delRcpt,
  [Response.changeFrom]: Action.changeFrom,
  [Response.replaceBody]: Action.changeBody,
  [Response.quarantine]: Action.quarantine,
}

/** RFC 5322 §2.2.3 unfolding, as `HeaderEditor.remove` compares values. */
const unfold = (raw: string): string =>
  raw
    .replace(/\r?\n(?=[ \t])/g, '')
    .replace(/^[ \t]+/, '')
    .replace(/(?<![ \t])[ \t]+$/, '')

const address = (raw: string): Address => {
  const bare = raw.trim().replace(/^<(.*)>$/, '$1')
  return new EmailAddress(`<${bare}>`) as unknown as Address
}

function esmtpParams(text: string | undefined): EsmtpParams {
  const out: Record<string, string | true> = {}
  for (const word of (text ?? '').split(/\s+/).filter(Boolean)) {
    const eq = word.indexOf('=')
    if (eq < 0) out[word.toUpperCase()] = true
    else out[word.slice(0, eq).toUpperCase()] = word.slice(eq + 1)
  }
  return out
}

/**
 * smfi_chgheader: the `index`th (1-based; 0 means 1) field named `name` gets `value` in place, or is deleted when
 * `value` is empty; a missing field is added. `HeaderEditor.remove` matches by name and value, so fields with the
 * same name and value as the target are put back where they were.
 */
function changeHeader(headers: HeaderEditor, index: number, name: string, value: string): void {
  const lower = name.toLowerCase()
  const all = [...headers.fields()]
  const positions = all.flatMap((f, i) => (f.name.toLowerCase() === lower ? [i] : []))
  const at = positions[Math.max(index, 1) - 1]
  if (at === undefined) {
    if (value !== '') headers.add(name, value)
    return
  }
  const old = unfold((all[at] as HeaderField).raw)
  headers.remove(name, old)
  let skipped = 0
  for (const p of positions) {
    const f = all[p] as HeaderField
    if (p !== at && unfold(f.raw) !== old) continue
    if (p === at && value === '') skipped++
    else headers.insert(p - skipped, f.name, p === at ? value : f.raw.replace(/^ /, ''))
  }
}

/**
 * Applies a milter's end-of-message modifications in the order sent (Postfix applies them in order too). Returns
 * the quarantine reason when the milter asked for one. A modification the milter did not negotiate, or a malformed
 * one, is a protocol error.
 */
export async function applyModifications(
  ctx: TransactionCtx<unknown, MessageBody>,
  mods: readonly Packet[],
  negotiated: Negotiated,
  log: Logger,
): Promise<string | null> {
  const txn = ctx.txn
  const headers = ctx.headers
  const lead = (negotiated.protocol & Protocol.headerLeadingSpace) !== 0
  // milters fold with bare LF, as Sendmail and Postfix send headers to them
  const value = (v = '') => (lead ? v.replace(/^ /, '') : v).replace(/\r?\n/g, '\r\n')
  let quarantine: string | null = null
  const body: Buffer[] = []
  for (const m of mods) {
    if (((NEEDS[m.code] as number) & negotiated.actions) === 0)
      throw new ProtocolError(`modification '${m.code}' was not negotiated`)
    const indexed = m.code === Response.changeHeader || m.code === Response.insertHeader
    if (indexed && m.data.length < 4) throw new ProtocolError(`short '${m.code}' modification`)
    const strings = splitCstrings(indexed ? m.data.subarray(4) : m.data)
    const [first = '', second] = strings
    switch (m.code) {
      case Response.addHeader:
        headers.add(first, value(second))
        break
      case Response.insertHeader:
        headers.insert(m.data.readUInt32BE(0), first, value(second))
        break
      case Response.changeHeader:
        changeHeader(headers, m.data.readUInt32BE(0), first, value(second))
        break
      case Response.addRcpt:
      case Response.addRcptPar:
        txn.envelope.addRecipient(address(first), esmtpParams(second))
        break
      case Response.delRcpt: {
        const gone = address(first).address.toLowerCase()
        const i = txn.rcpts.findIndex((r) => r.address.address.toLowerCase() === gone)
        if (i >= 0) txn.envelope.removeRecipient(i)
        else log.info(`milter delrcpt ${first}: not a recipient`)
        break
      }
      case Response.changeFrom:
        txn.envelope.setMailFrom(address(first), second === undefined ? undefined : esmtpParams(second))
        break
      case Response.replaceBody:
        body.push(Buffer.from(m.data))
        break
      default:
        quarantine = first || 'quarantined'
    }
  }
  if (body.length) (txn.body as MessageBody).replaceBody(Buffer.concat(body))
  return quarantine
}
