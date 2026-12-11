import type { FetchLike } from '../../../src/admin-ui/api.ts'

/** `fetch` with a cookie jar, as a browser keeps the session cookie (node's fetch keeps none). */
export function cookieFetch(origin: string): FetchLike & { readonly jar: Map<string, string> } {
  const jar = new Map<string, string>()
  const f = async (input: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '))
    const res = await fetch(new URL(input, origin), { ...init, headers })
    for (const c of res.headers.getSetCookie()) {
      const [pair = ''] = c.split(';')
      const eq = pair.indexOf('=')
      const name = pair.slice(0, eq)
      const value = pair.slice(eq + 1)
      if (/max-age=0/i.test(c) || value === '') jar.delete(name)
      else jar.set(name, value)
    }
    return res
  }
  return Object.assign(f, { jar })
}
