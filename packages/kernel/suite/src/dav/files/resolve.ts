import type { AccountId, Cancellable, Logger, PrincipalId } from 'haraka/core'
import {
  type FileNodeId,
  FilesError,
  type FilesOrigin,
  foldName,
  isScratchName,
  numberedName,
  SHARED_WITH_ME_NAME,
  type VisibleNode,
} from '#files'
import type { Actor, FilesView, SharingPrincipal, SharingService } from '#store'
import type { DavConfig } from '../config.ts'
import { DavError } from '../http.ts'
import type { DavPrincipal } from '../resource.ts'
import { type FilesPath, FILES_PREFIX, directoryHref, filesHref, memberHref } from './paths.ts'
import type { ScratchArea, ScratchEntry } from './scratch-area.ts'
import { scratchScope } from './scratch.ts'

/** The part of `SharingService` the files mount uses. */
export type FilesSharing = Pick<SharingService, 'actor' | 'accounts' | 'openFiles' | 'sharedFolders'>

/**
 * A folder shared with the user, shown inside `Shared with me/` of its own root (CORE.md §5.4). The name is
 * `<folder> (<owner login>)`, numbered on collision. Requests below it run against the owner's account.
 */
export interface FilesMount {
  readonly name: string
  readonly account: AccountId
  readonly node: FileNodeId
  readonly owner: SharingPrincipal
}

/** A tree of one account that URLs below `base` address: an account root, or a mounted share. */
export interface Space {
  readonly view: FilesView
  readonly account: AccountId
  /** The href of the space's root, ending in `/`. */
  readonly base: string
  readonly rootId: FileNodeId
  readonly mount: FilesMount | null
}

export type Target =
  /** `/dav/files/`. */
  | { readonly type: 'root'; readonly href: string }
  /** The virtual `Shared with me` folder of the user's own root. */
  | { readonly type: 'shared'; readonly href: string; readonly account: AccountId }
  /** A path below `Shared with me` that names no mount; `depth` counts the segments below the mount name's place. */
  | { readonly type: 'ghost'; readonly href: string; readonly depth: number }
  | { readonly type: 'node'; readonly space: Space; readonly node: VisibleNode; readonly href: string }
  /**
   * A scratch name (`isScratchName`) that is no real node: `path` is the names below the real folder `parent`. `entry` is
   * null when nothing is stored there.
   */
  | {
      readonly type: 'scratch'
      readonly space: Space
      readonly parent: VisibleNode
      readonly path: readonly string[]
      readonly entry: ScratchEntry | null
      readonly href: string
    }
  /** `parent` is null when the parent is missing or a file. */
  | {
      readonly type: 'missing'
      readonly space: Space
      readonly parent: VisibleNode | null
      readonly name: string
      readonly href: string
    }

/** What the store's own nodes can be: every target but a scratch entry. */
export type RealTarget = Exclude<Target, { type: 'scratch' }>

/** One request's state. */
export interface FilesRequest {
  readonly request: Request
  readonly url: URL
  readonly principal: DavPrincipal
  readonly config: DavConfig
  readonly log: Logger
  readonly signal: Cancellable
  readonly origin: FilesOrigin
  /** ms; the handler's clock. */
  readonly now: number
  readonly sharing: FilesSharing
  readonly scratch: ScratchArea
  /** Runs one upload; refuses (503) past `max_concurrent_transfers` of the user. */
  transfer<T>(run: () => Promise<T>): Promise<T>
  /** The lock tokens the request's `If` header presents, for the lock checks of the store. */
  tokens: readonly string[]
  actor(): Promise<Actor>
  view(account: AccountId): Promise<FilesView>
  mounts(): Promise<readonly FilesMount[]>
  /** Display names of principals, for other users' locks. */
  displayName(id: PrincipalId): Promise<string | null>
}

/** The mounts of the user's subscribed shares. */
export async function filesMounts(
  sharing: FilesSharing,
  actor: Actor,
  signal: Cancellable,
): Promise<readonly FilesMount[]> {
  const shares = (await sharing.sharedFolders(actor, signal)).filter((s) => s.subscribed)
  const taken = new Set<string>()
  const out: FilesMount[] = []
  for (const s of shares) {
    const base = `${s.name} (${s.owner.name})`
    let name = base
    for (let n = 2; taken.has(foldName(name)); n++) name = numberedName(base, n, { directory: true })
    taken.add(foldName(name))
    out.push({ name, account: s.account, node: s.node, owner: s.owner })
  }
  return out
}

export const accountSpaceBase = (account: AccountId): string => filesHref(account, [], true)

export const mountSpaceBase = (own: AccountId, mount: FilesMount): string =>
  `${filesHref(own, [SHARED_WITH_ME_NAME, mount.name], true)}`

const isSharedName = (name: string) => foldName(name) === foldName(SHARED_WITH_ME_NAME)

async function openView(req: FilesRequest, account: AccountId): Promise<FilesView> {
  try {
    return await req.view(account)
  } catch (err) {
    if (err instanceof FilesError && err.code === 'FILES_NO_NODE') throw new DavError(404)
    throw err
  }
}

async function found<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p
  } catch (err) {
    if (err instanceof FilesError && err.code === 'FILES_NO_NODE') return null
    throw err
  }
}

/**
 * Where a path points. `href` is the client's spelling of the request path (RFC 4918 §8.3: every href starts with the
 * Request-URI), a directory's with the closing `/`.
 */
export async function locate(req: FilesRequest, path: FilesPath, pathname: string, slash: boolean): Promise<Target> {
  if (path.type === 'root') return { type: 'root', href: `${FILES_PREFIX}/` }
  const { account, segments } = path
  const echo = slash ? directoryHref(pathname) : pathname
  const own = account === req.principal.account
  if (own && segments.length > 0 && isSharedName(segments[0] as string)) {
    if (segments.length === 1) return { type: 'shared', href: directoryHref(pathname), account }
    const mount = (await req.mounts()).find(
      (m) => m.name === segments[1] || foldName(m.name) === foldName(segments[1] as string),
    )
    if (mount === undefined) return { type: 'ghost', href: echo, depth: segments.length - 1 }
    const view = await openView(req, mount.account)
    const root = await found(view.get([mount.node], req.signal).then((n) => n[0] ?? null))
    if (root === null) return { type: 'ghost', href: echo, depth: segments.length - 1 }
    const space: Space = { view, account: mount.account, base: mountSpaceBase(account, mount), rootId: root.id, mount }
    return within(req, space, root, segments.slice(2), echo, slash)
  }
  const view = await openView(req, account)
  const root = await found(view.root(req.signal))
  if (root === null) throw new DavError(404)
  const space: Space = { view, account, base: accountSpaceBase(account), rootId: root.id, mount: null }
  return within(req, space, root, segments, echo, slash)
}

async function within(
  req: FilesRequest,
  space: Space,
  root: VisibleNode,
  segments: readonly string[],
  href: string,
  slash: boolean,
): Promise<Target> {
  const resolved = await space.view.resolve(root.id, segments, req.signal)
  const node = resolved.node
  if (resolved.rest.length === 0 && (node.type === 'directory' || !slash))
    return { type: 'node', space, node, href: node.type === 'directory' ? directoryHref(href) : href }
  if (node.type === 'directory' && resolved.rest.length > 0 && isScratchName(resolved.rest[0] as string)) {
    const path = resolved.rest
    const found = req.scratch.find(scratchScope(req, space, node.id), path, req.now)
    return {
      type: 'scratch',
      space,
      parent: node,
      path,
      entry: slash && found?.directory === false ? null : found,
      href: slash ? directoryHref(href) : href,
    }
  }
  const last = segments.at(-1) as string
  const parent = resolved.rest.length === 1 && node.type === 'directory' ? node : null
  return { type: 'missing', space, parent, name: last, href: slash ? directoryHref(href) : href }
}

/** The href of a node of `space`: its ancestors' names below the space's root. Null when it is not in the space. */
export async function hrefIn(space: Space, id: FileNodeId, signal: Cancellable): Promise<string | null> {
  const chain = await space.view.ancestors(id, signal)
  const at = chain.findIndex((n) => n.id === space.rootId)
  if (at < 0) return null
  const below = chain.slice(at + 1)
  return below.reduce((href, n) => memberHref(href, n.name, n.type === 'directory'), space.base)
}
