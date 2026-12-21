import type { FetchLike } from './jmap/client.ts'

/** `haraka-suite/auth`'s grants API for the signed-in user (OAuth clients such as MCP apps). Same origin as the webmail. */
export const GRANTS_URL = '/api/v1/me/oauth/grants'

export interface Grant {
  readonly id: string
  readonly client: string
  readonly scopes: readonly string[]
  /** The app sees only this many days of mail; absent: all of it. */
  readonly historyDays?: number
  readonly createdAt: string
  readonly lastUsedAt: string
}

/** Scopes in plain words (the `haraka-suite/mcp` scope list); an unknown scope shows as itself. */
const SCOPE_WORDS: Readonly<Record<string, string>> = {
  'mail:read': 'Read mail',
  'mail:write': 'Organise mail (move, flag, delete)',
  'mail:send': 'Send mail',
  'calendar:read': 'Read calendars',
  'calendar:write': 'Change calendars',
  'contacts:read': 'Read contacts',
  'contacts:write': 'Change contacts',
  'filters:write': 'Change filters',
  'files:read': 'Read files',
  'files:write': 'Change files',
  admin: 'Administer the server',
}

export const scopeWords = (scopes: readonly string[]): string[] => [...new Set(scopes.map((s) => SCOPE_WORDS[s] ?? s))]

/** "today", "yesterday", "3 days ago", "2 months ago". */
export function lastUsed(iso: string, now: number, locale?: string): string {
  const days = Math.floor((now - Date.parse(iso)) / 86_400_000)
  if (Number.isNaN(days)) return 'unknown'
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  if (days < 1) return rtf.format(0, 'day')
  if (days < 30) return rtf.format(-days, 'day')
  if (days < 365) return rtf.format(-Math.floor(days / 30), 'month')
  return rtf.format(-Math.floor(days / 365), 'year')
}

export class GrantsError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'GrantsError'
    this.status = status
  }
}

/**
 * Lists and disconnects the user's connected apps. Credentials are the webmail's own: the session cookie with the
 * CSRF token, or HTTP Basic (`headers`).
 */
export class GrantsClient {
  readonly #url: string
  readonly #fetch: FetchLike
  readonly #headers: () => Readonly<Record<string, string>>

  constructor(opts: { url?: string; fetch?: FetchLike; headers: () => Readonly<Record<string, string>> }) {
    this.#url = (opts.url ?? GRANTS_URL).replace(/\/+$/, '')
    this.#fetch = opts.fetch ?? ((input, init) => fetch(input, init))
    this.#headers = opts.headers
  }

  /** The grants, newest first; null when the server has no grants API. */
  async list(): Promise<Grant[] | null> {
    const res = await this.#fetch(this.#url, {
      credentials: 'same-origin',
      headers: { accept: 'application/json', ...this.#headers() },
    })
    if (res.status === 404) return null
    if (!res.ok) throw new GrantsError(`The server answered ${res.status}`, res.status)
    return ((await res.json()) as { grants: Grant[] }).grants
  }

  /** Disconnects an app: its tokens stop working at once. A grant already gone counts as done. */
  async revoke(id: string): Promise<void> {
    const res = await this.#fetch(`${this.#url}/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: this.#headers(),
    })
    if (!res.ok && res.status !== 404) throw new GrantsError(`The server answered ${res.status}`, res.status)
  }
}
