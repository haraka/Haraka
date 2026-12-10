import { ApiError } from './api.ts'
import { OPERATOR_REQUIRED } from './server-api.ts'

const pad = (n: number) => String(n).padStart(2, '0')

/** `2026-11-29 14:05 UTC`: one zone for every operator looking at the same queue. */
export function formatTime(t: number | string | null | undefined): string {
  if (t === null || t === undefined || t === '') return '—'
  const d = new Date(t)
  if (Number.isNaN(d.getTime())) return String(t)
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

/** `in 4 min`, `3 h ago`, `just now`. */
export function relativeTime(t: number, now: number): string {
  const diff = t - now
  const abs = Math.abs(diff)
  if (abs < 45_000) return 'just now'
  const [n, unit] =
    abs < 3_600_000
      ? [Math.round(abs / 60_000), 'min']
      : abs < 86_400_000
        ? [Math.round(abs / 3_600_000), 'h']
        : [Math.round(abs / 86_400_000), 'd']
  return diff > 0 ? `in ${n} ${unit}` : `${n} ${unit} ago`
}

const MESSAGES: Readonly<Record<string, string>> = {
  unauthenticated: 'Your session has ended. Sign in again.',
  'invalid-credentials': 'Wrong username, password or code.',
  'too-many-attempts': 'Too many attempts. Wait a few minutes and try again.',
  'totp-required': 'Enter the six-digit code from your authenticator app.',
  csrf: 'The request was refused as a possible cross-site request. Reload the page and try again.',
  forbidden: 'You do not have permission to do that.',
  'not-found': 'Not found. It may have been deleted, or it belongs to another tenant.',
  conflict: 'That already exists.',
  'in-use': 'It is still in use. Remove what depends on it first.',
  'weak-password': 'The password is too short.',
  'read-only-directory': 'The directory is read-only (LDAP); change this in the directory itself.',
  'temporarily-unavailable': 'The service is temporarily unavailable. Try again shortly.',
  'totp-enrolled': 'Two-step sign-in is already on. Turn it off first.',
  'totp-not-pending': 'The enrolment expired. Start again.',
  'totp-not-enrolled': 'Two-step sign-in is not on.',
  'webauthn-unsupported': 'This directory cannot store passkeys.',
  'webauthn-invalid': 'The passkey could not be verified.',
  'webauthn-not-pending': 'The passkey request expired. Start again.',
  'acme-disabled': 'ACME is not enabled on this server: set [acme] enabled=true in onboard.ini.',
  'dkim-active': 'This is the active key. Activate another key first.',
  'key-active': 'This is the active key. Activate another key first.',
  'key-retiring': 'Mail signed with this retired key may still be verified. Keep the key and its DNS record a while.',
  'dkim-not-published': 'The DKIM record is not visible in DNS yet. Publish it, wait for the TTL, and try again.',
  [OPERATOR_REQUIRED]:
    'The server refused this operator route: the queue, explain and metrics routes need an operator sign-in, the http.ini admin token, or a loopback client when no token is set.',
}

/** A sentence for the user, with the server's detail when it adds something. */
export function describeError(err: unknown): string {
  if (!(err instanceof ApiError)) return err instanceof Error ? err.message : String(err)
  const base = MESSAGES[err.type]
  if (base === undefined) return err.detail ? `${err.detail} (${err.status})` : `The server answered ${err.status}.`
  return err.detail && err.type !== OPERATOR_REQUIRED && err.type !== 'csrf' ? `${base} (${err.detail})` : base
}
