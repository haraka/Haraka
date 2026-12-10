import type { HttpMount } from 'haraka'
import type { Http01Responder } from './client.ts'

export const CHALLENGE_PREFIX = '/.well-known/acme-challenge/'

/** RFC 8555 §8.3: a token is base64url. */
const TOKEN = /^[A-Za-z0-9_-]+$/

const notFound = () => new Response('not found\n', { status: 404, headers: { 'content-type': 'text/plain' } })

/** Serves published key authorizations as text/plain; `auth: 'none'` because the CA fetches them anonymously. */
export function createHttp01Responder(): HttpMount & Http01Responder & { readonly pending: number } {
  const tokens = new Map<string, string>()
  return {
    prefix: CHALLENGE_PREFIX,
    auth: 'none',
    plain: true,
    get pending() {
      return tokens.size
    },
    publish(token, keyAuthorization) {
      if (!TOKEN.test(token)) throw new RangeError('acme: invalid challenge token')
      tokens.set(token, keyAuthorization)
    },
    unpublish(token) {
      tokens.delete(token)
    },
    async handle(request) {
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return new Response(null, { status: 405, headers: { allow: 'GET, HEAD' } })
      const { pathname } = new URL(request.url)
      const token = pathname.startsWith(CHALLENGE_PREFIX) ? pathname.slice(CHALLENGE_PREFIX.length) : ''
      const value = TOKEN.test(token) ? tokens.get(token) : undefined
      if (value === undefined) return notFound()
      return new Response(request.method === 'HEAD' ? null : value, {
        headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
      })
    },
  }
}
