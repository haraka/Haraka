import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { AccountId, BlobId } from 'haraka/core'
import type { ApplyOptions, FileNode, FileNodeId, FilesError, FilesOrigin, FileOp, OpResult } from 'haraka-suite/files'
import type { FilesView } from 'haraka-suite/store'
import { openWorld, type SharingHarness, type World } from './world.ts'

const ORIGIN: FilesOrigin = { protocol: 'jmap', principal: null, session: null }
const A: ApplyOptions = { onExists: 'fail', origin: ORIGIN, atomic: false }
const ALICE = 'alice' as AccountId
const code = (c: string) => (err: unknown) => (err as FilesError)?.code === c
const text = async (view: FilesView, id: FileNodeId) => new Response((await view.read(id)).stream).text()

const failed = (r: OpResult | undefined) => {
  assert.ok(r && !r.ok, 'the op should have failed')
  return r.error
}
const node = (r: OpResult | undefined): FileNode => {
  assert.ok(r?.ok, r && !r.ok ? `${r.error.code} ${r.error.message}` : 'missing')
  return r.node as FileNode
}

/**
 * The files view of the sharing service (CORE.md §5): rights inherited down the tree and computed on every call,
 * discoverability, the owner's Trash, ACL changes in a batch, the share index, and change reporting per actor.
 */
export function filesViewTests(h: SharingHarness): void {
  async function scenario(fn: (w: World, t: Tools) => Promise<void>) {
    const w = await openWorld(h, { usersMayShareWithAnyone: true })
    try {
      await fn(w, tools(w))
    } finally {
      await w.close()
    }
  }
  const it_ = (name: string, fn: (w: World, t: Tools) => Promise<void>) => it(name, () => scenario(fn))

  interface Tools {
    open(who: Parameters<World['actor']>[0], account?: string): Promise<FilesView>
    blob(view: FilesView, body: string): Promise<{ id: BlobId; size: number }>
    dir(view: FilesView, parent: FileNodeId, name: string): Promise<FileNode>
    file(view: FilesView, parent: FileNodeId, name: string, body?: string): Promise<FileNode>
    share(view: FilesView, dir: FileNodeId, who: string, rights: string): Promise<void>
  }
  const tools = (w: World): Tools => ({
    async open(who, account) {
      return w.sharing.openFiles(await w.actor(who), (account ?? who) as AccountId)
    },
    async blob(view, body) {
      const writer = view.blobWriter()
      await writer.write(new TextEncoder().encode(body))
      const r = await writer.commit()
      return { id: r.id, size: r.size }
    },
    async dir(view, parent, name) {
      return view.mkdir(parent, name, { ...A, atomic: true })
    },
    async file(view, parent, name, body = name) {
      const blob = await (this as Tools).blob(view, body)
      return node((await view.apply([{ op: 'create', parent, name, blob }], A)).results[0])
    },
    async share(view, dir, who, rights) {
      await view.setAcl(dir, { identifier: `p-${who}`, rights }, ORIGIN)
    },
  })

  describe(`${h.name} files view: opening and discovery`, () => {
    it_('opens the owner’s account with every right and seeds it', async (_w, t) => {
      const view = await t.open('alice')
      assert.equal(view.isOwner, true)
      const root = await view.root()
      assert.equal(root.myRights, 'lrwixa')
      assert.equal(root.redacted, false)
      assert.equal(root.isSubscribed, true)
      assert.equal((await view.trashRoot()).role, 'trash')
      assert.equal(await view.myRights(root.id), 'lrwixa')
      assert.equal(await view.myRights('nope' as FileNodeId), '')
      assert.deepEqual(
        (await view.list(root.id, { limit: 10 })).items.map((n) => n.name),
        ['Trash'],
      )
    })

    it_('refuses an actor that knows nothing in the account, another tenant included', async (_w, t) => {
      await t.open('alice')
      for (const who of ['bob', 'carol', 'dave'] as const)
        await assert.rejects(t.open(who, 'alice'), code('FILES_NO_NODE'), who)
      await assert.rejects(t.open('alice', 'nobody'), code('FILES_NO_NODE'))
      const view = await t.open('alice')
      const d = await t.dir(view, (await view.root()).id, 'Docs')
      await t.share(view, d.id, 'dave', 'lr').catch(() => {})
      await assert.rejects(t.open('dave', 'alice'), code('FILES_NO_NODE'))
    })

    it_('shows a sharee the shared directory, its ancestors redacted and nothing else', async (_w, t) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const sub = await t.dir(owner, docs.id, 'Sub')
      const inside = await t.file(owner, sub.id, 'in.txt')
      const secret = await t.dir(owner, root, 'Private')
      await t.file(owner, secret.id, 'secret.txt')
      await t.file(owner, root, 'top.txt')
      await t.share(owner, sub.id, 'bob', 'lr')
      const bob = await t.open('bob', 'alice')
      assert.equal(bob.isOwner, false)
      await assert.rejects(bob.root(), code('FILES_NO_NODE'))
      await assert.rejects(bob.trashRoot(), code('FILES_NO_NODE'))
      const seen = await bob.get([root, docs.id, sub.id, inside.id, secret.id, (await owner.trashRoot()).id])
      assert.deepEqual(
        seen.map((n) => [n.name, n.redacted, n.myRights]),
        [
          ['', true, ''],
          ['Docs', true, ''],
          ['Sub', false, 'lr'],
          ['in.txt', false, 'lr'],
        ],
      )
      assert.deepEqual(
        (await bob.list(root, { limit: 10 })).items.map((n) => n.name),
        ['Docs'],
      )
      assert.deepEqual(
        (await bob.list(docs.id, { limit: 10 })).items.map((n) => n.name),
        ['Sub'],
      )
      assert.deepEqual(
        (await bob.list(sub.id, { limit: 10 })).items.map((n) => n.name),
        ['in.txt'],
      )
      await assert.rejects(bob.list(secret.id, { limit: 10 }), code('FILES_NO_NODE'))
      assert.equal(await bob.child(root, 'Private'), null)
      assert.equal(await bob.child(root, 'top.txt'), null)
      assert.equal((await bob.child(docs.id, 'sub'))?.id, sub.id)
      assert.deepEqual(
        (await bob.ancestors(inside.id)).map((n) => n.name),
        ['', 'Docs', 'Sub', 'in.txt'],
      )
      await assert.rejects(bob.ancestors(secret.id), code('FILES_NO_NODE'))
      const r = await bob.resolve(root, ['docs', 'SUB', 'in.txt'])
      assert.deepEqual([r.node.id, r.rest], [inside.id, []])
      const hidden = await bob.resolve(root, ['Docs', 'Private'])
      assert.deepEqual([hidden.node.name, hidden.rest], ['Docs', ['Private']])
      assert.equal(await text(bob, inside.id), 'in.txt')
      await assert.rejects(bob.read(secret.id), code('FILES_NO_NODE'))
      assert.deepEqual(await bob.get([secret.id]), [])
      assert.equal(await bob.myRights(secret.id), '')
      assert.equal(await bob.myRights(docs.id), '')
    })

    it_('adds rights further down and never takes them away', async (_w, t) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const sub = await t.dir(owner, docs.id, 'Sub')
      const f = await t.file(owner, sub.id, 'f')
      await t.share(owner, docs.id, 'bob', 'lr')
      await t.share(owner, sub.id, 'bob', 'lrwi')
      await t.share(owner, sub.id, 'team', 'x')
      const bob = await t.open('bob', 'alice')
      assert.equal(await bob.myRights(docs.id), 'lr')
      assert.equal(await bob.myRights(sub.id), 'lrwix')
      assert.equal(await bob.myRights(f.id), 'lrwix')
      const other = await t.file(owner, docs.id, 'other')
      assert.equal(await bob.myRights(other.id), 'lr')
    })

    it_('computes rights on every call: a revoked entry and a move change the answer at once', async (_w, t) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const other = await t.dir(owner, root, 'Other')
      const f = await t.file(owner, docs.id, 'f')
      await t.share(owner, docs.id, 'bob', 'lr')
      const bob = await t.open('bob', 'alice')
      assert.equal(await bob.myRights(f.id), 'lr')
      await owner.move(f.id, { parent: other.id, name: 'f' }, A)
      assert.equal(await bob.myRights(f.id), '')
      assert.deepEqual(await bob.get([f.id]), [])
      await owner.move(f.id, { parent: docs.id, name: 'f' }, A)
      assert.equal(await bob.myRights(f.id), 'lr')
      await owner.setAcl(docs.id, { identifier: 'p-bob', rights: null }, ORIGIN)
      assert.equal(await bob.myRights(f.id), '')
      await assert.rejects(t.open('bob', 'alice'), code('FILES_NO_NODE'))
    })

    it_(
      'gives group and anyone entries to their members and keeps the Trash out of reach of a root share',
      async (_w, t) => {
        const owner = await t.open('alice')
        const root = (await owner.root()).id
        const docs = await t.dir(owner, root, 'Docs')
        await owner.setAcl(docs.id, { identifier: 'p-team', rights: 'lr' }, ORIGIN)
        await owner.setAcl(root, { identifier: 'anyone', rights: 'l' }, ORIGIN)
        const trashed = await t.file(owner, root, 'old')
        await owner.trash([trashed.id], A)
        const bob = await t.open('bob', 'alice')
        assert.equal(await bob.myRights(docs.id), 'lr')
        const carol = await t.open('carol', 'alice')
        assert.equal(await carol.myRights(docs.id), 'l')
        for (const view of [bob, carol]) {
          assert.deepEqual(
            (await view.list(root, { limit: 10 })).items.map((n) => n.name),
            ['Docs'],
          )
          assert.deepEqual(await view.get([(await owner.trashRoot()).id, trashed.id]), [])
          assert.equal((await view.root()).myRights, 'l')
        }
        await assert.rejects(carol.read(trashed.id), code('FILES_NO_NODE'))
      },
    )
  })

  describe(`${h.name} files view: what each right allows`, () => {
    async function shared(t: Tools, rights: string) {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const f = await t.file(owner, docs.id, 'f.txt', 'content')
      const mine = await t.dir(owner, root, 'Mine')
      const tmine = await t.file(owner, mine.id, 'mine.txt')
      await t.share(owner, docs.id, 'bob', rights)
      await t.share(owner, mine.id, 'bob', 'lrwix')
      return { owner, bob: await t.open('bob', 'alice'), docs, f, mine, tmine, root }
    }
    const write = async (bob: FilesView, op: FileOp) => (await bob.apply([op], A)).results[0]

    it_('lists and reads with l and r, and refuses the rest', async (_w, t) => {
      const { bob, docs, f } = await shared(t, 'lr')
      const blob = await t.blob(bob, 'new')
      assert.equal(
        failed(await write(bob, { op: 'create', parent: docs.id, name: 'n', blob })).code,
        'FILES_NO_PERMISSION',
      )
      assert.equal(failed(await write(bob, { op: 'mkdir', parent: docs.id, name: 'n' })).code, 'FILES_NO_PERMISSION')
      assert.equal(failed(await write(bob, { op: 'set-content', id: f.id, blob })).code, 'FILES_NO_PERMISSION')
      assert.equal(
        failed(await write(bob, { op: 'update', id: f.id, patch: { name: 'g' } })).code,
        'FILES_NO_PERMISSION',
      )
      assert.equal(
        failed(await write(bob, { op: 'update', id: f.id, patch: { mediaType: 'a/b' } })).code,
        'FILES_NO_PERMISSION',
      )
      assert.equal(failed(await write(bob, { op: 'trash', id: f.id })).code, 'FILES_NO_PERMISSION')
      assert.equal(failed(await write(bob, { op: 'destroy', id: f.id, recursive: false })).code, 'FILES_NO_PERMISSION')
      await assert.rejects(
        bob.put({ id: f.id }, new Blob(['x']).stream(), { origin: ORIGIN }),
        code('FILES_NO_PERMISSION'),
      )
      await assert.rejects(
        bob.put({ parent: docs.id, name: 'p' }, new Blob(['x']).stream(), { origin: ORIGIN }),
        code('FILES_NO_PERMISSION'),
      )
      await assert.rejects(bob.getAcl(docs.id), code('FILES_NO_PERMISSION'))
      await assert.rejects(
        bob.lock({ id: f.id }, { principal: 'x' as never, infinite: false, timeoutSeconds: null }, A),
        code('FILES_NO_PERMISSION'),
      )
      assert.equal(await text(bob, f.id), 'content')
    })

    it_('adds children with i, changes content with w, renames and deletes with x', async (_w, t) => {
      const { owner, bob, docs, f, root } = await shared(t, 'lrwix')
      const blob = await t.blob(bob, 'by bob')
      const made = node(await write(bob, { op: 'create', parent: docs.id, name: 'n', blob }))
      assert.equal(made.parent, docs.id)
      assert.equal(await text(owner, made.id), 'by bob')
      node(await write(bob, { op: 'set-content', id: f.id, blob }))
      assert.equal(await text(owner, f.id), 'by bob')
      const put = await bob.put({ id: f.id }, new Blob(['put']).stream(), { origin: ORIGIN })
      assert.equal(put.node.size, 3)
      assert.equal(node(await write(bob, { op: 'update', id: f.id, patch: { name: 'g' } })).name, 'g')
      assert.deepEqual(await bob.quota(), await owner.quota())
      const [gone] = await bob.destroy([made.id], false, A)
      assert.deepEqual(gone, { ok: true, node: null, destroyed: [made.id] })
      assert.deepEqual(await bob.get([made.id]), [])
      const moved = await owner.get([made.id])
      assert.equal(moved[0]?.parent, (await owner.trashRoot()).id)
      assert.deepEqual(moved[0]?.trashed?.parent, docs.id)
      assert.ok(root)
    })

    it_(
      'needs r and x to move out and i to move in, and keeps a sharee from the owner’s role directories',
      async (_w, t) => {
        const { bob, docs, f, mine, tmine } = await shared(t, 'lr')
        assert.equal(
          failed(await write(bob, { op: 'update', id: f.id, patch: { parent: mine.id } })).code,
          'FILES_NO_PERMISSION',
        )
        assert.equal(
          failed(await write(bob, { op: 'update', id: tmine.id, patch: { parent: docs.id } })).code,
          'FILES_NO_PERMISSION',
        )
        await assert.rejects(bob.trashRoot(), code('FILES_NO_NODE'))
        assert.equal(failed(await write(bob, { op: 'restore', id: f.id })).code, 'FILES_NO_NODE')
        assert.equal(
          failed(await write(bob, { op: 'update', id: docs.id, patch: { role: 'trash' } })).code,
          'FILES_NO_PERMISSION',
        )
      },
    )

    it_('moves out with x and r, and in with i', async (_w, t) => {
      const { owner, bob, docs, f, mine, tmine } = await shared(t, 'lrx')
      assert.equal(node(await write(bob, { op: 'update', id: f.id, patch: { parent: mine.id } })).parent, mine.id)
      assert.equal(
        failed(await write(bob, { op: 'update', id: tmine.id, patch: { parent: docs.id } })).code,
        'FILES_NO_PERMISSION',
      )
      assert.equal((await owner.get([f.id]))[0]?.parent, mine.id)
    })

    it_('copies with r on the source and i on the target, and refuses a node it cannot read', async (_w, t) => {
      const { bob, docs, f, mine } = await shared(t, 'lr')
      const copy = (id: FileNodeId, parent: FileNodeId) =>
        write(bob, { op: 'copy', id, parent, name: 'c', recursive: false })
      assert.equal(node(await copy(f.id, mine.id)).parent, mine.id)
      assert.equal(failed(await copy(f.id, docs.id)).code, 'FILES_NO_PERMISSION')
      assert.equal(failed(await copy('nope' as FileNodeId, mine.id)).code, 'FILES_NO_NODE')
    })

    it_('refuses a sharee’s permanent destroy of a non-empty directory without recursion', async (_w, t) => {
      const { owner, bob, docs, f } = await shared(t, 'lrwix')
      const sub = await t.dir(owner, docs.id, 'Sub')
      await t.file(owner, sub.id, 'x')
      assert.equal(failed((await bob.destroy([sub.id], false, A))[0]).code, 'FILES_HAS_CHILDREN')
      const [ok] = await bob.destroy([sub.id], true, A)
      assert.deepEqual(ok, { ok: true, node: null, destroyed: [sub.id] })
      assert.ok(f)
    })

    it_('locks with w and refuses another principal’s write while the lock stands', async (_w, t) => {
      const { owner, bob, f } = await shared(t, 'lrwix')
      const { lock } = await bob.lock(
        { id: f.id },
        { principal: 'ignored' as never, infinite: false, timeoutSeconds: 600 },
        { ...A, origin: { ...ORIGIN, protocol: 'webdav' } },
      )
      assert.equal(lock.principal, 'p-bob')
      const err = failed((await owner.apply([{ op: 'update', id: f.id, patch: { mediaType: 'x/y' } }], A)).results[0])
      assert.equal(err.code, 'FILES_LOCKED')
      assert.deepEqual(
        (await bob.locksOn(f.id)).map((l) => l.token),
        [lock.token],
      )
      await bob.unlock(lock.token, 'whoever' as never)
      node((await owner.apply([{ op: 'update', id: f.id, patch: { mediaType: 'x/y' } }], A)).results[0])
    })
  })

  describe(`${h.name} files view: sharing`, () => {
    const setup = async (t: Tools) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const f = await t.file(owner, docs.id, 'f.txt')
      return { owner, root, docs, f }
    }

    it_('reads and changes the ACL with a, and grants no more than it holds', async (_w, t) => {
      const { owner, docs } = await setup(t)
      await owner.setAcl(docs.id, { identifier: 'p-bob', rights: 'lrwixa' }, ORIGIN)
      const bob = await t.open('bob', 'alice')
      assert.deepEqual(await bob.getAcl(docs.id), [{ identifier: 'p-bob', rights: 'lrwixa' }])
      await bob.setAcl(docs.id, { identifier: 'p-carol', rights: 'lr' }, ORIGIN)
      assert.deepEqual((await owner.getAcl(docs.id)).map((e) => e.identifier).sort(), ['p-bob', 'p-carol'])
      await owner.setAcl(docs.id, { identifier: 'p-bob', rights: 'lra' }, ORIGIN)
      await assert.rejects(
        bob.setAcl(docs.id, { identifier: 'p-carol', rights: 'lrw' }, ORIGIN),
        code('FILES_NO_PERMISSION'),
      )
      await bob.setAcl(docs.id, { identifier: 'p-carol', rights: null }, ORIGIN)
      await assert.rejects(
        owner.setAcl(docs.id, { identifier: 'p-dave', rights: 'lr' }, ORIGIN),
        code('FILES_NO_PERMISSION'),
      )
      await assert.rejects(
        owner.setAcl(docs.id, { identifier: 'p-alice', rights: 'lr' }, ORIGIN),
        code('FILES_NO_PERMISSION'),
      )
      await assert.rejects(
        owner.setAcl((await owner.trashRoot()).id, { identifier: 'p-bob', rights: 'lr' }, ORIGIN),
        code('FILES_ROLE'),
      )
    })

    it_('writes ACL ops in one commit with renames, and a refused one stands alone', async (_w, t) => {
      const { owner, docs, f } = await setup(t)
      const before = await owner.token()
      const r = await owner.apply(
        [
          { op: 'update', id: docs.id, patch: { name: 'Documents' } },
          { op: 'acl', id: docs.id, entry: { identifier: 'p-bob', rights: 'lr' } },
          { op: 'acl', id: f.id, entry: { identifier: 'p-bob', rights: 'lr' } },
          { op: 'acl', id: docs.id, entry: { identifier: 'p-dave', rights: 'lr' } },
        ],
        A,
      )
      assert.equal(r.oldToken, before)
      assert.equal(r.newToken, before + 1n)
      assert.equal(node(r.results[0]).name, 'Documents')
      assert.equal(node(r.results[1]).id, docs.id)
      assert.equal(failed(r.results[2]).code, 'FILES_NOT_DIRECTORY')
      assert.equal(failed(r.results[3]).code, 'FILES_NO_PERMISSION')
      assert.equal(await (await t.open('bob', 'alice')).myRights(f.id), 'lr')
      await assert.rejects(
        owner.apply(
          [
            { op: 'acl', id: docs.id, entry: { identifier: 'p-carol', rights: 'lr' } },
            { op: 'acl', id: docs.id, entry: { identifier: 'p-dave', rights: 'lr' } },
          ],
          { ...A, atomic: true },
        ),
        code('FILES_NO_PERMISSION'),
      )
      assert.deepEqual(
        (await owner.getAcl(docs.id)).map((e) => e.identifier),
        ['p-bob'],
      )
    })

    it_('lists shares, subscribes a direct grantee at once and a group member on request', async (w, t) => {
      const { owner, docs } = await setup(t)
      const other = await t.dir(owner, (await owner.root()).id, 'Other')
      await t.share(owner, docs.id, 'bob', 'lrw')
      await owner.setAcl(other.id, { identifier: 'p-team', rights: 'lr' }, ORIGIN)
      const bob = await t.open('bob', 'alice')
      const shares = await bob.shares()
      assert.deepEqual(
        shares.map((s) => [s.node, s.name, s.rights, s.subscribed]).sort(),
        [
          [docs.id, 'Docs', 'lrw', true],
          [other.id, 'Other', 'lr', false],
        ].sort(),
      )
      const viaService = await w.sharing.sharedFolders(await w.actor('bob'))
      assert.equal(viaService.length, 2)
      assert.equal(viaService[0]?.owner.name, 'alice')
      await bob.setSubscribed(other.id, true)
      assert.equal((await bob.get([other.id]))[0]?.isSubscribed, true)
      await bob.setSubscribed(docs.id, false)
      assert.equal((await bob.get([docs.id]))[0]?.isSubscribed, false)
      assert.deepEqual((await w.sharing.sharedFolders(await w.actor('carol'))).length, 0)
      await assert.rejects(bob.setSubscribed('nope' as FileNodeId, true), code('FILES_NO_NODE'))
      const accounts = await w.sharing.accounts(await w.actor('bob'))
      const shared = accounts.find((a) => a.account === ALICE)
      assert.ok(shared?.kinds.includes('files'))
      assert.equal(shared?.mayCreate.files, false)
      assert.equal(shared?.subscribed, true)
      const events = await w.sharing.shareEvents(await w.actor('bob'))
      assert.deepEqual(
        events.filter((e) => e.kind === 'files').map((e) => [e.object, e.name, e.oldRights, e.newRights]),
        [[docs.id, 'Docs', null, 'lrw']],
      )
    })

    it_(
      'keeps the share index in step: a revoked entry, a destroyed directory and a deleted principal',
      async (w, t) => {
        const { owner, docs } = await setup(t)
        await t.share(owner, docs.id, 'bob', 'lr')
        const rows = async () => (await w.parts.index.entriesOf(ALICE)).filter((r) => r.kind === 'files')
        assert.deepEqual(
          (await rows()).map((r) => [r.object, r.grantee, r.rights]),
          [[docs.id, 'p-bob', 'lr']],
        )
        assert.deepEqual((await w.sharing.verifyIndex([ALICE], false)).problems, [])
        await owner.setAcl(docs.id, { identifier: 'p-bob', rights: null }, ORIGIN)
        assert.deepEqual(await rows(), [])
        await t.share(owner, docs.id, 'bob', 'lr')
        await owner.destroy([docs.id], true, A)
        assert.deepEqual(await rows(), [])
        assert.deepEqual((await w.sharing.verifyIndex([ALICE], false)).problems, [])
        const again = await t.dir(owner, (await owner.root()).id, 'Again')
        await t.share(owner, again.id, 'carol', 'lr')
        await w.sharing.forgetPrincipal('p-carol' as never)
        assert.deepEqual(await owner.getAcl(again.id), [])
        assert.deepEqual(await rows(), [])
      },
    )

    it_('finds a stale or missing index row for files', async (w, t) => {
      const { owner, docs } = await setup(t)
      await t.share(owner, docs.id, 'bob', 'lr')
      await w.parts.index.replace(ALICE, 'files', docs.id, [])
      const found = await w.sharing.verifyIndex([ALICE], true)
      assert.deepEqual(
        found.problems.map((p) => [p.kind, p.object, p.detail]),
        [['files', docs.id, 'missing']],
      )
      assert.deepEqual((await w.sharing.verifyIndex([ALICE], false)).problems, [])
    })

    it_('deletes the files with the principal’s account', async (w, t) => {
      const { docs, owner } = await setup(t)
      await w.sharing.deletePrincipal('p-alice' as never, ALICE)
      const again = await t.open('alice')
      assert.deepEqual(await again.get([docs.id]), [])
      assert.ok(owner)
    })
  })

  describe(`${h.name} files view: queries and changes`, () => {
    it_('queries only what the actor may see, with its ancestors, and pages that result', async (_w, t) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const sub = await t.dir(owner, docs.id, 'Sub')
      const a = await t.file(owner, sub.id, 'a.txt')
      const b = await t.file(owner, sub.id, 'b.txt')
      const secret = await t.file(owner, docs.id, 'secret.txt')
      const gone = await t.file(owner, root, 'x.txt')
      await owner.trash([gone.id], A)
      await t.share(owner, sub.id, 'bob', 'lr')
      const bob = await t.open('bob', 'alice')
      const all = await bob.query(
        { filter: null, sort: [{ property: 'tree', ascending: true }], depth: null },
        { position: 0, limit: null },
      )
      assert.deepEqual(all.ids, [docs.id, sub.id, a.id, b.id])
      assert.equal(all.total, 4)
      const files = await bob.query(
        { filter: { nodeType: 'file' }, sort: [{ property: 'name', ascending: false }], depth: null },
        { position: 1, limit: 5 },
      )
      assert.deepEqual(files.ids, [a.id])
      assert.equal(files.total, 2)
      assert.ok(!all.ids.includes(secret.id))
      const owned = await owner.query(
        { filter: { nodeType: 'file' }, sort: [], depth: null },
        { position: 0, limit: null },
      )
      assert.equal(owned.total, 4)
      const none = await (await t.open('alice')).query(
        { filter: { name: 'zzz' }, sort: [], depth: null },
        { position: 0, limit: null },
      )
      assert.deepEqual(none, { ids: [], total: 0 })
    })

    it_('answers a sharee’s changes from what it can see, with a node that left reported removed', async (_w, t) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const priv = await t.dir(owner, root, 'Private')
      await t.share(owner, docs.id, 'bob', 'lr')
      const bob = await t.open('bob', 'alice')
      const since = await bob.token()
      const f = await t.file(owner, docs.id, 'f')
      const hidden = await t.file(owner, priv.id, 'h')
      const g = await t.file(owner, docs.id, 'g')
      await owner.move(g.id, { parent: priv.id, name: 'g' }, A)
      const r = await bob.changesSince({ account: true }, since, 100)
      assert.ok(r.status === 'ok')
      const byNode = new Map(r.changes.map((c) => [c.node, c.op]))
      assert.equal(byNode.get(f.id), 'put')
      assert.equal(byNode.get(g.id), 'remove')
      assert.equal(byNode.has(hidden.id), false)
      const dir = await bob.changesSince({ dir: docs.id }, since, 100)
      assert.ok(dir.status === 'ok')
      assert.deepEqual(
        dir.changes.filter((c) => c.node === f.id).map((c) => c.op),
        ['put'],
      )
      await assert.rejects(bob.changesSince({ dir: priv.id }, since, 100), code('FILES_NO_NODE'))
      const mark = await bob.token()
      await owner.setAcl(docs.id, { identifier: 'p-carol', rights: 'lr' }, ORIGIN)
      assert.equal((await bob.changesSince({ account: true }, mark, 100)).status, 'expired')
      assert.equal((await (await t.open('alice')).changesSince({ account: true }, mark, 100)).status, 'ok')
    })

    it_(
      'reports a revoked share, and any change of rights, to a sharee as a log it cannot calculate',
      async (_w, t) => {
        const owner = await t.open('alice')
        const root = (await owner.root()).id
        const docs = await t.dir(owner, root, 'Docs')
        const priv = await t.dir(owner, root, 'Private')
        await t.share(owner, docs.id, 'bob', 'lr')
        const bob = await t.open('bob', 'alice')
        const mark = await bob.token()
        await owner.setAcl(priv.id, { identifier: 'p-carol', rights: 'lr' }, ORIGIN)
        assert.equal((await bob.changesSince({ account: true }, mark, 100)).status, 'expired')
        const later = await bob.token()
        await owner.setAcl(docs.id, { identifier: 'p-bob', rights: null }, ORIGIN)
        assert.equal((await bob.changesSince({ account: true }, later, 100)).status, 'expired')
      },
    )

    it_('keeps a sharee’s subscription out of the owner’s log', async (_w, t) => {
      const owner = await t.open('alice')
      const docs = await t.dir(owner, (await owner.root()).id, 'Docs')
      await t.share(owner, docs.id, 'bob', 'lr')
      const bob = await t.open('bob', 'alice')
      const mark = await owner.token()
      await bob.setSubscribed(docs.id, false)
      const r = await owner.changesSince({ account: true }, mark, 100)
      assert.ok(r.status === 'ok')
      assert.deepEqual(r.changes, [])
      assert.ok(r.token > mark)
    })
  })

  describe(`${h.name} files view: copies between accounts`, () => {
    it_(
      'copies a readable tree into the own account with the same blobs and skips what it cannot read',
      async (_w, t) => {
        const owner = await t.open('alice')
        const root = (await owner.root()).id
        const docs = await t.dir(owner, root, 'Docs')
        const sub = await t.dir(owner, docs.id, 'Sub')
        const f = await t.file(owner, sub.id, 'f.txt', 'shared bytes')
        await t.share(owner, docs.id, 'bob', 'lr')
        const bob = await t.open('bob', 'bob')
        const theirs = await t.open('bob', 'alice')
        const mine = (await bob.root()).id
        const r = await bob.copyFrom(
          theirs,
          [{ op: 'copy', id: docs.id, parent: mine, name: 'Copy', recursive: true }],
          A,
        )
        const top = node(r.results[0])
        assert.equal(top.name, 'Copy')
        const copied = await bob.resolve(top.id, ['Sub', 'f.txt'])
        assert.equal(copied.node.blob, f.blob)
        assert.notEqual(copied.node.id, f.id)
        assert.equal(await text(bob, copied.node.id), 'shared bytes')
        const denied = await bob.copyFrom(
          theirs,
          [
            { op: 'copy', id: root, parent: mine, name: 'Root', recursive: true },
            { op: 'copy', id: f.id, parent: mine, name: 'f.txt', recursive: false },
          ],
          A,
        )
        assert.equal(failed(denied.results[0]).code, 'FILES_NO_NODE')
        assert.equal(node(denied.results[1]).name, 'f.txt')
        const same = await owner.copyFrom(
          owner,
          [{ op: 'copy', id: f.id, parent: root, name: 'again.txt', recursive: false }],
          A,
        )
        assert.equal(node(same.results[0]).blob, f.blob)
        const noRoom = await bob.copyFrom(
          theirs,
          [{ op: 'copy', id: f.id, parent: docs.id, name: 'x', recursive: false }],
          A,
        )
        assert.equal(failed(noRoom.results[0]).code, 'FILES_NO_NODE')
      },
    )
  })

  describe(`${h.name} files view: edges`, () => {
    const world = async (t: Tools) => {
      const owner = await t.open('alice')
      const root = (await owner.root()).id
      const docs = await t.dir(owner, root, 'Docs')
      const f = await t.file(owner, docs.id, 'f.txt', 'content')
      return { owner, root, docs, f }
    }
    const write = async (view: FilesView, ops: FileOp[], o: Partial<ApplyOptions> = {}) =>
      (await view.apply(ops, { ...A, ...o })).results

    it_('does not open an account for an entry that gives no known right, or one in the Trash', async (w, t) => {
      const { owner, docs } = await world(t)
      await t.share(owner, docs.id, 'bob', 'w')
      await assert.rejects(t.open('bob', 'alice'), code('FILES_NO_NODE'))
      await t.share(owner, docs.id, 'bob', 'lr')
      await owner.trash([docs.id], A)
      await assert.rejects(t.open('bob', 'alice'), code('FILES_NO_NODE'))
      assert.deepEqual(await w.sharing.sharedFolders(await w.actor('bob')), [])
    })

    it_('creates under a directory made earlier in the batch, and replaces only what x allows', async (_w, t) => {
      const { owner, docs, f } = await world(t)
      await t.share(owner, docs.id, 'bob', 'lrwix')
      await t.share(owner, docs.id, 'carol', 'lrwi')
      const bob = await t.open('bob', 'alice')
      const carol = await t.open('carol', 'alice')
      const made = await write(bob, [
        { op: 'mkdir', parent: docs.id, name: 'n1' },
        { op: 'mkdir', parent: { after: 0 }, name: 'n2' },
      ])
      assert.ok(made[1]?.ok)
      const blob = await t.blob(bob, 'new')
      const over = { onExists: 'replace' as const }
      const create = (v: FilesView) => write(v, [{ op: 'create', parent: docs.id, name: 'F.TXT', blob }], over)
      assert.equal(failed((await create(carol))[0]).code, 'FILES_NO_PERMISSION')
      assert.ok((await create(bob))[0]?.ok)
      assert.deepEqual(await bob.get([f.id]), [])
      const g = await t.file(owner, docs.id, 'g.txt')
      const rename = (v: FilesView, name: string) => write(v, [{ op: 'update', id: g.id, patch: { name } }], over)
      await t.file(owner, docs.id, 'taken.txt')
      assert.equal(failed((await rename(carol, 'taken.txt'))[0]).code, 'FILES_NO_PERMISSION')
      assert.ok((await rename(bob, 'G.TXT'))[0]?.ok)
      assert.ok((await rename(bob, 'taken.txt'))[0]?.ok)
      const h = await t.file(owner, docs.id, 'h.txt')
      const copy = (v: FilesView, name: string) =>
        write(v, [{ op: 'copy', id: h.id, parent: docs.id, name, recursive: false }], over)
      assert.ok((await copy(bob, 'fresh.txt'))[0]?.ok)
      assert.equal(failed((await copy(carol, 'fresh.txt'))[0]).code, 'FILES_NO_PERMISSION')
      assert.ok((await copy(bob, 'fresh.txt'))[0]?.ok)
    })

    it_('refuses to look into a directory without l and a file as a parent', async (_w, t) => {
      const { owner, docs, f } = await world(t)
      await t.share(owner, docs.id, 'bob', 'i')
      const bob = await t.open('bob', 'alice')
      assert.equal(await bob.child(docs.id, 'f.txt'), null)
      await assert.rejects(bob.list(docs.id, { limit: 5 }), code('FILES_NO_PERMISSION'))
      await t.share(owner, docs.id, 'bob', 'lr')
      assert.equal(await bob.child(f.id, 'x'), null)
      await assert.rejects(bob.resolve('nope' as FileNodeId, []), code('FILES_NO_NODE'))
    })

    it_('walks for the owner and for a sharee, and finds files by blob for those who may read them', async (_w, t) => {
      const { owner, root, docs, f } = await world(t)
      const private_ = await t.dir(owner, root, 'Private')
      const same = await t.file(owner, private_.id, 'same', 'content')
      await t.share(owner, docs.id, 'bob', 'lr')
      const names = async (view: FilesView, from: FileNodeId) => {
        const out: string[] = []
        for await (const page of view.walk(from, { order: 'tree' })) out.push(...page.map((n) => n.name))
        return out
      }
      assert.deepEqual(await names(owner, root), ['Docs', 'f.txt', 'Private', 'same', 'Trash'])
      const bob = await t.open('bob', 'alice')
      assert.deepEqual(await names(bob, docs.id), ['f.txt'])
      assert.deepEqual(await names(bob, root), ['Docs', 'f.txt'])
      assert.deepEqual(
        (await bob.nodesByBlob(f.blob as BlobId, 10)).map((n) => n.id),
        [f.id],
      )
      assert.deepEqual(
        (await owner.nodesByBlob(f.blob as BlobId, 10)).map((n) => n.id).toSorted(),
        [f.id, same.id].toSorted(),
      )
      await assert.rejects(names(bob, private_.id), code('FILES_NO_NODE'))
    })

    it_('answers a query with nothing once its shares are gone, and keeps verify for the owner', async (_w, t) => {
      const { owner, docs } = await world(t)
      await t.share(owner, docs.id, 'bob', 'lr')
      const bob = await t.open('bob', 'alice')
      await owner.setAcl(docs.id, { identifier: 'p-bob', rights: null }, ORIGIN, new AbortController().signal)
      assert.deepEqual(await bob.query({ filter: null, sort: [], depth: null }, { position: 0, limit: null }), {
        ids: [],
        total: 0,
      })
      assert.deepEqual(await owner.verify(), [])
      await assert.rejects(bob.verify(), code('FILES_NO_NODE'))
    })

    it_('moves with replace and no new name, and reports usage, a refreshed lock and a watch', async (_w, t) => {
      const { owner, docs, f } = await world(t)
      const other = await t.dir(owner, (await owner.root()).id, 'Other')
      await t.file(owner, other.id, 'f.txt')
      await t.share(owner, docs.id, 'bob', 'lrwix')
      await t.share(owner, other.id, 'bob', 'lrwix')
      const bob = await t.open('bob', 'alice')
      assert.ok(
        (await write(bob, [{ op: 'update', id: f.id, patch: { parent: other.id } }], { onExists: 'replace' }))[0]?.ok,
      )
      assert.equal((await bob.usage()).nodes, 3)
      const beacons: unknown[] = []
      const stop = bob.watch((b) => beacons.push(b))
      const g = await t.file(owner, docs.id, 'g.txt')
      await new Promise((r) => setTimeout(r, 20))
      stop()
      assert.equal(beacons.length, 1)
      const copy = await bob.copy(g.id, { parent: other.id, name: 'g2.txt' }, { ...A, recursive: false })
      assert.ok(copy.ok)
      const { lock } = await bob.lock({ id: g.id }, { principal: 'x' as never, infinite: false, timeoutSeconds: 60 }, A)
      assert.ok((await bob.refreshLock(lock.token, 'x' as never, 600)).expiresAt >= lock.expiresAt)
    })

    it_('refuses more entries than max_grants allows', async () => {
      const w = await openWorld(h, { usersMayShareWithAnyone: true, maxGrants: 2 })
      try {
        const t = tools(w)
        const { owner, docs } = await world(t)
        await t.share(owner, docs.id, 'bob', 'lr')
        await t.share(owner, docs.id, 'carol', 'lr')
        await assert.rejects(t.share(owner, docs.id, 'team', 'lr'), code('FILES_TOO_MANY'))
      } finally {
        await w.close()
      }
    })

    it_('puts, locks and restores through the view', async (_w, t) => {
      const { owner, docs, f } = await world(t)
      await t.share(owner, docs.id, 'bob', 'lrwi')
      const bob = await t.open('bob', 'alice')
      const body = () => new Blob(['x']).stream()
      assert.equal((await bob.put({ parent: docs.id, name: 'new.txt' }, body(), { origin: ORIGIN })).created, true)
      assert.equal((await bob.put({ parent: docs.id, name: 'f.txt' }, body(), { origin: ORIGIN })).created, false)
      const req = { principal: 'x' as never, infinite: false, timeoutSeconds: null }
      const named = await bob.lock({ parent: docs.id, name: 'locked.txt' }, req, A)
      assert.ok(named.created)
      const again = await bob.lock({ parent: docs.id, name: 'f.txt' }, req, A)
      assert.deepEqual(
        (await bob.locksRootedAt([f.id, 'nope' as FileNodeId])).map((l) => l.token),
        [again.lock.token],
      )
      const x = await t.file(owner, docs.id, 'x.txt')
      await owner.trash([x.id], A)
      const [back] = await owner.restore([x.id], A)
      assert.equal(node(back).parent, docs.id)
    })

    it_(
      'copies a big tree across accounts only up to the limit, page by page, and takes the overrides',
      async (_w, t) => {
        const owner = await t.open('alice')
        const root = (await owner.root()).id
        const docs = await t.dir(owner, root, 'Docs')
        const blob = await t.blob(owner, 'x')
        const names = Array.from({ length: 10_001 }, (_, i) => `f${i}`)
        await owner.apply(
          names.map((name) => ({ op: 'create', parent: docs.id, name, blob }) as const),
          A,
        )
        await t.share(owner, docs.id, 'bob', 'lr')
        const bob = await t.open('bob', 'bob')
        const theirs = await t.open('bob', 'alice')
        const mine = (await bob.root()).id
        const big = await bob.copyFrom(
          theirs,
          [{ op: 'copy', id: docs.id, parent: mine, name: 'Big', recursive: true }],
          A,
        )
        assert.equal(failed(big.results[0]).code, 'FILES_TOO_MANY')
        await assert.rejects(
          bob.copyFrom(theirs, [{ op: 'copy', id: docs.id, parent: mine, name: 'Big', recursive: true }], {
            ...A,
            atomic: true,
          }),
          code('FILES_TOO_MANY'),
        )
        const one = (await theirs.child(docs.id, 'f1')) as FileNode
        const r = await bob.copyFrom(
          theirs,
          [
            {
              op: 'copy',
              id: one.id,
              parent: mine,
              name: 'o.txt',
              recursive: false,
              override: { mediaType: 'text/x', executable: true, times: { modified: 7 } },
            },
            {
              op: 'copy',
              id: docs.id,
              parent: mine,
              name: 'Empty',
              recursive: false,
              override: { times: { modified: 9 } },
            },
          ],
          A,
        )
        const a = node(r.results[0])
        assert.deepEqual([a.mediaType, a.executable, a.modified], ['text/x', true, 7])
        assert.equal(node(r.results[1]).modified, 9)
      },
    )

    it_('lets a failure that is not the files error out of a copy', async (_w, t) => {
      const { owner, docs, f } = await world(t)
      await t.share(owner, docs.id, 'bob', 'lr')
      const bob = await t.open('bob', 'bob')
      const theirs = await t.open('bob', 'alice')
      const broken = {
        ...theirs,
        account: theirs.account,
        get: async () => {
          throw new Error('disk')
        },
      } as unknown as FilesView
      await assert.rejects(
        bob.copyFrom(broken, [{ op: 'copy', id: f.id, parent: (await bob.root()).id, name: 'x', recursive: false }], A),
        /disk/,
      )
    })
  })

  describe(`${h.name} files view: without files`, () => {
    it('offers no files without a files service or with sharing off, and lets a failing store out', async () => {
      const bare: SharingHarness = {
        name: h.name,
        async open() {
          const { files: _files, ...rest } = await h.open()
          return rest
        },
      }
      const without = await openWorld(bare)
      try {
        await assert.rejects(without.sharing.openFiles(await without.actor('alice'), ALICE), code('FILES_NO_NODE'))
        assert.deepEqual(await without.sharing.sharedFolders(await without.actor('bob')), [])
      } finally {
        await without.close()
      }
      const off = await openWorld(h, { enabled: false })
      try {
        assert.deepEqual(await off.sharing.sharedFolders(await off.actor('bob')), [])
      } finally {
        await off.close()
      }
      const broken = await openWorld(h, {}, undefined, undefined, (files) => ({
        ...files,
        openAccess: async (account, signal) => {
          if (account === ALICE && broken.now < 0) throw new Error('disk')
          return files.openAccess(account, signal)
        },
      }))
      try {
        const t = tools(broken)
        const owner = await t.open('alice')
        const docs = await t.dir(owner, (await owner.root()).id, 'Docs')
        await t.share(owner, docs.id, 'bob', 'lr')
        assert.equal((await broken.sharing.sharedFolders(await broken.actor('bob'))).length, 1)
        broken.now = -1
        await assert.rejects(broken.sharing.sharedFolders(await broken.actor('bob')), /disk/)
      } finally {
        await broken.close()
      }
    })
  })
}
