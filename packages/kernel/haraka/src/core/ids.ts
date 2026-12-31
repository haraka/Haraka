declare const brand: unique symbol

/** A nominal type over a primitive: ids of different kinds cannot be swapped by accident. Cast with `as` at the boundary that mints them. */
export type Brand<T, B extends string> = T & { readonly [brand]: B }

/**
 * The id of a session; v3 `connection.uuid`. Log parsers depend on the format.
 * @v3 connection.uuid
 */
export type SessionId = Brand<string, 'SessionId'>

/** `<SessionId>.<n>`, n counting transactions in the session from 1. */
export type TransactionId = Brand<`${string}.${number}`, 'TransactionId'>

/** Outbound queue item: `<TransactionId>.<k>`, one per destination domain split. */
export type QueueId = Brand<string, 'QueueId'>

/** A W3C trace-context trace id (32 lower-case hex); it survives inbound, queue and outbound. */
export type TraceId = Brand<string, 'TraceId'>

/** An IMAP, POP3 or ManageSieve command id within a session: `<SessionId>.<n>`; the client tag is a separate field. */
export type CommandId = Brand<`${string}.${number}`, 'CommandId'>

/** The id of a tenant. */
export type TenantId = Brand<string, 'TenantId'>
/** A domain name. */
export type DomainName = Brand<string, 'DomainName'>
/** The id of a person, group or service that can authenticate. */
export type PrincipalId = Brand<string, 'PrincipalId'>

/** The mail store's account. Every individual principal with a mailbox has exactly one. */
export type AccountId = Brand<string, 'AccountId'>
/** Stable across RENAME (RFC 8474 MAILBOXID). */
export type MailboxId = Brand<string, 'MailboxId'>
/** Per account, stable across COPY/MOVE: RFC 8474 EMAILID and the JMAP Email id. */
export type MessageId = Brand<string, 'MessageId'>
/** RFC 8474 THREADID and the JMAP Thread id. */
export type ThreadId = Brand<string, 'ThreadId'>
export type { BlobId } from '@haraka/message-index/ids'

/** IMAP UID: 32-bit unsigned, > 0, strictly increasing within one UIDVALIDITY. */
export type Uid = number
export type UidValidity = number
/** RFC 7162 mod-sequence: one counter per account, 63-bit, so never a JS number. */
export type Modseq = bigint

/** A plugin's name. */
export type PluginName = Brand<string, 'PluginName'>
/** A listener's name. */
export type ListenerName = Brand<string, 'ListenerName'>
