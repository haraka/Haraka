/** RFC 8620 and RFC 8621 object shapes the webmail reads and writes. Only the properties the client uses are typed. */

export type Id = string
export type UTCDate = string

export const CAPABILITY = {
  core: 'urn:ietf:params:jmap:core',
  mail: 'urn:ietf:params:jmap:mail',
  submission: 'urn:ietf:params:jmap:submission',
  vacation: 'urn:ietf:params:jmap:vacationresponse',
  quota: 'urn:ietf:params:jmap:quota',
  sieve: 'urn:ietf:params:jmap:sieve',
  contacts: 'urn:ietf:params:jmap:contacts',
  calendars: 'urn:ietf:params:jmap:calendars',
  calendarsParse: 'urn:ietf:params:jmap:calendars:parse',
  /** RFC 9670. */
  principals: 'urn:ietf:params:jmap:principals',
  /** RFC 9670 §1.5.2: an account capability of accounts owned by a principal. */
  principalsOwner: 'urn:ietf:params:jmap:principals:owner',
  /** draft-ietf-jmap-mail-sharing. */
  mailShare: 'urn:ietf:params:jmap:mail:share',
  /** Haraka's account shares (Delegation/get, /set). */
  delegation: 'https://harakamail.com/jmap/delegation',
  /** Haraka's webmail settings and remote-image proxy (WebmailSettings, ImageProxy/sign). */
  webmail: 'https://harakamail.com/jmap/webmail',
  /** Fastmail's MaskedEmail extension. */
  masked: 'https://www.fastmail.com/dev/maskedemail',
  /** Haraka's public booking pages (BookingPage, Booking). */
  booking: 'https://harakamail.com/jmap/booking',
  /** draft-ietf-jmap-filenode §2.1 (experimental). */
  filenode: 'urn:ietf:params:jmap:filenode',
  /** draft-ietf-extra-email-snooze (expired): the `snoozed` Email property and mailbox role. */
  snooze: 'urn:ietf:params:jmap:mail:snooze',
} as const

export interface CoreCapability {
  readonly maxSizeUpload: number
  readonly maxConcurrentUpload: number
  readonly maxSizeRequest: number
  readonly maxConcurrentRequests: number
  readonly maxCallsInRequest: number
  readonly maxObjectsInGet: number
  readonly maxObjectsInSet: number
  readonly collationAlgorithms: readonly string[]
}

/** Haraka's booking capability: where pages are served, and which video call provider is loaded. */
export interface BookingCapability {
  readonly url: string
  /** `VideoProvider.id`; null when a page's bookings get no video call. */
  readonly videoProvider: string | null
  /** A new meeting may get a video call: a provider is loaded and the user's domain allows it. */
  readonly videoCalls?: boolean
  /** False when the user's domain does not allow booking pages (video calls on events may still be on). */
  readonly pages?: false
}

export interface Account {
  readonly name: string
  readonly isPersonal: boolean
  readonly isReadOnly: boolean
  readonly accountCapabilities: Readonly<Record<string, unknown>>
}

/** RFC 8620 §2. */
export interface Session {
  readonly capabilities: Readonly<Record<string, unknown>>
  readonly accounts: Readonly<Record<Id, Account>>
  readonly primaryAccounts: Readonly<Record<string, Id>>
  readonly username: string
  readonly apiUrl: string
  readonly downloadUrl: string
  readonly uploadUrl: string
  readonly eventSourceUrl: string
  readonly state: string
}

export type Invocation = [name: string, args: Record<string, unknown>, callId: string]

export interface ResultReference {
  readonly resultOf: string
  readonly name: string
  readonly path: string
}

export interface MailboxRights {
  readonly mayReadItems: boolean
  readonly mayAddItems: boolean
  readonly mayRemoveItems: boolean
  readonly maySetSeen: boolean
  readonly maySetKeywords: boolean
  readonly mayCreateChild: boolean
  readonly mayRename: boolean
  readonly mayDelete: boolean
  readonly maySubmit: boolean
  readonly mayShare?: boolean
}

export type MailboxRole = 'inbox' | 'drafts' | 'sent' | 'trash' | 'junk' | 'archive' | 'important' | 'all' | 'flagged'

export interface Mailbox {
  readonly id: Id
  readonly name: string
  readonly parentId: Id | null
  readonly role: MailboxRole | string | null
  readonly sortOrder: number
  readonly totalEmails: number
  readonly unreadEmails: number
  readonly totalThreads: number
  readonly unreadThreads: number
  readonly myRights?: MailboxRights
  readonly isSubscribed?: boolean
  /** Who else may use it (jmap-mail-sharing); null unless the user may share it. */
  readonly shareWith?: ShareWith | null
}

/** A `shareWith` map: principal id → JMAP rights object. */
export type ShareWith = Readonly<Record<Id, Readonly<Record<string, boolean>>>>

export interface EmailAddress {
  readonly name: string | null
  readonly email: string
}

export interface EmailBodyPart {
  readonly partId: string | null
  readonly blobId: Id | null
  readonly size: number
  readonly name: string | null
  readonly type: string
  readonly charset?: string | null
  readonly disposition?: string | null
  readonly cid?: string | null
  readonly subParts?: readonly EmailBodyPart[] | null
}

export interface EmailBodyValue {
  readonly value: string
  readonly isEncodingProblem?: boolean
  readonly isTruncated?: boolean
}

export type Keywords = Readonly<Record<string, true>>

export interface Email {
  readonly id: Id
  readonly blobId: Id
  readonly threadId: Id
  readonly mailboxIds: Readonly<Record<Id, true>>
  readonly keywords: Keywords
  readonly size: number
  readonly receivedAt: UTCDate
  readonly messageId?: readonly string[] | null
  readonly inReplyTo?: readonly string[] | null
  readonly references?: readonly string[] | null
  readonly from: readonly EmailAddress[] | null
  readonly to: readonly EmailAddress[] | null
  readonly cc?: readonly EmailAddress[] | null
  readonly bcc?: readonly EmailAddress[] | null
  readonly replyTo?: readonly EmailAddress[] | null
  readonly sender?: readonly EmailAddress[] | null
  readonly subject: string | null
  readonly sentAt?: UTCDate | null
  readonly hasAttachment: boolean
  readonly preview: string
  readonly textBody?: readonly EmailBodyPart[]
  readonly htmlBody?: readonly EmailBodyPart[]
  readonly attachments?: readonly EmailBodyPart[]
  readonly bodyValues?: Readonly<Record<string, EmailBodyValue>>
  readonly 'header:List-Unsubscribe:asURLs'?: readonly string[] | null
  readonly 'header:Authentication-Results:all'?: readonly string[] | null
  readonly 'header:Received:all'?: readonly string[] | null
  /** When a message in the Snoozed folder returns; null elsewhere. Asked for only with the snooze capability. */
  readonly snoozed?: Snoozed | null
}

export interface Snoozed {
  readonly until: UTCDate
  readonly moveToMailboxId: Id | null
}

export interface Thread {
  readonly id: Id
  readonly emailIds: readonly Id[]
}

export interface Identity {
  readonly id: Id
  readonly name: string
  readonly email: string
  readonly replyTo: readonly EmailAddress[] | null
  readonly bcc: readonly EmailAddress[] | null
  readonly textSignature: string
  readonly htmlSignature: string
  readonly mayDelete: boolean
  /** The webmail's own mark: another account's address the user may send from (its id is prefixed with it). */
  readonly accountId?: Id
}

export interface VacationResponse {
  readonly id: 'singleton'
  readonly isEnabled: boolean
  readonly fromDate: UTCDate | null
  readonly toDate: UTCDate | null
  readonly subject: string | null
  readonly textBody: string | null
  readonly htmlBody: string | null
}

export interface FilterCondition {
  readonly inMailbox?: Id
  readonly inMailboxOtherThan?: readonly Id[]
  readonly before?: UTCDate
  readonly after?: UTCDate
  readonly minSize?: number
  readonly maxSize?: number
  readonly hasKeyword?: string
  readonly notKeyword?: string
  readonly hasAttachment?: boolean
  readonly text?: string
  readonly from?: string
  readonly to?: string
  readonly cc?: string
  readonly bcc?: string
  readonly subject?: string
  readonly body?: string
}

export interface FilterOperator {
  readonly operator: 'AND' | 'OR' | 'NOT'
  readonly conditions: readonly Filter[]
}

export type Filter = FilterCondition | FilterOperator

export interface Comparator {
  readonly property: string
  readonly isAscending?: boolean
  readonly collation?: string
}

/** RFC 8620 §7.1. */
export interface StateChange {
  readonly '@type': 'StateChange'
  readonly changed: Readonly<Record<Id, Readonly<Record<string, string>>>>
}

export interface SetError {
  readonly type: string
  readonly description?: string
  readonly properties?: readonly string[]
  /** `alreadyExists`: the sibling that holds the name (draft-ietf-jmap-filenode §3.4). */
  readonly existingId?: Id
  /** `blobNotFound`: the blob ids the server does not know. */
  readonly notFound?: readonly Id[]
}

export interface SetResponse<T> {
  readonly accountId: Id
  readonly oldState: string | null
  readonly newState: string
  readonly created?: Readonly<Record<Id, T>> | null
  readonly updated?: Readonly<Record<Id, Partial<T> | null>> | null
  readonly destroyed?: readonly Id[] | null
  readonly notCreated?: Readonly<Record<Id, SetError>> | null
  readonly notUpdated?: Readonly<Record<Id, SetError>> | null
  readonly notDestroyed?: Readonly<Record<Id, SetError>> | null
}

export interface GetResponse<T> {
  readonly accountId: Id
  readonly state: string
  readonly list: readonly T[]
  readonly notFound: readonly Id[]
}

export interface ChangesResponse {
  readonly accountId: Id
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: readonly Id[]
  readonly updated: readonly Id[]
  readonly destroyed: readonly Id[]
  /** Mailbox/changes only (RFC 8621 §2.2). */
  readonly updatedProperties?: readonly string[] | null
}

export interface QueryResponse {
  readonly accountId: Id
  readonly queryState: string
  readonly canCalculateChanges: boolean
  readonly position: number
  readonly ids: readonly Id[]
  readonly total?: number
  readonly limit?: number
}

export interface QueryChangesResponse {
  readonly accountId: Id
  readonly oldQueryState: string
  readonly newQueryState: string
  readonly total?: number
  readonly removed: readonly Id[]
  readonly added: readonly { readonly id: Id; readonly index: number }[]
}

export interface UploadResponse {
  readonly accountId: Id
  readonly blobId: Id
  readonly type: string
  readonly size: number
}

/** RFC 9425 §4. */
export interface Quota {
  readonly id: Id
  readonly resourceType: 'count' | 'octets' | string
  readonly used: number
  readonly hardLimit: number
  readonly scope: 'account' | 'domain' | 'global' | string
  readonly name: string
  readonly types: readonly string[]
}

/** draft-ietf-jmap-filenode §3.1.2. */
export interface FileNodeRights {
  readonly mayRead: boolean
  readonly mayAddChildren: boolean
  readonly mayRename: boolean
  readonly mayDelete: boolean
  readonly mayModifyContent: boolean
  readonly mayShare: boolean
}

/** draft-ietf-jmap-filenode §2.1: the account capability. */
export interface FileNodeCapability {
  readonly maxFileNodeDepth: number | null
  readonly maxSizeFileNodeName: number
  readonly forbiddenNameChars: string | null
  readonly supportedNodeTypes: readonly string[]
  readonly fileNodeQuerySortOptions: readonly string[]
  readonly mayCreateTopLevelFileNode: boolean
  readonly caseInsensitiveNames: boolean
}

/** Where a trashed node was (`harakamail.com:trashedFrom`, a Haraka property returned only when asked for). */
export interface TrashedFrom {
  readonly parentId: Id | null
  readonly name: string
  readonly at: UTCDate
}

/**
 * A File, Directory or a node of another type (draft-ietf-jmap-filenode §3.1). A Directory the user can see but not
 * read has `null` dates (§6); a File has no `myRights`: it takes its folder's.
 */
export interface FileNode {
  readonly id: Id
  readonly '@type': 'File' | 'Directory' | (string & {})
  readonly parentId: Id | null
  readonly name: string
  readonly created?: UTCDate | null
  readonly modified?: UTCDate | null
  readonly changed?: UTCDate | null
  readonly myRights?: FileNodeRights | null
  readonly isSubscribed?: boolean
  readonly shareWith?: ShareWith | null
  readonly role?: string | null
  readonly blobId?: Id | null
  readonly size?: number | null
  readonly mediaType?: string | null
  readonly 'harakamail.com:trashedFrom'?: TrashedFrom | null
}
