import { currentLocale, formatDateWith, type PlaceholdersOf } from 'haraka/i18n'
import { ApiError, NETWORK_ERROR } from './api.ts'
import { adminErrors } from './errors.i18n.ts'
import { adminFormat } from './format.i18n.ts'
import { OPERATOR_REQUIRED } from './server-api.ts'

const pad = (n: number) => String(n).padStart(2, '0')

/** `2026-11-29 14:05 UTC`, in fr-CA `2026-11-29 14 h 05 UTC`: one zone for every operator looking at the same queue. */
export function formatTime(t: number | string | null | undefined): string {
  if (t === null || t === undefined || t === '') return '—'
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return String(t)
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
  const time = formatDateWith(currentLocale(), d, {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
  })
  return adminFormat.t('time.utc', { date, time })
}

/** `in 4 min`, `3 h ago`, `just now`. */
export function relativeTime(t: number, now: number): string {
  const diff = t - now
  const abs = Math.abs(diff)
  if (abs < 45_000) return adminFormat.t('time.now')
  if (abs < 3_600_000) {
    const count = Math.round(abs / 60_000)
    return diff > 0 ? adminFormat.t('time.in.minutes', { count }) : adminFormat.t('time.ago.minutes', { count })
  }
  if (abs < 86_400_000) {
    const count = Math.round(abs / 3_600_000)
    return diff > 0 ? adminFormat.t('time.in.hours', { count }) : adminFormat.t('time.ago.hours', { count })
  }
  const count = Math.round(abs / 86_400_000)
  return diff > 0 ? adminFormat.t('time.in.days', { count }) : adminFormat.t('time.ago.days', { count })
}

type Sentences = typeof adminErrors.en

/** The keys of the sentences that need no values. */
type ErrorKey = { [K in keyof Sentences]: [PlaceholdersOf<Sentences[K]>] extends [never] ? K : never }[keyof Sentences]

const MESSAGES: Readonly<Record<string, ErrorKey>> = {
  unauthenticated: 'error.unauthenticated',
  'invalid-credentials': 'error.invalid-credentials',
  'too-many-attempts': 'error.too-many-attempts',
  'totp-required': 'error.totp-required',
  csrf: 'error.csrf',
  forbidden: 'error.forbidden',
  'not-found': 'error.not-found',
  conflict: 'error.conflict',
  'in-use': 'error.in-use',
  'weak-password': 'error.weak-password',
  'read-only-directory': 'error.read-only-directory',
  'temporarily-unavailable': 'error.temporarily-unavailable',
  'totp-enrolled': 'error.totp-enrolled',
  'totp-not-pending': 'error.totp-not-pending',
  'totp-not-enrolled': 'error.totp-not-enrolled',
  'webauthn-unsupported': 'error.webauthn-unsupported',
  'webauthn-invalid': 'error.webauthn-invalid',
  'webauthn-not-pending': 'error.webauthn-not-pending',
  'acme-disabled': 'error.acme-disabled',
  'dkim-active': 'error.dkim-active',
  'key-active': 'error.key-active',
  'key-retiring': 'error.key-retiring',
  'dkim-not-published': 'error.dkim-not-published',
  'app-password-not-allowed': 'error.app-password-not-allowed',
  'body-too-large': 'error.body-too-large',
  'dns-lookup-failed': 'error.dns-lookup-failed',
  'dnsbl-disabled': 'error.dnsbl-disabled',
  'invalid-domain': 'error.invalid-domain',
  'invalid-json': 'error.invalid-json',
  'invalid-request': 'error.invalid-request',
  'method-not-allowed': 'error.method-not-allowed',
  'no-web-auth': 'error.no-web-auth',
  'rate-limited': 'error.rate-limited',
  'reauth-required': 'error.reauth-required',
  'totp-unsupported': 'error.totp-unsupported',
  'unsupported-media-type': 'error.unsupported-media-type',
  [OPERATOR_REQUIRED]: 'error.operator-required',
  [NETWORK_ERROR]: 'error.network',
}

/**
 * Problem types whose server detail names what the sentence leaves out (which name clashes, how long to wait, how many
 * characters): the English detail follows the sentence in parentheses. For any other mapped type the sentence says it all.
 */
const DETAIL_FOLLOWS: ReadonlySet<string> = new Set([
  'invalid-request',
  'conflict',
  'in-use',
  'forbidden',
  'not-found',
  'weak-password',
  'rate-limited',
  'key-retiring',
  'read-only-directory',
])

/**
 * A sentence for the user. The server's English detail follows in parentheses for a problem type without a sentence and
 * for the types in {@link DETAIL_FOLLOWS}.
 */
export function describeError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err)
  const key = MESSAGES[err.type]
  const status = String(err.status)
  if (key === undefined)
    return err.detail
      ? adminErrors.t('error.unmapped', { detail: err.detail, status })
      : adminErrors.t('error.status', { status })
  const message = adminErrors.t(key)
  return err.detail && DETAIL_FOLLOWS.has(err.type)
    ? adminErrors.t('error.withDetail', { message, detail: err.detail })
    : message
}
