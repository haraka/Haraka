import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { definePluginFor, type MessageBody } from '#core'
import { type Infer, schema } from '@haraka/config/schema'
import type { SmtpHooks } from 'haraka'
import { type DkimKeyStore, dkimKey, signQueued } from '#outbound'

/** dkim.ini `[sign]` as haraka-plugin-dkim 1.x read it. */
export const dkimV3SignShape = {
  /** Sign relayed mail on `queue_outbound`. */
  enabled: 'bool=false',
  /** The selector of `dkim.private.key`, for a sender domain without its own `dkim/<domain>/` directory. */
  selector: 'string?',
  /** The signing domain (`d=`) of `dkim.private.key`. */
  domain: 'host?',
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

/**
 * haraka-plugin-dkim 1.x's keys: `<config>/dkim/<domain>/private` and `selector` of the sender domain or its nearest
 * parent with a directory (never a bare TLD), else `<config>/dkim.private.key` as `[sign] domain` and `selector`.
 */
export function v3KeyStore(configDir: string, sign: DkimV3Config['sign']): DkimKeyStore {
  const read = (file: string) =>
    readFile(path.join(configDir, file), 'utf8').then(
      (text) => text.trim(),
      () => '',
    )
  return {
    async keys(domain) {
      const d = domain.toLowerCase()
      if (!/^[a-z0-9.-]+$/.test(d) || d.includes('..')) return []
      const labels = d.split('.')
      for (let i = 0; i <= labels.length - 2; i++) {
        const name = labels.slice(i).join('.')
        const dir = path.join('dkim', name)
        if (
          !(await stat(path.join(configDir, dir)).then(
            (s) => s.isDirectory(),
            () => false,
          ))
        )
          continue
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

/**
 * The signing half of haraka-plugin-dkim 1.x, which v3 bundled as `dkim`: config/plugins `dkim` now loads v4's
 * verify-only check, and this runs beside it so a v3 dkim.ini `[sign] enabled=true` keeps signing.
 */
export function dkimV3SignPlugin(configDir: string) {
  return definePluginFor<SmtpHooks<MessageBody>>()<DkimV3Config>({
    name: 'dkim',
    config: { file: 'dkim.ini', schema: dkimV3Schema },
    hooks: {
      async queue_outbound(ctx) {
        const { sign, canon } = ctx.config
        if (!sign.enabled) return
        const headers = sign.headers.map((h) => h.toLowerCase())
        if (!headers.includes('from')) headers.push('from')
        await signQueued(ctx, v3KeyStore(configDir, sign), {
          canonicalization: `relaxed/${canon.body}`,
          headers,
          oversign: [],
          expire: 0,
        })
      },
    },
  })
}
