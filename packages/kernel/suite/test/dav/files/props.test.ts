import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BlobId } from 'haraka/core'
import type { FileNode, FileNodeId, FilesQuota } from '#files'
import { filePrivileges, type PropSubject, planPropPatch, propstatsOf, onlyWin32, x, type XmlElement } from '#dav'

const node = (over: Partial<FileNode> = {}): FileNode => ({
  id: 'n1' as FileNodeId,
  parent: 'root' as FileNodeId,
  name: 'f.txt',
  type: 'file',
  role: null,
  blob: 'b1' as BlobId,
  size: 5,
  mediaType: 'text/plain',
  executable: false,
  created: Date.UTC(2026, 11, 21, 19, 23, 1),
  modified: Date.UTC(2026, 11, 21, 19, 23, 1),
  accessed: 0,
  changed: 0,
  modseq: 3n,
  createdToken: 1n,
  syncToken: 0n,
  trashed: null,
  ...over,
})

const subject = (n: FileNode, over: Partial<PropSubject> = {}): PropSubject => ({
  href: '/dav/files/a/f.txt',
  kind: n.type === 'file' ? 'file' : 'collection',
  displayName: n.name,
  node: n,
  rights: 'lrwixa',
  readable: true,
  privileges: filePrivileges('lrwixa'),
  locks: [],
  ...over,
})

const quota: FilesQuota = {
  used: 10,
  limit: 100,
  available: 90,
  files: { bytes: 5, nodes: 2 },
  maxNodes: null,
}
const ctx = { quota: async () => quota }
const D = (n: string) => `{DAV:}${n}`
const names = (els: readonly XmlElement[]) => els.map((e) => e.name)
const prop = (...n: string[]) => ({ type: 'prop' as const, props: n.map((name) => x(name)) })

describe('propstatsOf', () => {
  it('answers allprop with the stored values of a file', async () => {
    const [found, missing] = await propstatsOf(subject(node()), ctx, { type: 'allprop', include: [] })
    assert.deepEqual(names(found?.props ?? []), [
      D('resourcetype'),
      D('displayname'),
      D('getcontentlength'),
      D('getcontenttype'),
      D('getetag'),
      D('getlastmodified'),
      D('creationdate'),
      D('supportedlock'),
      D('lockdiscovery'),
    ])
    assert.deepEqual(missing?.props, [])
    const byName = new Map((found?.props ?? []).map((p) => [p.name, p]))
    assert.equal(byName.get(D('getetag'))?.children[0], '"b1"')
    assert.equal(byName.get(D('getlastmodified'))?.children[0], 'Mon, 21 Dec 2026 19:23:01 GMT')
    assert.equal(byName.get(D('creationdate'))?.children[0], '2026-12-21T19:23:01Z')
  })

  it('reports a directory without file properties in a 404 propstat', async () => {
    const dir = subject(node({ type: 'directory', blob: null, name: 'd' }))
    const [found, missing] = await propstatsOf(dir, ctx, prop(D('resourcetype'), D('getcontentlength'), D('getetag')))
    assert.deepEqual(names(found?.props ?? []), [D('resourcetype')])
    assert.deepEqual(names(missing?.props ?? []), [D('getcontentlength'), D('getetag')])
    assert.equal((found?.props[0] as XmlElement | undefined)?.children.length, 1)
  })

  it('leaves quota out of allprop and answers it when named or included', async () => {
    const all = await propstatsOf(subject(node()), ctx, { type: 'allprop', include: [] })
    assert.ok(!names(all[0]?.props ?? []).includes(D('quota-used-bytes')))
    const included = await propstatsOf(subject(node()), ctx, { type: 'allprop', include: [x(D('quota-used-bytes'))] })
    assert.ok(names(included[0]?.props ?? []).includes(D('quota-used-bytes')))
    const named = await propstatsOf(subject(node()), ctx, prop(D('quota-used-bytes'), D('quota-available-bytes')))
    assert.deepEqual(
      (named[0]?.props ?? []).map((p) => p.children[0]),
      ['10', '90'],
    )
  })

  it('has no quota-available-bytes without a limit', async () => {
    const unlimited = { quota: async () => ({ ...quota, limit: null, available: null }) }
    const [found, missing] = await propstatsOf(
      subject(node()),
      unlimited,
      prop(D('quota-used-bytes'), D('quota-available-bytes')),
    )
    assert.deepEqual(names(found?.props ?? []), [D('quota-used-bytes')])
    assert.deepEqual(names(missing?.props ?? []), [D('quota-available-bytes')])
  })

  it('answers 404 for names a client probes and the store does not keep', async () => {
    const probes = [
      '{http://apple.com/ns/ical/}x',
      '{urn:schemas-microsoft-com:}Win32LastAccessTime',
      '{urn:schemas-microsoft-com:}Win32FileAttributes',
      D('quota'),
      D('getmodifiedby'),
      D('supported-report-set'),
    ]
    const [found, missing] = await propstatsOf(subject(node()), ctx, prop(...probes))
    assert.deepEqual(found?.props, [])
    assert.deepEqual(names(missing?.props ?? []), probes)
  })

  it('shows Win32 times as RFC 1123 dates', async () => {
    const [found] = await propstatsOf(
      subject(node()),
      ctx,
      prop('{urn:schemas-microsoft-com:}Win32CreationTime', '{urn:schemas-microsoft-com:}Win32LastModifiedTime'),
    )
    assert.deepEqual(
      (found?.props ?? []).map((p) => p.children[0]),
      ['Mon, 21 Dec 2026 19:23:01 GMT', 'Mon, 21 Dec 2026 19:23:01 GMT'],
    )
  })

  it('shows three properties of a node the user may only list, and 403 for the rest', async () => {
    const listed = subject(node({ type: 'directory', blob: null }), { readable: false, rights: 'l' })
    const [found, missing, forbidden] = await propstatsOf(listed, ctx, {
      type: 'prop',
      props: [x(D('resourcetype')), x(D('displayname')), x(D('getlastmodified')), x(D('getetag'))],
    })
    assert.deepEqual(names(found?.props ?? []), [D('resourcetype'), D('displayname')])
    assert.deepEqual(missing?.props, [])
    assert.deepEqual(names(forbidden?.props ?? []), [D('getlastmodified'), D('getetag')])
    const all = await propstatsOf(listed, ctx, { type: 'allprop', include: [] })
    assert.deepEqual(names(all[0]?.props ?? []), [D('resourcetype'), D('displayname')])
    assert.deepEqual(all[2]?.props, [])
  })

  it('lists the names of propname', async () => {
    const [found] = await propstatsOf(subject(node()), ctx, { type: 'propname' })
    assert.ok(names(found?.props ?? []).includes(D('lockdiscovery')))
    assert.ok((found?.props ?? []).every((p) => p.children.length === 0))
  })

  it('gives a virtual folder no times, no etag and a read-only privilege set', async () => {
    const virtual: PropSubject = {
      href: '/dav/files/',
      kind: 'collection',
      displayName: 'Files',
      node: null,
      rights: '',
      readable: true,
      privileges: filePrivileges(''),
      locks: [],
    }
    const [found, missing] = await propstatsOf(
      virtual,
      ctx,
      prop(D('resourcetype'), D('getlastmodified'), D('supportedlock')),
    )
    assert.deepEqual(names(found?.props ?? []), [D('resourcetype')])
    assert.deepEqual(names(missing?.props ?? []), [D('getlastmodified'), D('supportedlock')])
  })

  it('shows the privileges of the rights', async () => {
    const readOnly = subject(node(), { rights: 'lr', privileges: filePrivileges('lr') })
    const [found] = await propstatsOf(readOnly, ctx, prop(D('current-user-privilege-set')))
    const privileges = ((found?.props[0]?.children ?? []) as XmlElement[]).map(
      (p) => (p.children[0] as XmlElement).name,
    )
    assert.deepEqual(privileges, [D('read-current-user-privilege-set'), D('read')])
  })
})

describe('filePrivileges', () => {
  it('maps the rights letters', () => {
    assert.deepEqual(
      [...filePrivileges('lrwixa')].sort(),
      [
        D('read'),
        D('read-acl'),
        D('read-current-user-privilege-set'),
        D('write'),
        D('write-acl'),
        D('write-content'),
        D('write-properties'),
        D('bind'),
        D('unbind'),
      ].sort(),
    )
    assert.deepEqual([...filePrivileges('i')].sort(), [D('bind'), D('read-current-user-privilege-set')].sort())
    assert.equal(filePrivileges('').size, 0)
  })
})

describe('planPropPatch', () => {
  const NOW = Date.UTC(2026, 11, 21)
  const MS = (n: string) => `{urn:schemas-microsoft-com:}${n}`
  const set = (name: string, text = ''): [XmlElement, XmlElement] => {
    const el = x(name, {}, text)
    return [el, el]
  }
  const remove = (name: string): [XmlElement, null] => [x(name), null]
  const statusOf = (r: ReturnType<typeof planPropPatch>) => r.results.map(([, s]) => s)

  it('stores the Win32 times', () => {
    const plan = planPropPatch(
      [
        set(MS('Win32LastModifiedTime'), 'Mon, 12 Dec 2011 17:37:08 GMT'),
        set(MS('Win32CreationTime'), 'Tue, 13 Dec 2011 17:37:08 GMT'),
      ],
      NOW,
    )
    assert.equal(plan.ok, true)
    assert.deepEqual(plan.times, {
      modified: Date.UTC(2011, 11, 12, 17, 37, 8),
      created: Date.UTC(2011, 11, 13, 17, 37, 8),
    })
  })
  it('accepts the access time and attributes without storing them', () => {
    const plan = planPropPatch([set(MS('Win32LastAccessTime'), 'x'), set(MS('Win32FileAttributes'), '00002002')], NOW)
    assert.deepEqual([plan.ok, plan.times, statusOf(plan)], [true, {}, [200, 200]])
  })
  it('refuses a live property with cannot-modify-protected-property', () => {
    const plan = planPropPatch([set(D('displayname'), 'x'), set(D('getetag'), 'x')], NOW)
    assert.deepEqual(statusOf(plan), [403, 403])
    assert.equal(plan.results[0]?.[2]?.name, D('cannot-modify-protected-property'))
  })
  it('refuses to set a dead property and lets a remove pass', () => {
    assert.deepEqual(statusOf(planPropPatch([set('{http://example.com/}x', 'v')], NOW)), [403])
    assert.deepEqual(statusOf(planPropPatch([remove('{http://example.com/}x')], NOW)), [200])
  })
  it('turns every success into 424 when one instruction fails', () => {
    const plan = planPropPatch(
      [set('{http://example.com/}x', 'v'), set(MS('Win32CreationTime'), 'Tue, 13 Dec 2011 17:37:08 GMT')],
      NOW,
    )
    assert.deepEqual([plan.ok, statusOf(plan)], [false, [403, 424]])
  })
  it('refuses a date in the future or one that does not parse', () => {
    assert.deepEqual(
      statusOf(planPropPatch([set(MS('Win32LastModifiedTime'), 'Fri, 01 Jan 2100 00:00:00 GMT')], NOW)),
      [403],
    )
    assert.deepEqual(statusOf(planPropPatch([set(MS('Win32LastModifiedTime'), 'yesterday')], NOW)), [403])
  })
  it('refuses to remove a Windows time', () => {
    assert.deepEqual(statusOf(planPropPatch([remove(MS('Win32CreationTime'))], NOW)), [403])
  })
  it('recognises a request that only sets Windows properties', () => {
    assert.equal(onlyWin32([set(MS('Win32CreationTime')), set(MS('Win32FileAttributes'))]), true)
    assert.equal(onlyWin32([set(MS('Win32CreationTime')), set('{http://example.com/}x')]), false)
    assert.equal(onlyWin32([remove(MS('Win32CreationTime'))]), false)
    assert.equal(onlyWin32([]), false)
  })
})
