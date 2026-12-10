import { type Cancellable, createServiceRef } from '@haraka/core'
import type { RecordSet } from './plan.ts'

/** Writes a zone at a DNS host's API. Names are absolute without the trailing dot; values in presentation form. */
export interface DnsProvider {
  /** Proves the credentials reach the zone (read access); throws `PublishError`. */
  verify(zone: string, signal?: Cancellable): Promise<void>
  list(zone: string, signal?: Cancellable): Promise<RecordSet[]>
  /** Makes the set at its name and type exactly `set.values` (DNS only, never proxied). */
  upsert(zone: string, set: RecordSet, signal?: Cancellable): Promise<void>
  /** Deletes the set as `list` returned it. */
  delete(zone: string, set: RecordSet, signal?: Cancellable): Promise<void>
  /** Releases the HTTP connections. */
  close(): void
}

export type ProviderId = 'route53' | 'cloudflare'

/** Route 53: an access key, or the role of the machine (instance profile, ECS task role, environment). */
export type Route53Credentials =
  | {
      readonly provider: 'route53'
      readonly mode: 'keys'
      readonly accessKeyId: string
      readonly secretAccessKey: string
      readonly hostedZoneId?: string
    }
  | { readonly provider: 'route53'; readonly mode: 'role'; readonly hostedZoneId?: string }

/** Cloudflare: an API token with Zone:DNS:Edit on the zone. */
export interface CloudflareCredentials {
  readonly provider: 'cloudflare'
  readonly token: string
}

export type ProviderCredentials = Route53Credentials | CloudflareCredentials

/** The code is the API's problem type (routes.ts maps it to a status). */
export type PublishErrorCode =
  | 'invalid-request'
  | 'credentials-rejected'
  | 'zone-not-reachable'
  | 'provider-error'
  | 'secret-key-required'
  | 'publish-unsupported'
  | 'credentials-required'

export class PublishError extends Error {
  readonly code: PublishErrorCode
  constructor(code: PublishError['code'], message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PublishError'
    this.code = code
  }
}

export type ProviderFactory = (credentials: ProviderCredentials) => DnsProvider

/** Builds the provider for a set of credentials; tests point it at local fakes. Default `providerFactory()`. */
export const dnsProvidersRef = createServiceRef<ProviderFactory>('onboard.dnsProviders')

const field = (body: Record<string, unknown>, name: string, pattern: RegExp, what: string): string => {
  const v = body[name]
  if (typeof v !== 'string' || !pattern.test(v.trim())) throw new PublishError('invalid-request', `${name}: ${what}`)
  return v.trim()
}

/** Validates the credentials an operator types in; the shapes bound every field before it reaches a host. */
export function parseCredentials(body: Record<string, unknown>): ProviderCredentials {
  if (body.provider === 'cloudflare')
    return { provider: 'cloudflare', token: field(body, 'token', /^[\w-]{20,200}$/, 'a Cloudflare API token') }
  if (body.provider !== 'route53') throw new PublishError('invalid-request', 'provider must be route53 or cloudflare')
  const zone =
    body.hostedZoneId === undefined || body.hostedZoneId === ''
      ? {}
      : {
          hostedZoneId: field(body, 'hostedZoneId', /^(?:\/hostedzone\/)?Z[A-Z0-9]{1,32}$/, 'a hosted zone id').replace(
            '/hostedzone/',
            '',
          ),
        }
  if (body.mode === 'role') return { provider: 'route53', mode: 'role', ...zone }
  if (body.mode !== 'keys') throw new PublishError('invalid-request', 'mode must be keys or role')
  return {
    provider: 'route53',
    mode: 'keys',
    accessKeyId: field(body, 'accessKeyId', /^[A-Z0-9]{16,128}$/, 'an AWS access key id'),
    secretAccessKey: field(body, 'secretAccessKey', /^[A-Za-z0-9/+=]{16,128}$/, 'an AWS secret access key'),
    ...zone,
  }
}

const tail = (s: string) => `…${s.slice(-4)}`

/** What the API shows of stored credentials: never a secret, only enough to recognise them. */
export function credentialSummary(c: ProviderCredentials): Readonly<Record<string, string>> {
  if (c.provider === 'cloudflare') return { provider: c.provider, token: tail(c.token) }
  const zone: Record<string, string> = c.hostedZoneId ? { hostedZoneId: c.hostedZoneId } : {}
  return c.mode === 'role'
    ? { provider: c.provider, mode: c.mode, ...zone }
    : { provider: c.provider, mode: c.mode, accessKeyId: `${c.accessKeyId.slice(0, 4)}${tail(c.accessKeyId)}`, ...zone }
}

/**
 * The least-privilege IAM policy for publishing: change and list the one hosted zone; finding the zone by name needs
 * `ListHostedZonesByName`, which IAM grants only on `*` (it lists zone names, no records).
 */
export function route53Policy(hostedZoneId: string | null): string {
  const statements: object[] = [
    {
      Effect: 'Allow',
      Action: ['route53:GetHostedZone', 'route53:ListResourceRecordSets', 'route53:ChangeResourceRecordSets'],
      Resource: `arn:aws:route53:::hostedzone/${hostedZoneId ?? 'YOUR_HOSTED_ZONE_ID'}`,
    },
  ]
  if (hostedZoneId === null)
    statements.push({ Effect: 'Allow', Action: ['route53:ListHostedZonesByName'], Resource: '*' })
  return JSON.stringify({ Version: '2012-10-17', Statement: statements }, null, 2)
}
