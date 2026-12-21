import type { Cancellable } from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import type { Principal } from '#auth'
import type { JmapClient } from './auth.ts'

/**
 * s-auth's web session verifier (`auth.web`: session cookie with CSRF, Bearer session tokens, OIDC). Declared by its
 * shape so JMAP and the booking pages need no build-time dependency on it; browsers' EventSource and WebSocket carry
 * only the cookie.
 */
export interface WebAuthLike {
  verifyRequest(
    request: Request,
    info: JmapClient | undefined,
    signal: Cancellable | undefined,
    options: { readonly appPasswords: boolean; readonly service?: string },
  ): Promise<
    | {
        readonly ok: true
        readonly principal: Principal
        readonly via?: string
        readonly identity?: { readonly credential: string }
      }
    | { readonly ok: false }
  >
}

export const webAuthRef = createServiceRef<WebAuthLike>('auth.web')
