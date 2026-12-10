import type { Reply, TlsInfo } from '@haraka/core'
import type { Engine } from '@haraka/wire'
import type { SmtpCommand } from './commands.ts'
import type { PeerCapabilities } from './extensions.ts'

export type SmtpClientInput =
  /** Commands sent together when the peer advertised PIPELINING (RFC 2920 groups), else one at a time. */
  | { readonly type: 'send'; readonly commands: readonly SmtpCommand[] }
  /** Message bytes after the 354; the engine dot-stuffs, or frames BDAT when CHUNKING is in use. */
  | { readonly type: 'data'; readonly source: ReadableStream<Uint8Array>; readonly chunking: boolean }
  /** SASL continuation, base64. */
  | { readonly type: 'auth-response'; readonly response: string }

export type SmtpClientEvent =
  | { readonly type: 'greeting'; readonly reply: Reply }
  | { readonly type: 'capabilities'; readonly capabilities: PeerCapabilities; readonly reply: Reply }
  /** One per command sent, in order; `command` is the command it answers. */
  | { readonly type: 'reply'; readonly command: SmtpCommand['verb'] | 'DATA-END'; readonly reply: Reply }
  /** LMTP: per-recipient replies after DATA, in RCPT order. */
  | { readonly type: 'lmtp-replies'; readonly replies: readonly Reply[] }
  | { readonly type: 'auth-challenge'; readonly challenge: string }
  /** STARTTLS completed; the peer's capabilities are void until the next EHLO (RFC 3207 §4.2). */
  | { readonly type: 'tls-established'; readonly tls: TlsInfo }
  | { readonly type: 'protocol-error'; readonly error: 'bad-reply' | 'reply-too-long' | 'unexpected-reply' }
  | { readonly type: 'closed'; readonly error?: Error }

export interface SmtpClientOptions {
  readonly mode: 'smtp' | 'lmtp'
  readonly helo: string
  readonly maxReplyLines: number
}

export interface SmtpClientEngine extends Engine<SmtpClientInput, SmtpClientEvent> {
  /** LMTP replies received so far for the current DATA, before every accepted recipient has been answered. */
  readonly pendingLmtpReplies?: readonly Reply[]
}
export type SmtpClientEngineFactory = (opts: SmtpClientOptions) => SmtpClientEngine
