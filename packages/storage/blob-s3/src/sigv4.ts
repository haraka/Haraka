import { createHash, createHmac } from 'node:crypto'

/** AWS Signature Version 4, header form (AWS General Reference, "Signature Version 4 signing process"). */
export interface SigV4Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly sessionToken?: string
  readonly region: string
  readonly service: string
}

export interface SigV4Request {
  readonly method: string
  readonly url: URL
  /** Headers to sign besides `host` and `x-amz-date`, which are added. S3 needs `x-amz-content-sha256`. */
  readonly headers?: Readonly<Record<string, string>>
  /** Hex sha256 of the body. */
  readonly payloadHash: string
  readonly date: Date
}

export interface SigV4Result {
  /** every signed header plus `authorization`, names in lower case */
  readonly headers: Record<string, string>
  readonly canonicalRequest: string
  readonly stringToSign: string
  readonly signature: string
}

export const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')
const hmac = (key: string | Buffer, data: string) => createHmac('sha256', key).update(data).digest()

/** RFC 3986 unreserved characters stay, every other UTF-8 byte becomes %XX (upper case), as SigV4 requires. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** S3 rule: each path segment is encoded once, from its decoded form; there is no path normalisation. */
const canonicalPath = (url: URL) =>
  url.pathname
    .split('/')
    .map((s) => uriEncode(decodeURIComponent(s)))
    .join('/')

function canonicalQuery(url: URL): string {
  return [...url.searchParams]
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort(([ka, va], [kb, vb]) => (ka === kb ? (va < vb ? -1 : 1) : ka < kb ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

export const amzDate = (date: Date): string => date.toISOString().replace(/[-:]|\.\d{3}/g, '')

export function signV4(req: SigV4Request, cred: SigV4Credentials): SigV4Result {
  const stamp = amzDate(req.date)
  const day = stamp.slice(0, 8)
  const headers: Record<string, string> = { host: req.url.host, 'x-amz-date': stamp }
  if (cred.sessionToken) headers['x-amz-security-token'] = cred.sessionToken
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    headers[name.toLowerCase()] = value.trim().replace(/\s+/g, ' ')
  }
  const names = Object.keys(headers).sort()
  const signedHeaders = names.join(';')
  const canonicalRequest = [
    req.method,
    canonicalPath(req.url),
    canonicalQuery(req.url),
    ...names.map((n) => `${n}:${headers[n]}`),
    '',
    signedHeaders,
    req.payloadHash,
  ].join('\n')
  const scope = `${day}/${cred.region}/${cred.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(canonicalRequest)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${cred.secretAccessKey}`, day), cred.region), cred.service), 'aws4_request')
  const signature = createHmac('sha256', key).update(stringToSign).digest('hex')
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return { headers, canonicalRequest, stringToSign, signature }
}
