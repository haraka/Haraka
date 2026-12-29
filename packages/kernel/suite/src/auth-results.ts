import { schema } from '@haraka/config/schema'
import { createServiceRef } from 'haraka/core'
import { authResultsConfigShape, authservKey, ownAuthservId } from 'haraka/mailauth/authserv'
import type { ServiceContext } from 'haraka'
import type { OthersWrite } from '#store'
import { forgedAuthResults, mapFields } from './header-fields.ts'

/**
 * Whose Authentication-Results field a reader trusts at the top of a stored message (RFC 8601 §5): this server's, which
 * it renames on arriving mail (`forgedAuthResults`) and then adds itself, and the front MTA's that delivers here over
 * LMTP or relays (lists.ini `trusted_authserv_id`). Lower case, domains as A-labels, read per call: either file may
 * change.
 */
export interface TrustedAuthserv {
  own(): string
  /** The front MTA's; null when none is configured. */
  front(): string | null
  /** `own()`, then `front()` when it differs. */
  trusted(): readonly string[]
}

export const trustedAuthservRef = createServiceRef<TrustedAuthserv>('suite.trusted-authserv')

export async function trustedAuthserv(ctx: Pick<ServiceContext, 'config' | 'me'>): Promise<TrustedAuthserv> {
  const results = await ctx.config.load('auth_results.ini', schema(authResultsConfigShape))
  const lists = await ctx.config.load('lists.ini', schema({ main: { trusted_authserv_id: 'host?' } }))
  const own = () => ownAuthservId(results.current().value, ctx.me)
  const front = () => {
    const id = lists.current().value.main.trusted_authserv_id
    return id ? authservKey(id) : null
  }
  return {
    own,
    front,
    trusted() {
      const f = front()
      return f === null || f === own() ? [own()] : [own(), f]
    },
  }
}

/**
 * `SharingServiceOptions.othersWrite`: in a message a user writes into another's account (IMAP APPEND and COPY, JMAP
 * Email/import, /set create and /copy into a shared mailbox), the fields claiming this server's authserv-id, which that
 * account's readers would trust, become Original-Authentication-Results. Into one's own account it may keep them: they
 * fool only the writer.
 */
export function renamingForgedAuthResults(own: () => string): OthersWrite {
  return async (message, store, signal) => {
    const range = { blob: message.blob.id, start: 0, end: message.blob.size }
    const text = Buffer.from(await new Response(await store.openPart(range, signal)).arrayBuffer()).toString('latin1')
    const kept = mapFields(text, forgedAuthResults(own()))
    if (kept === text) return message
    const w = store.blobWriter(signal)
    try {
      await w.write(new Uint8Array(Buffer.from(kept, 'latin1')))
      return { ...message, blob: await w.commit(signal) }
    } catch (err) {
      await w.abort().catch(() => undefined)
      throw err
    }
  }
}
