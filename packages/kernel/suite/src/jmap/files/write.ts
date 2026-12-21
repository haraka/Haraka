import { createHash } from 'node:crypto'
import {
  FilesError,
  type FileNodeId,
  type Precondition,
  parseEtagList,
  quoteEtag,
  type VisibleNode,
  type FilesOrigin,
} from '#files'
import type { Cancellable } from 'haraka/core'
import type { FilesView } from '#store'
import { DEFAULT_MEDIA_TYPE } from './node.ts'
import { isMediaType } from './props.ts'

/** The node a direct write targets, found in whichever of the user's accounts holds it. */
export interface WriteTarget {
  readonly view: FilesView
  readonly node: VisibleNode
}

const problem = (status: number, detail: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ type: 'about:blank', status, detail }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...headers },
  })

const TOKEN = "[!#$%&'*+.^_`|~0-9A-Za-z-]+"
const PARAMETER = new RegExp(`\\s*;\\s*${TOKEN}=(?:${TOKEN}|"(?:[^"\\\\]|\\\\.)*")`, 'y')

/** RFC 9110 §8.3 `Content-Type`: the lower-cased `type/subtype`, parameters dropped; null when malformed. */
export function writeMediaType(header: string | null): string | null {
  if (header === null) return DEFAULT_MEDIA_TYPE
  const semicolon = header.indexOf(';')
  const essence = (semicolon < 0 ? header : header.slice(0, semicolon)).trim()
  if (!isMediaType(essence)) return null
  if (semicolon >= 0) {
    PARAMETER.lastIndex = semicolon
    let end = semicolon
    for (;;) {
      PARAMETER.lastIndex = end
      if (!PARAMETER.test(header)) break
      end = PARAMETER.lastIndex
    }
    if (header.slice(end).trim() !== '') return null
  }
  return essence.toLowerCase()
}

const ALGORITHMS = ['sha-256', 'sha'] as const
type Algorithm = (typeof ALGORITHMS)[number]

/** RFC 9530 dictionary members `name=:base64:` of the algorithms this server knows; the rest are ignored. */
function digestMembers(header: string): Map<Algorithm, string> | null {
  const found = new Map<Algorithm, string>()
  let members = 0
  for (const m of header.matchAll(/([a-z][a-z0-9-]*)=:([A-Za-z0-9+/]*={0,2}):/g)) {
    members++
    if ((ALGORITHMS as readonly string[]).includes(m[1] as string)) found.set(m[1] as Algorithm, m[2] as string)
  }
  return members === 0 ? null : found
}

/** RFC 9530 §4 `Want-Repr-Digest`: the supported algorithms with a preference above 0. */
const wantedDigests = (header: string | null): Algorithm[] =>
  header === null
    ? []
    : [...header.matchAll(/([a-z][a-z0-9-]*)=(\d+)/g)]
        .filter((m) => Number(m[2]) > 0 && (ALGORITHMS as readonly string[]).includes(m[1] as string))
        .map((m) => m[1] as Algorithm)

/** The body, checked against a SHA-1 announced for it before the store sees the end: the store then abandons the write. */
async function* checkedSha1(body: AsyncIterable<Uint8Array>, expected: string | null, seen: { sha1?: string }) {
  const hash = createHash('sha1')
  for await (const chunk of body) {
    hash.update(chunk)
    yield chunk
  }
  seen.sha1 = hash.digest('base64')
  if (expected !== null && seen.sha1 !== expected) throw new FilesError('FILES_DIGEST', 'the sha digest differs')
}

const STATUS: Readonly<Record<string, number>> = {
  FILES_NO_NODE: 404,
  FILES_NO_PERMISSION: 403,
  FILES_IS_DIRECTORY: 400,
  FILES_PRECONDITION: 412,
  FILES_OVER_QUOTA: 507,
  FILES_TOO_MANY: 507,
  FILES_TOO_BIG: 413,
  FILES_DIGEST: 400,
  FILES_LOCKED: 423,
  FILES_NO_LOCK: 423,
  FILES_BUSY: 503,
}

export interface WriteOptions {
  readonly now: () => number
  readonly origin: FilesOrigin
  readonly signal: Cancellable
}

/**
 * Direct HTTP Write (D22 §5): `PUT` replaces the content of a File. `If-Match` compares the blob id, which is the
 * ETag, inside the store's commit. Every refusal leaves the node unchanged.
 */
export async function writeContent(
  request: Request,
  target: WriteTarget | null,
  opts: WriteOptions,
): Promise<Response> {
  if (request.method === 'PATCH') return problem(415, 'no patch format is supported', { 'accept-patch': '' })
  if (request.method !== 'PUT') return problem(405, 'PUT only', { allow: 'PUT' })
  if (!target) return problem(404, 'not found')
  const { view, node } = target
  if (node.type !== 'file') return problem(400, 'only a File has content')
  if (!node.myRights.includes('w')) return problem(403, 'you may not change this file')
  const mediaType = writeMediaType(request.headers.get('content-type'))
  if (mediaType === null) return problem(400, 'malformed Content-Type')

  const announced = new Map<Algorithm, string>()
  for (const name of ['repr-digest', 'content-digest']) {
    const header = request.headers.get(name)
    if (header === null) continue
    const members = digestMembers(header)
    if (members === null || members.size === 0) return problem(400, `${name} names no supported algorithm`)
    for (const [algorithm, value] of members) {
      if (announced.get(algorithm) !== undefined && announced.get(algorithm) !== value)
        return problem(400, 'the digests disagree')
      announced.set(algorithm, value)
    }
  }
  const wanted = wantedDigests(request.headers.get('want-repr-digest'))

  let precondition: Precondition = { type: 'none' }
  const ifMatch = request.headers.get('if-match')
  if (ifMatch !== null) {
    const tags = parseEtagList(ifMatch)
    if (tags === null) return problem(400, 'malformed If-Match')
    if (tags === '*') precondition = { type: 'exists' }
    else {
      const hit = tags.find((t) => !t.weak && t.value === node.blob)
      if (!hit) return problem(412, 'the file changed')
      precondition = { type: 'etag', etag: hit.value }
    }
  }

  const length = request.headers.get('content-length')
  const size = length !== null && /^\d+$/.test(length) ? Number(length) : undefined
  const sha256 = announced.has('sha-256')
    ? Buffer.from(announced.get('sha-256') as string, 'base64').toString('hex')
    : undefined
  const seen: { sha1?: string } = {}
  const wantsSha1 = announced.has('sha') || wanted.includes('sha')
  const source = (request.body ?? []) as AsyncIterable<Uint8Array>
  const body = wantsSha1 ? checkedSha1(source, announced.get('sha') ?? null, seen) : source
  try {
    const put = await view.put({ id: node.id as FileNodeId }, body, {
      mediaType,
      ...(size !== undefined && { size }),
      if: precondition,
      origin: opts.origin,
      modified: opts.now(),
      ...(sha256 !== undefined && { sha256 }),
      signal: opts.signal,
    })
    const blobId = put.node.blob as string
    const digests: Record<string, string> = {}
    for (const algorithm of wanted)
      digests[`digest:${algorithm}`] =
        algorithm === 'sha-256' ? Buffer.from(blobId, 'hex').toString('base64') : (seen.sha1 as string)
    return new Response(
      JSON.stringify({ blobId, size: put.node.size, mediaType: put.node.mediaType ?? mediaType, ...digests }),
      { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', etag: quoteEtag(blobId) } },
    )
  } catch (err) {
    if (err instanceof FilesError && STATUS[err.code] !== undefined)
      return problem(STATUS[err.code] as number, err.message, err.code === 'FILES_BUSY' ? { 'retry-after': '1' } : {})
    throw err
  }
}
