import { createServiceRef } from '#core'
import type { AuthFailureSink, DirectoryBackend } from './directory.ts'
import type { SaslService } from './sasl.ts'
import type { AuthPolicy } from './sasl/authenticator.ts'

export const saslServiceRef = createServiceRef<SaslService>('auth.sasl')
export const directoryServiceRef = createServiceRef<DirectoryBackend>('auth.directory')
export const authFailureSinkRef = createServiceRef<AuthFailureSink>('auth.failures')
/** The server's auth.ini policy: every auth plugin's `Authenticator` takes it, so all SMTP AUTH follows one rule. */
export const authPolicyRef = createServiceRef<Partial<AuthPolicy>>('auth.policy')
