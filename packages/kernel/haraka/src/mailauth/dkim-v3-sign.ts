import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { defineNote, definePluginFor, type JsonValue, type Transaction } from '#core'
import { type Infer, schema } from '@haraka/config/schema'
import { parseHeader } from '@haraka/email-address'
import type { HarakaHooks } from 'haraka'
import { type DkimKeyStore, dkimKey, signQueued } from '#outbound'

/** dkim.ini `[sign]` as haraka-plugin-dkim 1.x read it. */
export const dkimV3SignShape = {
  /** Sign relayed mail on `queue_outbound`, and the mail this server generates (DSNs) on `pre_send_trans_email`. */
  enabled: 'bool=false',
  /** The selector of `dkim.private.key`, for a sender domain without its own `dkim/<domain>/` directory. */
  selector: 'string?',
  /** The signing domain (`d=`) of `dkim.private.key`; empty is unset, as v3 read `domain=`. */
  domain: 'string?',
  /** Header fields signed when present; `From` always. */
  headers:
    'list=From,Sender,Reply-To,Subject,Date,Message-ID,To,Cc,MIME-Version,Content-Type,Content-Transfer-Encoding,List-Unsubscribe,List-Unsubscribe-Post',
} as const

/** dkim.ini `[canon]`; headers are always relaxed (RFC 6376 §3.4), as in haraka-plugin-dkim 1.x. */
export const dkimV3CanonShape = {
  /** Body canonicalization. */
  body: 'enum:simple|relaxed=simple',
} as const

const dkimV3Shape = { sign: dkimV3SignShape, canon: dkimV3CanonShape } as const
export const dkimV3Schema = schema(dkimV3Shape)
export type DkimV3Config = Infer<typeof dkimV3Shape>

/** haraka-plugin-dkim 1.x's notes: `dkim_signed` skips the message (and is set once signed), `forward` signs for the envelope. */
const DKIM_SIGNED = defineNote<JsonValue>('dkim_signed', 'transaction')
const FORWARD = defineNote<JsonValue>('forward', 'transaction')

/**
 * haraka-plugin-dkim 1.x's keys: `<config>/dkim/<domain>/private` and `selector` of the sender domain or its nearest
 * parent with a directory (never a bare TLD), else `<config>/dkim.private.key` as `[sign] domain` and `selector`.
 */
export function v3KeyStore(
  configDir: string,
  sign: Partial<Pick<DkimV3Config['sign'], 'domain' | 'selector'>>,
): DkimKeyStore {
  const read = (file: string) =>
    readFile(path.join(configDir, file), 'utf8').then(
      (text) => text.trim(),
      () => '',
    )
  const isDir = (dir: string) =>
    stat(path.join(configDir, dir)).then(
      (s) => s.isDirectory(),
      () => false,
    )
  return {
    async keys(domain) {
      const d = domain.toLowerCase()
      const labels = /^[a-z0-9.-]+$/.test(d) && !d.includes('..') ? d.split('.') : []
      for (let i = 0; i <= labels.length - 2; i++) {
        const name = labels.slice(i).join('.')
        const dir = path.join('dkim', name)
        if (!(await isDir(dir))) continue
        const [key, selector] = await Promise.all([read(path.join(dir, 'private')), read(path.join(dir, 'selector'))])
        if (key && selector) return [dkimKey(name, selector, key)]
        break
      }
      if (!sign.domain || !sign.selector) return []
      const key = await read('dkim.private.key')
      return key ? [dkimKey(sign.domain, sign.selector, key)] : []
    },
  }
}

/** The domain of the one address of a From or Sender value, as `@haraka/email-address` parses it. */
function headerAddresses(value: string): readonly { readonly host?: string }[] | undefined {
  try {
    return parseHeader(value) as { host?: string }[]
  } catch {
    return undefined
  }
}

/**
 * haraka-plugin-dkim 1.x's `get_sender_domain`: the domain of a From with one address (DMARC alignment); with several,
 * the Sender's; the envelope sender's when `notes.forward` is set or nothing else parses. 1.x never falls back to the
 * envelope domain when the From domain has no key, so a forward of someone else's message keeps that author's domain.
 */
export function v3SignDomain(txn: Pick<Transaction, 'headers' | 'mailFrom' | 'notes'>): string | undefined {
  const envelope = txn.mailFrom?.host ? txn.mailFrom.host.toLowerCase() : undefined
  if (txn.notes.get(FORWARD)) return envelope
  const from = txn.headers.get('From')
  if (from.length === 0) return envelope
  const addrs = headerAddresses(from.join('\n'))
  if (!addrs?.length) return envelope
  if (addrs.length === 1 && addrs[0]?.host) return addrs[0].host.toLowerCase()
  const sender = txn.headers.first('Sender')
  return (sender === undefined ? undefined : headerAddresses(sender)?.[0]?.host?.toLowerCase()) ?? envelope
}

/**
 * The signing half of haraka-plugin-dkim 1.x, which v3 bundled as `dkim`: config/plugins `dkim` now loads v4's
 * verify-only check, and this runs beside it so a v3 dkim.ini `[sign] enabled=true` keeps signing. As 1.x, it signs on
 * `queue_outbound` and on `pre_send_trans_email` (DSNs and other mail the server generates), once.
 */
export function dkimV3SignPlugin(configDir: string) {
  const sign = async (ctx: Parameters<typeof signQueued>[0] & { readonly config: DkimV3Config }) => {
    const { sign, canon } = ctx.config
    if (!sign.enabled) return
    if (ctx.txn.notes.get(DKIM_SIGNED)) {
      ctx.results.add({ skip: 'already signed' })
      return
    }
    const headers = sign.headers.map((h) => h.toLowerCase())
    if (!headers.includes('from')) headers.push('from')
    const signed = await signQueued(
      ctx,
      v3KeyStore(configDir, sign),
      { canonicalization: `relaxed/${canon.body}`, headers, oversign: [], expire: 0 },
      [v3SignDomain(ctx.txn) ?? ''],
    )
    if (signed) ctx.txn.notes.set(DKIM_SIGNED, true)
  }
  return definePluginFor<HarakaHooks>()<DkimV3Config>({
    name: 'dkim',
    config: { file: 'dkim.ini', schema: dkimV3Schema },
    hooks: { queue_outbound: sign, pre_send_trans_email: sign },
  })
}
