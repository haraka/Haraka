import type { FilesChange, FilesToken } from '#files'
import { ROOT_ID } from '#files'
import type { FilesView } from '#store'
import type { Cancellable } from 'haraka/core'
import type { Args } from '../args.ts'
import type { MethodContext } from '../dispatch.ts'
import { MethodError } from '../errors.ts'
import { type AccountResolver, changesArgs } from '../standard.ts'
import { asMethod } from './errors.ts'
import { filesState, parseFilesState } from './state.ts'

/** Rows read for one answer: whole commits are cut from them. */
const WINDOW = 10_000

export interface NodeChanges {
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: string[]
  readonly updated: string[]
  readonly destroyed: string[]
}

interface Commit {
  readonly token: FilesToken
  readonly puts: Set<string>
  readonly removes: Set<string>
  readonly acl: Set<string>
}

const cannot = (message: string) => new MethodError('cannotCalculateChanges', message)

/**
 * RFC 8620 §5.2 over the account's change log as `view` shows it to its user. A commit that created a node and
 * removed it again is in no list. A sharee with an ACL change in the window gets `cannotCalculateChanges`: the nodes
 * whose rights changed are the whole subtree.
 */
export async function nodeChanges(
  view: FilesView,
  sinceState: string,
  maxChanges: number | null,
  signal?: Cancellable,
): Promise<NodeChanges> {
  const since = parseFilesState(sinceState)
  if (since === null) throw cannot('unknown state')
  const current = await view.token(signal)
  if (since > current) throw cannot('state from the future')
  const limit = Math.min(WINDOW, (maxChanges ?? WINDOW) * 2 + 2)
  const read = await asMethod(() => view.changesSince({ account: true }, since, limit, signal))
  if (read.status === 'expired') throw cannot('the change log was trimmed')
  return reduceChanges(read, { since, sinceState, maxChanges, isOwner: view.isOwner })
}

/**
 * The lists of one read of the log: per node the last commit decides whether it exists, and a node created after
 * `since` is `created` (or in no list if it is gone again). Only whole commits are reported; a read that was cut
 * (`more`) drops its last commit, which may be partial.
 */
export function reduceChanges(
  read: { readonly changes: readonly FilesChange[]; readonly more: boolean; readonly token: FilesToken },
  from: {
    readonly since: FilesToken
    readonly sinceState: string
    readonly maxChanges: number | null
    readonly isOwner: boolean
  },
): NodeChanges {
  const { since, sinceState, maxChanges } = from
  const created = new Set<string>()
  const commits: Commit[] = []
  for (const row of read.changes) {
    const last = commits.at(-1)
    const commit =
      last && last.token === row.token
        ? last
        : (commits[
            commits.push({ token: row.token, puts: new Set(), removes: new Set(), acl: new Set() }) - 1
          ] as Commit)
    if (row.node === ROOT_ID) continue
    if (row.op === 'acl') commit.acl.add(row.node)
    else {
      ;(row.op === 'put' ? commit.puts : commit.removes).add(row.node)
      if (row.createdToken > since) created.add(row.node)
    }
  }
  if (read.more) commits.pop()
  const taken: Commit[] = []
  const touched = new Set<string>()
  let more = read.more
  for (const c of commits) {
    const next = new Set([...touched, ...c.puts, ...c.removes, ...c.acl])
    if (maxChanges !== null && next.size > maxChanges) {
      if (!taken.length) throw cannot('one commit changed more than maxChanges')
      more = true
      break
    }
    taken.push(c)
    for (const id of next) touched.add(id)
  }
  if (!taken.length && read.more) throw cannot('one commit changed more than the window')
  const alive = new Map<string, boolean>()
  for (const c of taken) {
    if (c.acl.size && !from.isOwner) throw cannot('rights changed')
    for (const id of c.acl) if (!alive.has(id)) alive.set(id, true)
    for (const id of c.removes) alive.set(id, false)
    for (const id of c.puts) alive.set(id, true)
  }
  const out = { created: [] as string[], updated: [] as string[], destroyed: [] as string[] }
  for (const [id, exists] of alive) {
    const isNew = created.has(id)
    if (exists) (isNew ? out.created : out.updated).push(id)
    else if (!isNew) out.destroyed.push(id)
  }
  const newToken = more ? (taken.at(-1) as Commit).token : read.token
  return { oldState: sinceState, newState: filesState(newToken), hasMoreChanges: more, ...out }
}

/** FileNode/changes (D22 §3.3). */
export function fileNodeChanges(resolve: AccountResolver) {
  return async (args: Args, ctx: MethodContext): Promise<Record<string, unknown>> => {
    const { account, maxChanges } = await changesArgs(args, ctx, resolve)
    const view = await account.files(ctx.signal)
    return { accountId: account.id, ...(await nodeChanges(view, args.sinceState as string, maxChanges, ctx.signal)) }
  }
}
