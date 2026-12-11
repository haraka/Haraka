import type { EsmtpParams, RecipientDsn } from './protocol.ts'

const XTEXT = /^(?:[!-*,-<>-~]|\+[0-9A-F]{2})*$/

/** RFC 3461 §4: xtext is printable ASCII except `+` and `=`, which are hex-escaped as `+XX`. */
export function decodeXtext(text: string): string | null {
  if (!XTEXT.test(text)) return null
  return text.replace(/\+([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

export function encodeXtext(text: string): string {
  let out = ''
  for (const c of text) {
    const n = c.charCodeAt(0)
    out += n < 33 || n > 126 || c === '+' || c === '=' ? `+${n.toString(16).toUpperCase().padStart(2, '0')}` : c
  }
  return out
}

type Notify = NonNullable<RecipientDsn['notify']>[number]
const NOTIFY_VALUES = new Set(['SUCCESS', 'FAILURE', 'DELAY'])

/** `NEVER`, or a comma list of SUCCESS/FAILURE/DELAY (RFC 3461 §4.1). */
export function parseNotify(value: string | true): readonly Notify[] | null {
  if (value === true) return null
  const items = value.toUpperCase().split(',')
  if (items.length === 1 && items[0] === 'NEVER') return ['NEVER']
  if (new Set(items).size !== items.length || !items.every((v) => NOTIFY_VALUES.has(v))) return null
  return items as Notify[]
}

/** `addr-type;xtext` (RFC 3461 §4.2). */
export function parseOrcpt(value: string | true): { type: string; address: string } | null {
  if (value === true) return null
  const semi = value.indexOf(';')
  if (semi < 1) return null
  const type = value.slice(0, semi)
  if (!/^[A-Za-z0-9-]+$/.test(type)) return null
  const address = decodeXtext(value.slice(semi + 1))
  if (address === null || address === '') return null
  return { type: type.toLowerCase(), address }
}

export interface MailDsn {
  readonly ret?: 'FULL' | 'HDRS'
  readonly envid?: string
}

export function parseRet(value: string | true): 'FULL' | 'HDRS' | null {
  if (value === true) return null
  const v = value.toUpperCase()
  return v === 'FULL' || v === 'HDRS' ? v : null
}

/** ENVID: xtext, at most 100 characters (RFC 3461 §4.4). */
export function parseEnvid(value: string | true): string | null {
  if (value === true || value.length > 100) return null
  return decodeXtext(value)
}

/** The DSN fields of validated MAIL parameters. */
export function mailDsn(params: EsmtpParams): MailDsn {
  const ret = params.RET === undefined ? null : parseRet(params.RET)
  const envid = params.ENVID === undefined ? null : parseEnvid(params.ENVID)
  return { ...(ret && { ret }), ...(envid !== null && { envid }) }
}

/** The DSN fields of validated RCPT parameters. */
export function recipientDsn(params: EsmtpParams): RecipientDsn {
  const notify = params.NOTIFY === undefined ? null : parseNotify(params.NOTIFY)
  const orcpt = params.ORCPT === undefined ? null : parseOrcpt(params.ORCPT)
  return { ...(notify && { notify }), ...(orcpt && { orcpt }) }
}
