import type { FetchLike } from './jmap/client.ts'

/** The roles the admin UI has sections for beyond the user's own account. */
const ADMIN_ROLES: ReadonlySet<string> = new Set(['operator', 'tenant-admin'])

export const isAdmin = (roles: readonly string[] | undefined): boolean =>
  roles?.some((r) => ADMIN_ROLES.has(r)) ?? false

export interface AdminLinks {
  /** The user's own account page (password, app passwords, two-step sign-in, passkeys, sessions). */
  readonly account: string
  /** `adminUrl`, for an operator or tenant admin; else null. */
  readonly admin: string | null
  /**
   * How many things wait in the admin area (`GET <apiUrl>/todo`), for an admin; null for anyone else, and when the
   * API cannot say (refused, unreachable).
   */
  readonly todo: (() => Promise<number | null>) | null
}

/**
 * The admin UI's links when it answers at `adminUrl`, else null. Its `config.json` names its API, whose `GET /me`
 * gives the roles for the session cookie both apps share.
 */
export async function adminLinks(
  adminUrl: string,
  fetchImpl: FetchLike = (u, i) => fetch(u, i),
): Promise<AdminLinks | null> {
  if (adminUrl === '') return null
  const get = async (url: string): Promise<unknown> => {
    const res = await fetchImpl(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
    return res.ok ? res.json() : null
  }
  const base = adminUrl.replace(/\/?$/, '/')
  try {
    const config = (await get(`${base}config.json`)) as { apiUrl?: unknown } | null
    if (typeof config?.apiUrl !== 'string') return null
    const api = config.apiUrl.endsWith('/') ? config.apiUrl : `${config.apiUrl}/`
    const me = (await get(`${api}me`)) as { roles?: string[] } | null
    const admin = isAdmin(me?.roles)
    const todo = async (): Promise<number | null> => {
      const counts = (await get(`${api}todo`).catch(() => null)) as { total?: unknown } | null
      return typeof counts?.total === 'number' ? counts.total : null
    }
    return { account: `${base}#/me`, admin: admin ? adminUrl : null, todo: admin ? todo : null }
  } catch {
    // an unreachable admin UI or API (another origin outside the CSP) only hides the links
    return null
  }
}
