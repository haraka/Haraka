import type { AccountId, PrincipalId } from 'haraka/core'
import type { SessionAccount } from './sharing.ts'

/** RFC 8620 §3.2 Invocation: `[name, arguments, methodCallId]`. */
export type Invocation = readonly [name: string, args: Record<string, unknown>, callId: string]

export interface JmapRequest {
  readonly using: readonly string[]
  readonly methodCalls: readonly Invocation[]
  readonly createdIds?: Readonly<Record<string, string>>
}

export interface JmapResponse {
  readonly methodResponses: Invocation[]
  readonly createdIds?: Record<string, string>
  readonly sessionState: string
}

/** The authenticated user a request runs as. */
export interface JmapPrincipal {
  /** RFC 8620 §2 `username`. */
  readonly username: string
  /** The user's own mail account; the store account and the JMAP accountId are the same string. */
  readonly accountId: AccountId
  readonly principalId?: PrincipalId
  readonly name: string
  /** Addresses the user may send as (Identity, EmailSubmission). The first is the primary one. */
  readonly emails: readonly string[]
  /** RFC 9425 quota limits from the directory. */
  readonly quota?: { readonly storage: number | null; readonly messages: number | null }
  /** The client the request came through (MaskedEmail `createdBy`): `Webmail`, an app password's label, an MCP client. */
  readonly client?: string
}

export const CAP = {
  core: 'urn:ietf:params:jmap:core',
  mail: 'urn:ietf:params:jmap:mail',
  submission: 'urn:ietf:params:jmap:submission',
  vacation: 'urn:ietf:params:jmap:vacationresponse',
  websocket: 'urn:ietf:params:jmap:websocket',
  blob: 'urn:ietf:params:jmap:blob',
  quota: 'urn:ietf:params:jmap:quota',
  contacts: 'urn:ietf:params:jmap:contacts',
  mdn: 'urn:ietf:params:jmap:mdn',
  vapid: 'urn:ietf:params:jmap:webpush-vapid',
  filenode: 'urn:ietf:params:jmap:filenode',
  /** Vendor marker for the draft revision; only listed in `capabilities`, no method needs it in `using`. */
  filenodeDraft: 'https://harakamail.com/jmap/filenode-draft',
} as const

/** RFC 8620 §2 core capability limits. */
export interface CoreLimits {
  /** The largest blob upload; with files on, the larger of `maxSizeBlob` and `max_file_size`. */
  readonly maxSizeUpload: number
  /** The largest blob a request holds in memory (attachments, Blob/upload, contact media, Sieve scripts). */
  readonly maxSizeBlob: number
  readonly maxConcurrentUpload: number
  readonly maxSizeRequest: number
  readonly maxConcurrentRequests: number
  readonly maxCallsInRequest: number
  readonly maxObjectsInGet: number
  readonly maxObjectsInSet: number
}

export const DEFAULT_LIMITS: CoreLimits = {
  maxSizeUpload: 50_000_000,
  maxSizeBlob: 50_000_000,
  maxConcurrentUpload: 4,
  maxSizeRequest: 10_000_000,
  maxConcurrentRequests: 4,
  maxCallsInRequest: 32,
  maxObjectsInGet: 500,
  maxObjectsInSet: 500,
}

/** RFC 8620 §2 Session object. */
export interface SessionObject {
  readonly capabilities: Readonly<Record<string, unknown>>
  readonly accounts: Readonly<Record<string, SessionAccount>>
  readonly primaryAccounts: Readonly<Record<string, string>>
  readonly username: string
  readonly apiUrl: string
  readonly downloadUrl: string
  readonly uploadUrl: string
  readonly eventSourceUrl: string
  readonly state: string
}
