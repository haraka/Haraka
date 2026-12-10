import { createExtensionPoint, createServiceRef } from '@haraka/core'
import type { AuthFailureSink, DirectoryBackend } from './directory.ts'
import type { SaslMechanism, SaslService } from './sasl.ts'

export const saslServiceRef = createServiceRef<SaslService>('auth.sasl')
export const directoryServiceRef = createServiceRef<DirectoryBackend>('auth.directory')
export const authFailureSinkRef = createServiceRef<AuthFailureSink>('auth.failures')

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
