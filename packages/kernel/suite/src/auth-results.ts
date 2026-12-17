import { schema } from '@haraka/config/schema'
import { createServiceRef } from 'haraka/core'
import { authResultsConfigShape, ownAuthservId } from 'haraka/mailauth/authserv'
import type { ServiceContext } from 'haraka'

/**
 * Whose Authentication-Results field a reader trusts at the top of a stored message (RFC 8601 §5): this server's,
 * which it strips from arriving mail and then adds itself, and the front MTA's that delivers here over LMTP or relays
 * (lists.ini `trusted_authserv_id`). Lower case, read per call: either file may change.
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
  const front = () => lists.current().value.main.trusted_authserv_id?.toLowerCase() ?? null
  return {
    own,
    front,
    trusted() {
      const f = front()
      return f === null || f === own() ? [own()] : [own(), f]
    },
  }
}
