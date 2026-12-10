import type { FetchLike } from './api.ts'

/** `webmailUrl` when the webmail answers there (its `config.json`), else null. */
export async function webmailLink(
  webmailUrl: string,
  fetchImpl: FetchLike = (u, i) => fetch(u, i),
): Promise<string | null> {
  if (webmailUrl === '') return null
  try {
    const res = await fetchImpl(`${webmailUrl.replace(/\/?$/, '/')}config.json`, { credentials: 'same-origin' })
    return res.ok ? webmailUrl : null
  } catch {
    return null
  }
}
