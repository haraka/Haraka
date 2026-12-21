import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type Grantee, hasAnyRight, KNOWN_RIGHTS, type Rights } from 'haraka/core'
import {
  expandMatrix,
  FILES_MATRIX,
  type MatrixCase,
  type MatrixRow,
} from '../../../../../../conformance/sharing/matrix.ts'
import type { FileNodeId } from '#files'
import { type FilesServer, filesServer, LOCK_BODY, XML, type Who } from './support.ts'

/**
 * The WebDAV rows of the files enforcement matrix (docs/reference/sharing.md §6, CORE.md Appendix A), end to end: a
 * real server, requests as the actor below `Shared with me/<folder> (<owner>)` of its own root, grants set through the
 * sharing service. Every case of `expandMatrix`.
 */

interface Env {
  readonly s: FilesServer
  readonly actor: Who
  readonly n: number
  /** The mount in the actor's own root, with a closing slash. */
  readonly mount: string
  readonly own: string
}

const xmlHead = (body: string) => ({ body, headers: XML })

/** A response as the matrix writes outcomes. */
async function outcome(res: { status: number; text: string }): Promise<string> {
  if (res.status < 300) return 'allowed'
  if (res.status === 404 || res.status === 409) return String(res.status)
  if (res.status === 403 && /need-privileges/.test(res.text)) return '403 need-privileges'
  return `${res.status} ${res.text}`
}

const PATCH =
  '<d:propertyupdate xmlns:d="DAV:" xmlns:w="urn:schemas-microsoft-com:"><d:set><d:prop><w:Win32LastModifiedTime>Mon, 12 Dec 2011 17:37:08 GMT</w:Win32LastModifiedTime></d:prop></d:set></d:propertyupdate>'
const PROPFIND = '<d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>'

const OPS: Readonly<Record<string, (e: Env) => Promise<string>>> = {
  'dav.files.list': async (e) =>
    outcome(await e.s.call(e.actor, 'PROPFIND', e.mount, { ...xmlHead(PROPFIND), headers: { ...XML, depth: '1' } })),
  'dav.files.get': async (e) => outcome(await e.s.call(e.actor, 'GET', `${e.mount}f.txt`)),
  'dav.files.put.new': async (e) => outcome(await e.s.call(e.actor, 'PUT', `${e.mount}new-${e.n}.txt`, { body: 'x' })),
  'dav.files.put.update': async (e) => outcome(await e.s.call(e.actor, 'PUT', `${e.mount}f.txt`, { body: 'changed' })),
  'dav.files.mkcol': async (e) => outcome(await e.s.call(e.actor, 'MKCOL', `${e.mount}sub-${e.n}`)),
  'dav.files.delete': async (e) => outcome(await e.s.call(e.actor, 'DELETE', `${e.mount}f.txt`)),
  'dav.files.move.out': async (e) =>
    outcome(
      await e.s.call(e.actor, 'MOVE', `${e.mount}f.txt`, { headers: { destination: `${e.own}moved-${e.n}.txt` } }),
    ),
  'dav.files.move.in': async (e) => {
    await e.s.call(e.actor, 'PUT', `${e.own}mine-${e.n}.txt`, { body: 'mine' })
    return outcome(
      await e.s.call(e.actor, 'MOVE', `${e.own}mine-${e.n}.txt`, {
        headers: { destination: `${e.mount}in-${e.n}.txt` },
      }),
    )
  },
  'dav.files.copy.from': async (e) =>
    outcome(
      await e.s.call(e.actor, 'COPY', `${e.mount}f.txt`, { headers: { destination: `${e.own}copied-${e.n}.txt` } }),
    ),
  'dav.files.copy.into': async (e) => {
    await e.s.call(e.actor, 'PUT', `${e.own}mine-${e.n}.txt`, { body: 'mine' })
    return outcome(
      await e.s.call(e.actor, 'COPY', `${e.own}mine-${e.n}.txt`, {
        headers: { destination: `${e.mount}in-${e.n}.txt` },
      }),
    )
  },
  // v1 keeps no dead properties, so the Windows timestamp stands for "a property of the file"
  'dav.files.proppatch': async (e) => {
    const res = await e.s.call(e.actor, 'PROPPATCH', `${e.mount}f.txt`, xmlHead(PATCH))
    if (res.status !== 207) return outcome(res)
    return /<d:status>HTTP\/1.1 200/.test(res.text) || res.text.includes('200 OK') ? 'allowed' : `207 ${res.text}`
  },
  'dav.files.lock': async (e) => outcome(await e.s.call(e.actor, 'LOCK', `${e.mount}f.txt`, xmlHead(LOCK_BODY()))),
}

let serial = 0

async function setup(s: FilesServer, actor: Who) {
  const n = ++serial
  const view = await s.view('alice')
  const root = await view.root()
  const dir = await view.mkdir(root.id, `case-${n}`, { onExists: 'fail', atomic: true, origin: ORIGIN })
  await view.put({ parent: dir.id, name: 'f.txt' }, new Blob(['data']).stream() as ReadableStream<Uint8Array>, {
    origin: ORIGIN,
  })
  const name = encodeURIComponent(`case-${n} (alice)`)
  return {
    n,
    dir: dir.id as FileNodeId,
    mount: `/dav/files/${actor}/Shared%20with%20me/${name}/`,
    own: `/dav/files/${actor}/`,
  }
}
const ORIGIN = { protocol: 'system', principal: null, session: null } as const

async function runCase(s: FilesServer, c: MatrixCase): Promise<string> {
  const actor: Who = c.actor === 'owner' ? 'alice' : c.actor === 'other-tenant' ? 'dave' : 'bob'
  const grantee: Grantee | null =
    c.actor === 'owner' || c.actor === 'none'
      ? null
      : c.actor === 'group'
        ? ('team' as Grantee)
        : c.actor === 'anyone' || c.actor === 'other-tenant'
          ? 'anyone'
          : ('bob' as Grantee)
  const f = await setup(s, c.actor === 'owner' ? 'alice' : actor)
  const grant = async (rights: Rights | null) => {
    if (grantee !== null) await s.grant('alice', f.dir, grantee, rights)
  }
  if (c.grant !== null) await grant(c.grant)
  // an individual grant subscribes by itself; a group's or `anyone`'s does not
  if (grantee !== null && c.grant !== null && actor !== 'dave') {
    const view = await s.view(actor, 'alice').catch(() => null)
    await view?.setSubscribed(f.dir, true).catch(() => null)
  }
  const env: Env = {
    s,
    actor,
    n: f.n,
    mount: c.actor === 'owner' ? `/dav/files/alice/case-${f.n}/` : f.mount,
    own: f.own,
  }
  const op = OPS[c.row.id] as (e: Env) => Promise<string>
  try {
    if (c.actor !== 'revoked') return await op(env)
    const first = await op(env)
    if (first !== 'allowed') return `before the revocation: ${first}`
    await grant(null)
    return await op(env)
  } finally {
    if (grantee !== null) await grant(null).catch(() => undefined)
  }
}

/**
 * An actor who knows nothing of the folder has no mount: a missing one answers 404, and a create below it 409 (RFC 4918
 * §9.7.1).
 */
function acceptable(c: MatrixCase): readonly string[] {
  const blind =
    c.actor === 'none' ||
    c.actor === 'other-tenant' ||
    c.actor === 'revoked' ||
    (c.grant !== null && !hasAnyRight(c.grant, KNOWN_RIGHTS))
  return blind && c.expect !== 'allowed' ? [c.expect, '404', '409'] : [c.expect]
}

describe('enforcement matrix, WebDAV rows of the files kind', () => {
  let s: FilesServer
  before(async () => {
    s = await filesServer()
  })
  after(() => s?.stop())
  const cases = expandMatrix(FILES_MATRIX).filter((c) => c.row.protocol === 'dav')
  for (const row of [...new Set(cases.map((c) => c.row))] as MatrixRow[])
    it(row.id, async () => {
      const wrong: string[] = []
      for (const c of cases.filter((k) => k.row === row)) {
        const got = await runCase(s, c)
        if (!acceptable(c).includes(got))
          wrong.push(`${c.actor} (${c.grant ?? '-'}): ${got}, expected ${acceptable(c).join(' / ')}`)
      }
      assert.deepEqual(wrong, [])
    })
  it('covers every DAV row of the files matrix', () => {
    const ids = new Set(cases.map((c) => c.row.id))
    assert.deepEqual(
      [...ids].filter((id) => !OPS[id]),
      [],
    )
  })
})
