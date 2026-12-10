import type { Cancellable } from '@haraka/core'
import type { AuthResult, MechanismName, SaslContext, SaslExchange, SaslMechanism, SaslService } from '../sasl.ts'
import type { Authenticator } from './authenticator.ts'
import { failure } from './exchange.ts'

export interface SaslServiceOptions {
  readonly authenticator: Authenticator
  /** In advertisement order. */
  readonly mechanisms: readonly SaslMechanism[]
}

export interface SaslServiceImpl extends SaslService {
  /** Adds a mechanism (`saslMechanismsExtensionPoint`); a later one with the same name replaces it. */
  add(mechanism: SaslMechanism): void
}

/**
 * The shared SASL service. A mechanism is offered when the connection has the TLS it needs, a channel binding when it
 * is -PLUS, and the directory can verify what it carries (SCRAM secrets, tokens).
 */
export function createSaslService(options: SaslServiceOptions): SaslServiceImpl {
  const auth = options.authenticator
  const byName = new Map<string, SaslMechanism>()
  for (const m of options.mechanisms) byName.set(m.name.toUpperCase(), m)

  const usable = (m: SaslMechanism, ctx: SaslContext): boolean => {
    // RFC 3207 §4.2 (and STARTTLS/STLS alike) discards all pre-TLS state, so no mechanism authenticates before TLS
    // (v3 #3718); `plaintext_without_tls` allows those that do not need it
    if (!ctx.tls && (m.requiresTls || !auth.policy.plaintextWithoutTls)) return false
    if (m.channelBinding && !(ctx.tls && (ctx.tls.version === 'TLSv1.3' || ctx.tlsServerEndPoint))) return false
    if (m.verifies.includes('scram') && !auth.directory.capabilities.scram) return false
    if (m.verifies.includes('token') && auth.tokens.length === 0) return false
    if (m.verifies.includes('certificate') && !(ctx.tls?.verified && ctx.tls.peer)) return false
    return true
  }

  return {
    add(mechanism) {
      byName.set(mechanism.name.toUpperCase(), mechanism)
    },
    mechanisms(ctx) {
      return [...byName.values()].filter((m) => usable(m, ctx)).map((m) => m.name)
    },
    start(mechanism: MechanismName, ctx: SaslContext): SaslExchange | null {
      const m = byName.get(mechanism.toUpperCase())
      if (!m) return null
      if (!usable(m, ctx)) return { step: async () => failure('mechanism-unavailable'), abort() {} }
      return m.start(ctx)
    },
    async verifyPassword(
      username: string,
      password: string,
      ctx: SaslContext,
      signal?: Cancellable,
    ): Promise<AuthResult> {
      if (!ctx.tls && !auth.policy.plaintextWithoutTls) return { ok: false, reason: 'mechanism-unavailable' }
      return auth.password(ctx, 'PLAIN', username, password, null, {}, signal)
    },
    holds: async (identity, signal) => (await auth.current(identity, signal)) !== null,
  }
}
