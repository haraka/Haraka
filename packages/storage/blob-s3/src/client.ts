import type { Cancellable } from '@haraka/core'
import { StoreError } from '@haraka/core/blob'
import { sha256Hex, signV4, uriEncode } from './sigv4.ts'

export interface S3ClientOptions {
  /** e.g. `https://s3.eu-west-1.amazonaws.com` or `http://127.0.0.1:9090` */
  readonly endpoint: string
  readonly bucket: string
  /** default `us-east-1` */
  readonly region?: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  /** `<endpoint>/<bucket>/<key>` instead of `<bucket>.<endpoint host>/<key>`; most non-AWS servers need it */
  readonly forcePathStyle?: boolean
}

export interface S3Object {
  readonly key: string
  readonly size: number
  readonly lastModified: number
}

export interface S3ListPage {
  readonly objects: readonly S3Object[]
  readonly next: string | null
}

export interface S3RequestOptions {
  readonly query?: Readonly<Record<string, string>>
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Uint8Array | Blob
  /** hex sha256 of `body`; computed when the body is bytes */
  readonly payloadHash?: string
  /** statuses returned instead of thrown */
  readonly accept?: readonly number[]
  readonly signal?: Cancellable
}

export interface S3Client {
  /** the request URL of `key` (null: the bucket) */
  url(key: string | null, query?: Readonly<Record<string, string>>): URL
  request(method: string, key: string | null, opts?: S3RequestOptions): Promise<Response>
  createBucket(signal?: Cancellable): Promise<void>
  listPage(prefix: string, continuation: string | null, maxKeys: number, signal?: Cancellable): Promise<S3ListPage>
}

const EMPTY_SHA256 = sha256Hex('')
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

export const xmlText = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? all
    const cp = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1))
    // XML 1.0 §2.2 rejects surrogates and values above U+10FFFF; keep malformed entities literal instead of throwing
    if (!(cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) return all
    return String.fromCodePoint(cp)
  })

const tag = (xml: string, name: string) => xmlText(xml.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1] ?? '')

export function parseListPage(xml: string): S3ListPage {
  const objects: S3Object[] = []
  for (const [, body = ''] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    objects.push({
      key: tag(body, 'Key'),
      size: Number(tag(body, 'Size')),
      lastModified: Date.parse(tag(body, 'LastModified')),
    })
  }
  const truncated = tag(xml, 'IsTruncated') === 'true'
  return { objects, next: truncated ? tag(xml, 'NextContinuationToken') : null }
}

/** A minimal S3 REST client over fetch: SigV4-signed requests, errors as StoreError `BLOB_IO`. */
export function createS3Client(opts: S3ClientOptions): S3Client {
  const endpoint = new URL(opts.endpoint)
  const cred = {
    accessKeyId: opts.accessKeyId,
    secretAccessKey: opts.secretAccessKey,
    sessionToken: opts.sessionToken,
    region: opts.region ?? 'us-east-1',
    service: 's3',
  }
  const base = opts.forcePathStyle
    ? `${endpoint.origin}${endpoint.pathname.replace(/\/$/, '')}/${uriEncode(opts.bucket)}`
    : `${endpoint.protocol}//${opts.bucket}.${endpoint.host}${endpoint.pathname.replace(/\/$/, '')}`

  const url = (key: string | null, query: Readonly<Record<string, string>> = {}) => {
    const url = new URL(key === null ? `${base}/` : `${base}/${key.split('/').map(uriEncode).join('/')}`)
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
    return url
  }

  async function request(method: string, key: string | null, o: S3RequestOptions = {}): Promise<Response> {
    const target = url(key, o.query)
    const payloadHash = o.payloadHash ?? (o.body instanceof Uint8Array ? sha256Hex(o.body) : EMPTY_SHA256)
    const { headers } = signV4(
      {
        method,
        url: target,
        headers: { ...o.headers, 'x-amz-content-sha256': payloadHash },
        payloadHash,
        date: new Date(),
      },
      cred,
    )
    delete headers.host
    let res: Response
    try {
      // with the DOM lib (the UI packages' typecheck) BodyInit excludes Uint8Array<ArrayBufferLike>
      res = await fetch(target, { method, headers, body: o.body as RequestInit['body'], signal: o.signal })
    } catch (err) {
      o.signal?.throwIfAborted()
      throw new StoreError('BLOB_IO', `s3 ${method} ${target.pathname}: ${(err as Error).message}`, {
        cause: err,
        temporary: true,
      })
    }
    if (res.ok || o.accept?.includes(res.status)) return res
    const text = await res.text()
    const code = tag(text, 'Code') || res.statusText
    throw new StoreError('BLOB_IO', `s3 ${method} ${target.pathname}: ${res.status} ${code}`, {
      temporary: res.status >= 500 || res.status === 429,
    })
  }

  return {
    url,
    request,
    async createBucket(signal) {
      const res = await request('PUT', null, { accept: [409], signal })
      await res.body?.cancel()
    },
    async listPage(prefix, continuation, maxKeys, signal) {
      const query: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': String(maxKeys) }
      if (continuation) query['continuation-token'] = continuation
      const res = await request('GET', null, { query, signal })
      return parseListPage(await res.text())
    },
  }
}
