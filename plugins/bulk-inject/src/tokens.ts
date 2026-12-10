import { createHash } from 'node:crypto'
import type { Cancellable, TenantId } from '@haraka/core'

/** An injection token from a `[token:<name>]` section of bulk-inject.ini. */
export interface InjectToken {
  readonly name: string
  /** The tenant it sends for; null: the install's own (domains without a tenant). */
  readonly tenant: TenantId | null
  /** Sender domains (and their subdomains) beyond the tenant's directory domains, lower-cased. */
  readonly domains: readonly string[]
  /** Egress pools a request may name. */
  readonly pools: readonly string[]
  /** Recipients per minute; null: `[main] rate`. */
  readonly rate: number | null
}

export class TokenConfigError extends Error {}

const list = (v: unknown): string[] =>
  v === undefined || v === null
    ? []
    : String(v)
        .split(/[\s,]+/)
        .filter(Boolean)

const SECTION = /^token:(.+)$/

/**
 * The tokens of bulk-inject.ini, by the SHA-256 (hex) of the secret. Only the hash is configured, so the file never
 * holds a usable credential; the secret is high-entropy, so an unsalted hash is enough.
 */
export function parseTokens(raw: Readonly<Record<string, unknown>>): Map<string, InjectToken> {
  const out = new Map<string, InjectToken>()
  for (const [section, value] of Object.entries(raw)) {
    const name = SECTION.exec(section)?.[1]
    if (name === undefined) continue
    const where = `bulk-inject.ini [${section}]`
    const v = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
    for (const k of Object.keys(v))
      if (!['secret_sha256', 'tenant', 'domains', 'pools', 'rate'].includes(k))
        throw new TokenConfigError(`${where}: unknown key ${k}`)
    const hash = String(v.secret_sha256 ?? '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new TokenConfigError(`${where}: secret_sha256 must be 64 hex digits`)
    if (out.has(hash)) throw new TokenConfigError(`${where}: the same secret as [token:${out.get(hash)?.name}]`)
    const rate = v.rate === undefined ? null : Number(v.rate)
    if (rate !== null && !(Number.isSafeInteger(rate) && rate > 0))
      throw new TokenConfigError(`${where}: rate must be a positive integer`)
    const tenant = v.tenant === undefined || v.tenant === '' ? null : (String(v.tenant) as TenantId)
    out.set(hash, {
      name,
      tenant,
      domains: list(v.domains).map((d) => d.toLowerCase()),
      pools: list(v.pools),
      rate,
    })
  }
  return out
}

/** The token a `Authorization: Bearer` header carries, or null. */
export function tokenOf(tokens: ReadonlyMap<string, InjectToken>, authorization: string | null): InjectToken | null {
  const m = /^Bearer[ ]+([\x21-\x7e]+)[ ]*$/i.exec(authorization ?? '')
  if (!m) return null
  return (
    tokens.get(
      createHash('sha256')
        .update(m[1] as string)
        .digest('hex'),
    ) ?? null
  )
}

/** Who owns a domain in the directory: its tenant, or null when the directory does not know it. */
export type DomainOwner = (domain: string, signal?: Cancellable) => Promise<{ readonly tenant: TenantId | null } | null>

/**
 * May the token send as `domain`? The nearest of the domain and its parents the directory knows decides: it must be
 * the token's tenant's. A domain the directory does not know must be listed in the token's `domains` (or be a
 * subdomain of one), so a token cannot claim another tenant's domain, nor a subdomain of it.
 */
export async function maySendAs(
  token: InjectToken,
  domain: string,
  owner: DomainOwner,
  signal?: Cancellable,
): Promise<boolean> {
  const d = domain.toLowerCase()
  const labels = d.split('.')
  for (let i = 0; i < labels.length - 1; i++) {
    const found = await owner(labels.slice(i).join('.'), signal)
    if (found !== null) return found.tenant === token.tenant
  }
  return token.domains.some((t) => d === t || d.endsWith(`.${t}`))
}
