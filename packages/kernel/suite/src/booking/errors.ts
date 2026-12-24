export type BookingErrorCode = 'not-found' | 'invalid' | 'taken' | 'rate-limited' | 'too-many' | 'failed'

/** Why an `invalid` answer is one; the visitor app writes its own sentence for each. */
export type InvalidReason = 'text' | 'required' | 'too-long' | 'control' | 'email' | 'start'

export type BookingParams = Readonly<Record<string, string | number>>

/**
 * `code`, `reason` and `params` are the wire contract: the visitor app writes its own sentence from them. `message` is
 * English for API clients and logs.
 */
export class BookingError extends Error {
  override readonly name = 'BookingError'
  readonly code: BookingErrorCode
  /** The input field at fault, for `invalid`. */
  readonly field: string | undefined
  readonly reason: InvalidReason | undefined
  readonly params: BookingParams

  constructor(
    code: BookingErrorCode,
    message: string,
    field?: string,
    detail: { readonly reason?: InvalidReason; readonly params?: BookingParams } = {},
  ) {
    super(message)
    this.code = code
    this.field = field
    this.reason = detail.reason
    this.params = detail.params ?? {}
  }
}

const invalid = (reason: InvalidReason, message: string, field: string, params?: BookingParams) =>
  new BookingError('invalid', message, field, { reason, ...(params && { params }) })

/** Every `BookingError` the engine and the meetings raise. */
export const problems = {
  noPage: () => new BookingError('not-found', 'no such page'),
  noBooking: () => new BookingError('not-found', 'no such booking'),
  noMeeting: () => new BookingError('not-found', 'no such meeting'),
  tooManyRequests: () => new BookingError('rate-limited', 'too many requests; try again later'),
  tooManyOpen: (max: number) =>
    new BookingError('too-many', `at most ${max} open ${max === 1 ? 'booking' : 'bookings'} per address`, undefined, {
      params: { max },
    }),
  slotTaken: () => new BookingError('taken', 'that time is no longer free'),
  slotNotFree: () => new BookingError('taken', 'that time is not free'),
  notSaved: () => new BookingError('failed', 'the booking could not be saved'),
  needsKv: () => new BookingError('failed', 'booking pages need the key-value service'),
  noProvider: () => new BookingError('failed', 'no video provider is registered'),
  providerFailed: (provider: string, why: string) =>
    new BookingError('failed', `the video provider ${provider} could not join: ${why}`),
  providerNoUrl: (provider: string) =>
    new BookingError('failed', `the video provider ${provider} returned no http URL to join`),
  notText: (field: string) => invalid('text', `${field} must be text`, field),
  required: (field: string) => invalid('required', `${field} is required`, field),
  tooLong: (field: string, max: number) => invalid('too-long', `${field} is longer than ${max}`, field, { max }),
  control: (field: string) => invalid('control', `${field} has control characters`, field),
  notEmail: () => invalid('email', 'email is not an email address', 'email'),
  badStart: () => invalid('start', 'start must be a UTC date-time', 'start'),
}
