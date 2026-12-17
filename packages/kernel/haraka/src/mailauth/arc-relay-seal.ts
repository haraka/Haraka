import path from 'node:path'
import { defineNote, definePluginFor, type JsonValue, type MessageBody } from '#core'
import { type DkimKeyStore, dkimKeyStoreRef, fileKeyStore } from '#outbound'
import type { SmtpHooks } from 'haraka'
import { v3KeyStore } from './dkim-v3-sign.ts'
import { type ArcSealConfig, arcSealConfig, createArcSealer, headerFields } from './seal.ts'

/** haraka-plugin-arc's notes: seal or not, and the envelope sender to check SPF for (before an SRS rewrite). */
const ARC_SEAL = defineNote<JsonValue>('arc_seal', 'transaction')
const ARC_ORIGINAL_SENDER = defineNote<JsonValue>('arc_original_sender', 'transaction')

export interface ArcRelaySealOptions {
  readonly configDir: string
  /** dkim_sign.ini `keys_dir`, read per message so a reload applies. */
  readonly keysDir: () => string
}

/**
 * The sealing half of haraka-plugin-arc 1.0 (MIT, Matt Sergeant) for relayed SMTP transactions, with `arc.ini [seal]`
 * and `createArcSealer`: config/plugins `arc` loads v4's verify-only check, and this runs beside it. The key is the
 * `[seal] domain`'s first DKIM key: a `dkimKeyStoreRef` service, else dkim_sign.ini `keys_dir`, else
 * haraka-plugin-dkim's `dkim/<domain>/private` and `selector`.
 */
export function arcRelaySealPlugin({ configDir, keysDir }: ArcRelaySealOptions) {
  const v3Keys = v3KeyStore(configDir, {})
  const fileStores = new Map<string, DkimKeyStore>()
  const fileStore = (dir: string) => {
    let store = fileStores.get(dir)
    if (!store) {
      store = fileKeyStore(dir)
      fileStores.set(dir, store)
    }
    return store
  }
  return definePluginFor<SmtpHooks<MessageBody>>()<{ seal: ArcSealConfig }>({
    name: 'arc',
    config: { file: 'arc.ini', schema: arcSealConfig },
    hooks: {
      async data_post(ctx) {
        const { seal } = ctx.config
        const txn = ctx.txn
        if (!seal.enabled || !seal.domain || !txn.body) return
        const note = txn.notes.get(ARC_SEAL)
        if (note === false || (note !== true && !(seal.relayed && txn.relaying))) return
        const store = ctx.services.find(dkimKeyStoreRef) ?? fileStore(path.resolve(configDir, keysDir()))
        const sealer = createArcSealer({
          domain: seal.domain,
          async keys(domain, signal) {
            const keys = await store.keys(domain, signal)
            if (keys.length > 0) return keys
            return (await v3Keys.keys(domain)).filter((k) => k.domain === domain)
          },
          dns: ctx.dns,
          me: seal.authserv_id ?? ctx.session.local.host,
          timeoutMs: seal.timeout,
          log: ctx.log,
        })
        const sender = txn.notes.get(ARC_ORIGINAL_SENDER)
        const block = await sealer.message({
          origin: {
            ip: ctx.remote.ip,
            helo: ctx.session.hello?.host ?? null,
            sender: typeof sender === 'string' ? sender : (txn.mailFrom?.address ?? ''),
            log: ctx.log,
          },
          body: txn.body.stream(),
          signal: ctx.signal,
        })
        if (block === null) {
          ctx.results.add({ skip: 'not sealed' })
          return
        }
        // each field goes on top of the one before: ARC-Seal ends up first
        for (const f of headerFields(block).reverse()) txn.headers.prepend(f.name, f.value)
        ctx.results.add({ pass: 'sealed' })
      },
    },
  })
}
