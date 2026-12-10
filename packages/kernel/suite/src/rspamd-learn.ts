import { type BlobId, definePluginFor } from '@haraka/core'
import { schema } from '@haraka/config/schema'
import { learn, type RspamdConfig, rspamdConfigShape } from '@haraka/rspamd'
import { type StoreHooks, storeServiceRef, uidSet } from '@haraka/store'

const isJunk = (m: { readonly specialUse: readonly string[] }) => m.specialUse.includes('\\Junk')
const isTrash = (m: { readonly specialUse: readonly string[] }) => m.specialUse.includes('\\Trash')

/**
 * Spam training from the user's own sorting (07 §5): a move into `\Junk` learns spam, a move out of `\Junk` (not to
 * `\Trash`) learns ham. It reads the moved messages from the store after the commit, as the observe hook fires.
 */
export const rspamdLearn = definePluginFor<StoreHooks>()<RspamdConfig>({
  name: 'rspamd_learn',
  config: { file: 'rspamd.ini', schema: schema(rspamdConfigShape) },
  hooks: {
    async message_moved(ctx, from, to, mapping) {
      if (!ctx.config.main.learn) return
      const kind = isJunk(to) && !isJunk(from) ? 'spam' : isJunk(from) && !isJunk(to) && !isTrash(to) ? 'ham' : null
      if (!kind) return
      const store = await ctx.services.get(storeServiceRef).open(ctx.event.account, ctx.signal)
      try {
        const uids = mapping.map(([, uid]) => uid)
        for await (const page of store.fetchMeta(to.id, uidSet(uids), ['blob', 'size'], {}, ctx.signal)) {
          for (const m of page) {
            const body = await store.openPart({ blob: m.blob as BlobId, start: 0, end: m.size as number }, ctx.signal)
            try {
              await learn(ctx.config.main, kind, body, ctx.signal)
              ctx.log.info(`rspamd learned uid ${m.uid} as ${kind}`)
            } catch (err) {
              ctx.log.warn(`rspamd learn${kind} failed for uid ${m.uid}: ${(err as Error).message}`)
            }
          }
        }
      } finally {
        await store.close()
      }
    },
  },
})
