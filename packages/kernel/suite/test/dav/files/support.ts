import net from 'node:net'
import { directoryServiceRef } from '#auth'
import type { AccountId, PrincipalId } from 'haraka/core'
import type { Grantee, Rights } from 'haraka/core'
import { type FileNodeId, filesServiceRef } from '#files'
import { type FilesView, type SharingService, sharingServiceRef } from '#store'
import { parseXml, type XmlElement } from '#dav'
import { type Started, start } from '../../../../haraka/test/support.ts'
import { email, sharingDirectory, type Who } from '../sharing-server.ts'

export { email, type Who }

export interface FilesServerOptions {
  readonly dav?: Record<string, unknown>
  readonly files?: Record<string, unknown>
  readonly store?: Record<string, unknown>
  readonly http?: Record<string, unknown>
}

/** One answer, its body read once. */
export interface Answer {
  readonly status: number
  readonly headers: Headers
  readonly bytes: Buffer
  readonly text: string
  /** The parsed XML body. */
  xml(): XmlElement
}

export interface Call {
  readonly body?: string | Uint8Array | ReadableStream<Uint8Array>
  readonly headers?: Record<string, string>
}

export interface FilesServer {
  readonly s: Started
  readonly sharing: SharingService
  readonly port: number
  /** `/dav/files/<account of who>`. */
  root(who: Who): string
  /** One request as `who`; `null` sends no credentials. */
  call(who: Who | null, method: string, path: string, over?: Call): Promise<Answer>
  /** The files of `who`'s own account as `who` sees them, for setup and for what a test checks directly. */
  view(who: Who, account?: Who): Promise<FilesView>
  /** Sets (null: removes) an entry on a directory of the owner's account. */
  grant(owner: Who, dir: FileNodeId, grantee: Grantee, rights: Rights | null): Promise<void>
  stop(): Promise<void>
}

const basic = (who: Who, password = 'secret') => `Basic ${Buffer.from(`${email(who)}:${password}`).toString('base64')}`

async function answer(res: Response): Promise<Answer> {
  const bytes = Buffer.from(await res.arrayBuffer())
  return {
    status: res.status,
    headers: res.headers,
    bytes,
    text: bytes.toString('utf8'),
    xml: () => parseXml(bytes),
  }
}

/** A real server (createServer) with the store, files and DAV, and the sharing cast's directory. */
export async function filesServer(options: FilesServerOptions = {}): Promise<FilesServer> {
  const s = await start(
    {
      services: ['store', 'dav'],
      store: {
        main: { driver: 'memory', blob: 'memory', search: 'none' },
        sharing: { freebusy: 'none', users_may_share_with_anyone: true },
        ...options.store,
      },
      dav: { main: { allow_insecure: true }, ...options.dav },
      ...(options.files && { files: options.files }),
      http: { ...options.http, main: { port: 0, ...(options.http?.main as object | undefined) } },
    },
    {
      services: [{ ref: directoryServiceRef, impl: sharingDirectory() }],
    },
  )
  const sharing = s.server.services.get(sharingServiceRef)
  const actor = (who: Who) => sharing.actor(who as string as PrincipalId)
  const view: FilesServer['view'] = async (who, account = who) => {
    const files = s.server.services.find(filesServiceRef)
    if (!files) throw new Error('no files service')
    await files.open(account as string as AccountId)
    return (sharing as SharingService & { openFiles: (...a: unknown[]) => Promise<FilesView> }).openFiles(
      await actor(who),
      account as string as AccountId,
    )
  }
  return {
    s,
    sharing,
    view,
    port: s.http,
    root: (who) => `/dav/files/${who}`,
    async call(who, method, path, over = {}) {
      const headers: Record<string, string> = { ...(who !== null && { authorization: basic(who) }), ...over.headers }
      const res = await fetch(`http://127.0.0.1:${s.http}${path}`, {
        method,
        redirect: 'manual',
        headers,
        ...(over.body !== undefined && { body: over.body, duplex: 'half' }),
      } as RequestInit)
      return answer(res)
    },
    async grant(owner, dir, grantee, rights) {
      const files = await view(owner)
      await files.setAcl(dir, { identifier: grantee, rights } as never, {
        protocol: 'system',
        principal: null,
        session: null,
      })
    },
    stop: () => s.stop(),
  }
}

/** A request on a raw socket, for what `fetch` cannot say: chunked bodies, aborts, conflicting lengths, `Expect`. */
export async function rawExchange(
  port: number,
  parts: readonly string[] | readonly Buffer[],
  opts: { readonly close?: boolean; readonly settleMs?: number } = {},
): Promise<string> {
  const socket = net.connect(port, '127.0.0.1')
  await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject))
  let received = ''
  socket.setEncoding('latin1')
  socket.on('data', (d: string) => {
    received += d
  })
  socket.on('error', () => undefined)
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  for (const p of parts) {
    socket.write(p)
    await new Promise((r) => setTimeout(r, 20))
  }
  if (opts.close) socket.end()
  await Promise.race([closed, new Promise((r) => setTimeout(r, opts.settleMs ?? 400))])
  socket.destroy()
  return received
}

export const NS_D = '{DAV:}'

/** `{href → {property → status + element}}` of a multistatus. */
export function propsOf(ms: XmlElement): Map<string, Map<string, { status: number; el: XmlElement }>> {
  const out = new Map<string, Map<string, { status: number; el: XmlElement }>>()
  for (const r of ms.children) {
    if (typeof r === 'string' || r.name !== '{DAV:}response') continue
    const href = textOfFirst(r, '{DAV:}href')
    const m = out.get(href) ?? new Map()
    for (const ps of r.children) {
      if (typeof ps === 'string' || ps.name !== '{DAV:}propstat') continue
      const status = Number(textOfFirst(ps, '{DAV:}status').split(' ')[1])
      const prop = ps.children.find((c): c is XmlElement => typeof c !== 'string' && c.name === '{DAV:}prop')
      for (const p of prop?.children ?? []) if (typeof p !== 'string') m.set(p.name, { status, el: p })
    }
    out.set(href, m)
  }
  return out
}

/** The hrefs of a multistatus's responses, in order. */
export const hrefsOf = (ms: XmlElement): string[] =>
  ms.children.flatMap((r) =>
    typeof r === 'string' || r.name !== '{DAV:}response' ? [] : [textOfFirst(r, '{DAV:}href')],
  )

/** `{href → status}` of the responses that carry a status of their own. */
export function statusesOf(ms: XmlElement): Map<string, number> {
  const out = new Map<string, number>()
  for (const r of ms.children) {
    if (typeof r === 'string' || r.name !== '{DAV:}response') continue
    const st = r.children.find((c): c is XmlElement => typeof c !== 'string' && c.name === '{DAV:}status')
    if (st) out.set(textOfFirst(r, '{DAV:}href'), Number(textOfFirst(r, '{DAV:}status').split(' ')[1]))
  }
  return out
}

function find(el: XmlElement, name: string): XmlElement | undefined {
  for (const c of el.children) {
    if (typeof c === 'string') continue
    if (c.name === name) return c
    const f = find(c, name)
    if (f) return f
  }
  return undefined
}

export function textOfFirst(el: XmlElement, name: string): string {
  const found = find(el, name)
  return found ? found.children.filter((c): c is string => typeof c === 'string').join('') : ''
}

export const findElement = find

export const PROPFIND = (...props: string[]) =>
  `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:w="urn:schemas-microsoft-com:" xmlns:o="http://example.com/"><d:prop>${props.map((p) => `<${p}/>`).join('')}</d:prop></d:propfind>`

export const LOCK_BODY = (owner = '<d:href>mailto:a@x</d:href>') =>
  `<?xml version="1.0"?><d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype><d:owner>${owner}</d:owner></d:lockinfo>`

export const XML = { 'content-type': 'application/xml' }

let counter = 0
/** A name no other test of the file uses, so rows share one server without sharing state. */
export const uniq = (stem = 'n'): string => `${stem}${++counter}`
