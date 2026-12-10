import http from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * An in-process Route 53 (REST-XML API 2013-04-01) for the onboard client's tests: hosted zones by name and id, record
 * set listing with pagination, and atomic UPSERT/DELETE change batches with Route 53's exact-match rule for DELETE.
 * Requests must be SigV4-signed with `accessKeyId` (the signature itself is not checked); `deny` answers AccessDenied.
 */

export interface FakeSet {
  name: string
  type: string
  ttl: number
  /** Wire form: TXT quoted, host names absolute. */
  values: string[]
  /** An alias record's target instead of values. */
  alias?: string
}

export interface FakeZone {
  readonly id: string
  readonly name: string
  readonly private?: boolean
  sets: FakeSet[]
}

export interface FakeRoute53 {
  readonly url: string
  readonly zones: FakeZone[]
  /** `METHOD path` of each request. */
  readonly requests: string[]
  /** Actions answered AccessDenied: `ListHostedZonesByName`, `ChangeResourceRecordSets`, … */
  readonly deny: Set<string>
  close(): Promise<void>
}

export interface FakeRoute53Options {
  readonly accessKeyId: string
  readonly zones: FakeZone[]
  /** Record sets per list page (Route 53's MaxItems, capped here to exercise paging). */
  readonly pageSize?: number
  /** Called after each change batch is applied. */
  readonly onChange?: (zone: FakeZone) => void
}

const NS = 'https://route53.amazonaws.com/doc/2013-04-01/'
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const unesc = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
const tag = (xml: string, name: string) =>
  [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((m) => m[1] as string)

const zoneXml = (z: FakeZone) =>
  `<HostedZone><Id>/hostedzone/${z.id}</Id><Name>${z.name}.</Name><CallerReference>fake</CallerReference><Config><PrivateZone>${z.private === true}</PrivateZone></Config><ResourceRecordSetCount>${z.sets.length}</ResourceRecordSetCount></HostedZone>`

const setXml = (s: FakeSet) =>
  s.alias
    ? `<ResourceRecordSet><Name>${esc(s.name)}</Name><Type>${s.type}</Type><AliasTarget><HostedZoneId>Z2FDTNDATAQYW2</HostedZoneId><DNSName>${s.alias}</DNSName><EvaluateTargetHealth>false</EvaluateTargetHealth></AliasTarget></ResourceRecordSet>`
    : `<ResourceRecordSet><Name>${esc(s.name)}</Name><Type>${s.type}</Type><TTL>${s.ttl}</TTL><ResourceRecords>${s.values
        .map((v) => `<ResourceRecord><Value>${esc(v)}</Value></ResourceRecord>`)
        .join('')}</ResourceRecords></ResourceRecordSet>`

export async function startFakeRoute53(o: FakeRoute53Options): Promise<FakeRoute53> {
  const requests: string[] = []
  const deny = new Set<string>()
  const pageSize = o.pageSize ?? 100

  const reply = (res: http.ServerResponse, status: number, body: string) => {
    res.writeHead(status, { 'content-type': 'text/xml', 'x-amzn-requestid': 'fake' })
    res.end(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`)
  }
  const error = (res: http.ServerResponse, status: number, code: string, message: string) =>
    reply(
      res,
      status,
      `<ErrorResponse xmlns="${NS}"><Error><Type>Sender</Type><Code>${code}</Code><Message>${esc(message)}</Message></Error><RequestId>fake</RequestId></ErrorResponse>`,
    )

  const handle = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    requests.push(`${req.method} ${url.pathname}`)
    const key = /Credential=([^/]+)\//.exec(req.headers.authorization ?? '')?.[1]
    if (key !== o.accessKeyId)
      return error(res, 403, 'InvalidClientTokenId', 'The security token included in the request is invalid.')
    const action =
      url.pathname === '/2013-04-01/hostedzonesbyname'
        ? 'ListHostedZonesByName'
        : url.pathname.endsWith('/rrset') || url.pathname.endsWith('/rrset/')
          ? req.method === 'POST'
            ? 'ChangeResourceRecordSets'
            : 'ListResourceRecordSets'
          : 'GetHostedZone'
    if (deny.has(action)) return error(res, 403, 'AccessDenied', `User is not authorized to perform: route53:${action}`)
    if (action === 'ListHostedZonesByName') {
      const name = (url.searchParams.get('dnsname') ?? '').replace(/\.$/, '')
      const zones = o.zones.filter((z) => z.name >= name)
      return reply(
        res,
        200,
        `<ListHostedZonesByNameResponse xmlns="${NS}"><HostedZones>${zones.map(zoneXml).join('')}</HostedZones><IsTruncated>false</IsTruncated><MaxItems>10</MaxItems></ListHostedZonesByNameResponse>`,
      )
    }
    const id = /\/hostedzone\/([^/]+)/.exec(url.pathname)?.[1]
    const zone = o.zones.find((z) => z.id === id)
    if (!zone) return error(res, 404, 'NoSuchHostedZone', `No hosted zone found with ID: ${id}`)
    if (action === 'GetHostedZone')
      return reply(res, 200, `<GetHostedZoneResponse xmlns="${NS}">${zoneXml(zone)}</GetHostedZoneResponse>`)
    if (action === 'ListResourceRecordSets') {
      const startName = url.searchParams.get('name')
      const startType = url.searchParams.get('type')
      const max = Math.min(Number(url.searchParams.get('maxitems') ?? pageSize), pageSize)
      const from = startName ? zone.sets.findIndex((s) => s.name === startName && s.type === startType) : 0
      const page = zone.sets.slice(from, from + max)
      const next = zone.sets[from + max]
      return reply(
        res,
        200,
        `<ListResourceRecordSetsResponse xmlns="${NS}"><ResourceRecordSets>${page.map(setXml).join('')}</ResourceRecordSets><IsTruncated>${next !== undefined}</IsTruncated>${next ? `<NextRecordName>${esc(next.name)}</NextRecordName><NextRecordType>${next.type}</NextRecordType>` : ''}<MaxItems>${max}</MaxItems></ListResourceRecordSetsResponse>`,
      )
    }
    const sets = zone.sets.map((s) => ({ ...s, values: [...s.values] }))
    for (const change of tag(body, 'Change')) {
      const set: FakeSet = {
        name: unesc(tag(change, 'Name')[0] ?? ''),
        type: tag(change, 'Type')[0] ?? '',
        ttl: Number(tag(change, 'TTL')[0]),
        values: tag(change, 'Value').map(unesc),
      }
      const at = sets.findIndex((s) => s.name === set.name && s.type === set.type)
      if (tag(change, 'Action')[0] === 'DELETE') {
        const cur = sets[at]
        if (!cur || cur.ttl !== set.ttl || cur.values.join('\n') !== set.values.join('\n'))
          return error(
            res,
            400,
            'InvalidChangeBatch',
            `Tried to delete resource record set [name='${set.name}', type='${set.type}'] but the values provided do not match the current values`,
          )
        sets.splice(at, 1)
      } else if (at === -1) sets.push(set)
      else sets[at] = set
    }
    zone.sets = sets
    o.onChange?.(zone)
    return reply(
      res,
      200,
      `<ChangeResourceRecordSetsResponse xmlns="${NS}"><ChangeInfo><Id>/change/C1</Id><Status>PENDING</Status><SubmittedAt>2026-12-07T00:00:00.000Z</SubmittedAt></ChangeInfo></ChangeResourceRecordSetsResponse>`,
    )
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    zones: o.zones,
    requests,
    deny,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
