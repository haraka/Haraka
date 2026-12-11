import { createExtensionPoint, createServiceRef } from '@haraka/core'
import type { AuthFailureSink, DirectoryBackend } from './directory.ts'
import type { SaslMechanism, SaslService } from './sasl.ts'
import type { AuthPolicy } from './sasl/authenticator.ts'

export const saslServiceRef = createServiceRef<SaslService>('auth.sasl')
export const directoryServiceRef = createServiceRef<DirectoryBackend>('auth.directory')
export const authFailureSinkRef = createServiceRef<AuthFailureSink>('auth.failures')
/** The server's auth.ini policy: every auth plugin's `Authenticator` takes it, so all SMTP AUTH follows one rule. */
export const authPolicyRef = createServiceRef<Partial<AuthPolicy>>('auth.policy')

export const saslMechanismsExtensionPoint = createExtensionPoint<{ add(mechanism: SaslMechanism): void }>(
  'auth.saslMechanisms',
)
/** One directory per server; several register only when routing by domain or tenant (first match wins). */
export const directoryBackendsExtensionPoint = createExtensionPoint<{
  add(
    backend: DirectoryBackend,
    match?: { readonly domains?: readonly string[]; readonly tenants?: readonly string[] },
  ): void
}>('auth.directoryBackends')
