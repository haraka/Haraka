/** Internal to Haraka's own packages; may change in any release. Plugins import from 'haraka'. */
import type { Infer } from '@haraka/config/schema'
// the state module alone: the webmail bundle loads this file, and '#core' needs Node
import { defineNote } from '#core/state'
import { canonicalDomain } from '#idna'

/**
 * Who wrote an Authentication-Results field (RFC 8601). Free of the checks' dependencies, so the server core and the
 * webmail read it without loading mailauth.
 */

/**
 * v3 `spf.ini [skip]`: an authenticated submission (which relays) or a relay ACL sends outbound mail, and SPF, DKIM and
 * DMARC on it only report the user's home IP and their unsigned MUA.
 */
export const skipShape = {
  /** Skip the check when the session relays. */
  relaying: 'bool=true',
  /** Skip the check when the session authenticated (v3 `skip.auth`). */
  auth: 'bool=true',
} as const

export type SkipConfig = Infer<typeof skipShape>

export const authResultsConfigShape = {
  main: {
    /** RFC 8601 authserv-id; `config/me` when unset. */
    authserv_id: 'host?',
    /** Add a Received-SPF field (RFC 7208 §9.1) next to Authentication-Results. */
    received_spf: 'bool=true',
  },
  /** Nothing to report on outgoing mail: the checks are skipped there, so only the session's own field is added. */
  skip: skipShape,
} as const

export type AuthResultsConfig = Infer<typeof authResultsConfigShape>

/**
 * An authserv-id as compared and written: lower case, a domain as its A-label. RFC 8601 §5 compares the ids of an
 * internationalized message as U-labels; the A-label is the same name and needs no UTF-8 in the field.
 */
export const authservKey = (id: string): string => canonicalDomain(id) ?? id.toLowerCase()

/** This server's authserv-id: auth_results.ini `[main] authserv_id`, else `me`. */
export const ownAuthservId = (config: AuthResultsConfig, me: string): string =>
  authservKey(config.main.authserv_id ?? me)

/**
 * The authserv-id of an Authentication-Results value (RFC 8601 §2.2), as `authservKey`: comments, CFWS, a version and
 * quotes dropped.
 * One pass with a nesting depth: the value is sender-controlled, and stripping comments level by level is quadratic.
 */
export function authservId(value: string): string {
  let depth = 0
  let start = -1
  let end = value.length
  for (let i = 0; i < value.length; i++) {
    const c = value[i] as string
    if (depth > 0) {
      // RFC 5322 §3.2.2: a quoted-pair in a comment
      if (c === '\\') i++
      else if (c === '(') depth++
      else if (c === ')') depth--
      continue
    }
    const separator = c === '(' || c === ';' || /\s/.test(c)
    if (separator && start >= 0) {
      end = i
      break
    }
    if (c === '(') depth = 1
    else if (!separator && start < 0) start = i
  }
  const token = start < 0 ? '' : value.slice(start, end)
  const quoted = token.length > 1 && token.startsWith('"') && token.endsWith('"')
  return authservKey(quoted ? token.slice(1, -1) : token)
}

/** The name an Authentication-Results field takes once no reader may trust it (v3 `clean_auth_results`). */
export const ORIGINAL_AR = 'Original-Authentication-Results'

/**
 * How many Authentication-Results fields claiming this server's authserv-id arrived in the message: forged, as only
 * this server writes them. The session renames them to Original-Authentication-Results; a spam signal for plugins
 * (v3 `transaction.notes.forged_own_ar`).
 */
export const forgedOwnArNote = defineNote<number>('forged_own_ar', 'transaction')

/**
 * The `auth` result of a session that authenticated (RFC 8601 §2.7.4), without `smtp.auth`: the field travels with
 * outbound mail, and the login is nobody else's business.
 */
export const AUTH_PASS = 'auth=pass'

/**
 * The field this server adds to every message it accepts, before any check reports (RFC 8601 §5): readers trust the
 * topmost field only when it carries this server's authserv-id, so one is always there.
 */
export const sessionAuthResults = (id: string, authenticated: boolean): string =>
  `${id}; ${authenticated ? AUTH_PASS : 'none'}`
