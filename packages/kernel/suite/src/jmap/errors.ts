/** RFC 8620 §3.6.2 method-level error types, plus the mail (RFC 8621) and blob (RFC 9404) ones. */
export type MethodErrorType =
  | 'serverUnavailable'
  | 'serverFail'
  | 'serverPartialFail'
  | 'unknownMethod'
  | 'invalidArguments'
  | 'invalidResultReference'
  | 'forbidden'
  | 'accountNotFound'
  | 'accountNotSupportedByMethod'
  | 'accountReadOnly'
  | 'requestTooLarge'
  | 'cannotCalculateChanges'
  | 'stateMismatch'
  | 'anchorNotFound'
  | 'unsupportedSort'
  | 'unsupportedFilter'
  | 'tooManyChanges'
  | 'fromAccountNotFound'
  | 'fromAccountNotSupportedByMethod'
  /** RFC 9404 §4.3 */
  | 'unknownDataType'
  /** draft-ietf-jmap-calendars §5.11 */
  | 'expandDurationTooLarge'
  | 'cannotCalculateOccurrences'
  /** Vendor (`ImageProxy/sign`): too many calls a minute; `retryAfter` seconds. */
  | 'rateLimited'

/** A method call fails as a whole: becomes `["error", {type, description}, callId]`. */
export class MethodError extends Error {
  readonly type: MethodErrorType
  readonly extra: Readonly<Record<string, unknown>>

  constructor(type: MethodErrorType, description?: string, extra: Readonly<Record<string, unknown>> = {}) {
    super(description ?? type)
    this.type = type
    this.extra = extra
  }

  toJSON(): Record<string, unknown> {
    return { type: this.type, ...(this.message !== this.type ? { description: this.message } : {}), ...this.extra }
  }
}

/** RFC 8620 §5.3 SetError types, plus RFC 8621's and RFC 9404's. */
export type SetErrorType =
  | 'forbidden'
  | 'overQuota'
  | 'tooLarge'
  | 'rateLimit'
  | 'notFound'
  | 'invalidPatch'
  | 'willDestroy'
  | 'invalidProperties'
  | 'singleton'
  | 'alreadyExists'
  | 'mailboxHasChild'
  | 'mailboxHasEmail'
  | 'blobNotFound'
  | 'tooManyKeywords'
  | 'tooManyMailboxes'
  | 'invalidEmail'
  | 'tooManyRecipients'
  | 'noRecipients'
  | 'invalidRecipients'
  | 'forbiddenMailFrom'
  | 'forbiddenFrom'
  | 'forbiddenToSend'
  | 'cannotUnsend'
  /** RFC 9007 §2.1 */
  | 'mdnAlreadySent'
  /** RFC 9610 §2.3 */
  | 'addressBookHasContents'
  /** draft-ietf-jmap-calendars §4.3, §5.9 */
  | 'calendarHasEvent'
  /** draft-ietf-jmap-filenode-22 §3.4 */
  | 'nodeHasChildren'
  | 'noSupportedScheduleMethods'
  /**
   * RFC 8620 §3.6.2's method-level type for one object: its write lost to concurrent writes and may work if tried
   * again, while the other objects of the call committed.
   */
  | 'serverUnavailable'

/** One object of a /set or /copy call fails; the others go on. */
export class SetError extends Error {
  readonly type: SetErrorType
  readonly extra: Readonly<Record<string, unknown>>

  constructor(type: SetErrorType, description?: string, extra: Readonly<Record<string, unknown>> = {}) {
    super(description ?? type)
    this.type = type
    this.extra = extra
  }

  toJSON(): Record<string, unknown> {
    return { type: this.type, ...(this.message !== this.type ? { description: this.message } : {}), ...this.extra }
  }
}

export const invalidProperties = (properties: readonly string[], description?: string) =>
  new SetError('invalidProperties', description, { properties })

/** RFC 8620 §3.6.1 request-level errors: an RFC 7807 problem details response. */
export type RequestErrorType = 'unknownCapability' | 'notJSON' | 'notRequest' | 'limit'

export const PROBLEM_TYPE_PREFIX = 'urn:ietf:params:jmap:error:'

export class RequestError extends Error {
  readonly type: RequestErrorType
  readonly status: number
  readonly extra: Readonly<Record<string, unknown>>

  constructor(type: RequestErrorType, detail: string, extra: Readonly<Record<string, unknown>> = {}) {
    super(detail)
    this.type = type
    this.status = 400
    this.extra = extra
  }

  toJSON(): Record<string, unknown> {
    return { type: `${PROBLEM_TYPE_PREFIX}${this.type}`, status: this.status, detail: this.message, ...this.extra }
  }
}
