import { createHmac, timingSafeEqual } from 'node:crypto'
import type { TenantId } from '@haraka/core'
import { parseTarget } from './store.ts'

/** Longer tokens are refused before any work: the URL path is the client's. */
const MAX_TOKEN = 2048

const mac = (secret: string, payload: string) =>
  createHmac('sha256', secret).update(`unsubscribe\n${payload}`).digest().subarray(0, 16)

/**
 * The token of an RFC 8058 one-click unsubscribe URL: the tenant and address in the clear, and a 128-bit HMAC so only
 * this server mints them. It never expires: RFC 8058 §3.2 wants the URL to keep working for as long as the message
 * may be read.
 */
export function unsubscribeToken(secret: string, tenant: TenantId | null, address: string): string {
  const payload = Buffer.from(JSON.stringify([tenant ?? '', address.toLowerCase()])).toString('base64url')
  return `${payload}.${mac(secret, payload).toString('base64url')}`
}

/** The tenant and address of a token this server minted; null for any other string. */
export function readUnsubscribeToken(
  secret: string,
  token: string,
): { readonly tenant: TenantId | null; readonly address: string } | null {
  if (token.length > MAX_TOKEN) return null
  const [payload, sig, extra] = token.split('.')
  if (payload === undefined || sig === undefined || extra !== undefined) return null
  const given = Buffer.from(sig, 'base64url')
  const want = mac(secret, payload)
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null
  const [tenant, address] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as [string, string]
  const target = parseTarget(address)
  if (target === null || !target.includes('@')) return null
  return { tenant: tenant === '' ? null : (tenant as TenantId), address: target }
}
