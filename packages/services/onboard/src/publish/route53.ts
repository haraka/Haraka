import {
  ChangeResourceRecordSetsCommand,
  GetHostedZoneCommand,
  ListHostedZonesByNameCommand,
  ListResourceRecordSetsCommand,
  type ResourceRecordSet,
  Route53Client,
} from '@aws-sdk/client-route-53'
import type { Cancellable } from '@haraka/core'
import { zoneTxt } from '../records.ts'
import type { RecordSet } from './plan.ts'
import { type DnsProvider, PublishError, type Route53Credentials } from './provider.ts'

/** Records read from one zone; a larger zone is refused rather than read without end. */
export const MAX_ZONE_RECORDS = 10_000

const lower = (name: string) => name.toLowerCase().replace(/\.$/, '')
const absolute = (name: string) => (name.endsWith('.') ? name : `${name}.`)

/** Route 53 escapes some characters in names as `\ddd` octal (`*` is `\052`). */
const unescapeName = (name: string) =>
  lower(name.replace(/\\(\d{3})/g, (_m, oct: string) => String.fromCharCode(Number.parseInt(oct, 8))))

/**
 * `"part one" "part two"` → `part onepart two` (RFC 1035 §5.1 character-strings, with `\\X` and `\\DDD` escapes). A
 * value without quotes is returned as it is. One pass: the answer comes from outside.
 */
export function joinTxt(wire: string): string {
  if (!wire.includes('"')) return wire
  let out = ''
  let inside = false
  for (let i = 0; i < wire.length; i++) {
    const ch = wire[i] as string
    if (ch === '"') inside = !inside
    else if (!inside) continue
    else if (ch !== '\\' || i + 1 === wire.length) out += ch
    else if (/^\d{3}$/.test(wire.slice(i + 1, i + 4))) {
      out += String.fromCharCode(Number(wire.slice(i + 1, i + 4)))
      i += 3
    } else out += wire[++i]
  }
  return out
}

/** Types whose values end in a host name. */
const HOSTLIKE = new Set(['MX', 'SRV', 'CNAME', 'NS'])

const fromWire = (type: string, v: string) =>
  type === 'TXT' ? joinTxt(v) : HOSTLIKE.has(type) ? v.replace(/(?<=\S)\.$/, '') : v

const toWire = (type: string, v: string) => (type === 'TXT' ? zoneTxt(v) : HOSTLIKE.has(type) ? absolute(v) : v)

const AUTH_ERRORS = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'InvalidClientTokenId',
  'SignatureDoesNotMatch',
  'UnrecognizedClientException',
  'ExpiredToken',
  'CredentialsProviderError',
])

function asPublishError(err: unknown): Error {
  const e = err as Error
  if (e.name === 'AbortError') return e
  if (AUTH_ERRORS.has(e.name))
    return new PublishError('credentials-rejected', `Route 53 refused the credentials: ${e.message}`, { cause: err })
  if (e.name === 'NoSuchHostedZone')
    return new PublishError('zone-not-reachable', `Route 53 has no such hosted zone: ${e.message}`, { cause: err })
  return new PublishError('provider-error', `Route 53: ${e.message}`, { cause: err })
}

/** Amazon Route 53 through the AWS SDK. `endpoint` replaces the AWS endpoint (tests). */
export function route53Provider(c: Route53Credentials, endpoint?: string): DnsProvider {
  const client = new Route53Client({
    region: 'us-east-1',
    maxAttempts: 2,
    ...(endpoint ? { endpoint } : {}),
    ...(c.mode === 'keys' ? { credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey } } : {}),
  })
  const ids = new Map<string, string>()
  const send = async <T>(run: (abortSignal?: AbortSignal) => Promise<T>, signal?: Cancellable): Promise<T> => {
    try {
      return await run(signal as AbortSignal | undefined)
    } catch (err) {
      throw asPublishError(err)
    }
  }

  const zoneId = async (zone: string, signal?: Cancellable): Promise<string> => {
    const known = ids.get(zone)
    if (known) return known
    let id: string
    if (c.hostedZoneId) {
      const got = await send(
        (abortSignal) => client.send(new GetHostedZoneCommand({ Id: c.hostedZoneId }), { abortSignal }),
        signal,
      )
      const name = lower(got.HostedZone?.Name ?? '')
      if (name !== zone)
        throw new PublishError('zone-not-reachable', `Hosted zone ${c.hostedZoneId} is ${name}, not ${zone}`)
      id = c.hostedZoneId
    } else {
      const got = await send(
        (abortSignal) =>
          client.send(new ListHostedZonesByNameCommand({ DNSName: zone, MaxItems: 10 }), { abortSignal }),
        signal,
      )
      const hz = got.HostedZones?.find((z) => lower(z.Name ?? '') === zone && !z.Config?.PrivateZone)
      if (!hz?.Id)
        throw new PublishError('zone-not-reachable', `These credentials see no public Route 53 hosted zone ${zone}`)
      id = hz.Id.replace('/hostedzone/', '')
    }
    ids.set(zone, id)
    return id
  }

  const change = async (zone: string, action: 'UPSERT' | 'DELETE', set: ResourceRecordSet, signal?: Cancellable) => {
    const HostedZoneId = await zoneId(zone, signal)
    await send(
      (abortSignal) =>
        client.send(
          new ChangeResourceRecordSetsCommand({
            HostedZoneId,
            ChangeBatch: { Comment: 'Haraka onboard', Changes: [{ Action: action, ResourceRecordSet: set }] },
          }),
          { abortSignal },
        ),
      signal,
    )
  }

  const wireSet = (set: RecordSet): ResourceRecordSet => {
    if (set.values.some((v) => v.startsWith('ALIAS ')))
      throw new PublishError(
        'provider-error',
        `${set.name} is a Route 53 alias record: change it in the Route 53 console`,
      )
    return {
      Name: absolute(set.name),
      Type: set.type as ResourceRecordSet['Type'],
      TTL: set.ttl,
      ResourceRecords: set.values.map((v) => ({ Value: toWire(set.type, v) })),
    }
  }

  return {
    async verify(zone, signal) {
      const HostedZoneId = await zoneId(zone, signal)
      await send(
        (abortSignal) => client.send(new ListResourceRecordSetsCommand({ HostedZoneId, MaxItems: 1 }), { abortSignal }),
        signal,
      )
    },
    async list(zone, signal) {
      const HostedZoneId = await zoneId(zone, signal)
      const out: RecordSet[] = []
      let start: { StartRecordName?: string; StartRecordType?: ResourceRecordSet['Type'] } = {}
      for (;;) {
        const page = await send(
          (abortSignal) =>
            client.send(new ListResourceRecordSetsCommand({ HostedZoneId, MaxItems: 300, ...start }), { abortSignal }),
          signal,
        )
        for (const s of page.ResourceRecordSets ?? []) {
          const type = s.Type as string
          out.push({
            name: unescapeName(s.Name ?? ''),
            type,
            ttl: s.TTL ?? 0,
            values: s.AliasTarget
              ? [`ALIAS ${lower(s.AliasTarget.DNSName ?? '')}`]
              : (s.ResourceRecords ?? []).map((r) => fromWire(type, r.Value ?? '')),
          })
        }
        if (out.length > MAX_ZONE_RECORDS)
          throw new PublishError('provider-error', `${zone} has more than ${MAX_ZONE_RECORDS} records`)
        if (!page.IsTruncated) return out
        start = {
          ...(page.NextRecordName ? { StartRecordName: page.NextRecordName } : {}),
          ...(page.NextRecordType ? { StartRecordType: page.NextRecordType } : {}),
        }
      }
    },
    upsert: async (zone, set, signal) => change(zone, 'UPSERT', wireSet(set), signal),
    delete: async (zone, set, signal) => change(zone, 'DELETE', wireSet(set), signal),
    close: () => client.destroy(),
  }
}
