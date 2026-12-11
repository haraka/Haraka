import { createHash } from 'node:crypto'
import { type Args, str } from '../args.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { MethodError, SetError } from '../errors.ts'
import type { JmapPrincipal } from '../protocol.ts'
import { type AccountResolver, changesArgs, checkState, getArgs, pick, SetResult, setArgs } from '../standard.ts'
import { CALENDARS, myAddresses } from './events.ts'

const PROPERTIES = ['id', 'name', 'calendarAddress', 'isDefault']

/**
 * draft-35 §3: one ParticipantIdentity per address the directory gives the user, the first the default. They are
 * configured out of band, so `/set` refuses every change (§3.3).
 */
export function participantIdentities(p: JmapPrincipal): Record<string, unknown>[] {
  return myAddresses(p).map((calendarAddress, i) => ({
    id: createHash('sha256').update(calendarAddress).digest('base64url').slice(0, 16),
    name: p.name,
    calendarAddress,
    isDefault: i === 0,
  }))
}

const stateOf = (list: readonly Record<string, unknown>[]) =>
  `p${createHash('sha256').update(JSON.stringify(list)).digest('base64url').slice(0, 16)}`

export function identityMethods(resolve: AccountResolver): [string, MethodSpec][] {
  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, { allowAll: true, properties: PROPERTIES })
    const all = participantIdentities(ctx.principal)
    const byId = new Map(all.map((x) => [x.id as string, x]))
    const list: Record<string, unknown>[] = []
    const notFound: string[] = []
    for (const id of ids ?? byId.keys()) {
      const x = byId.get(id)
      if (x) list.push(pick(x, properties))
      else notFound.push(id)
    }
    return { accountId: account.id, state: stateOf(all), list, notFound }
  }

  /** The set changes only with the directory; an old state cannot be replayed. */
  async function changes(args: Args, ctx: MethodContext) {
    const { account } = await changesArgs(args, ctx, resolve)
    const state = stateOf(participantIdentities(ctx.principal))
    if (str(args, 'sinceState') !== state) throw new MethodError('cannotCalculateChanges')
    return {
      accountId: account.id,
      oldState: state,
      newState: state,
      hasMoreChanges: false,
      created: [],
      updated: [],
      destroyed: [],
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const state = stateOf(participantIdentities(ctx.principal))
    checkState(ifInState, state)
    const result = new SetResult()
    const refuse = async () => {
      throw new SetError('forbidden', 'participant identities come from the directory')
    }
    for (const cid of Object.keys(create)) await result.each('create', cid, ctx, refuse)
    for (const id of Object.keys(update)) await result.each('update', id, ctx, refuse)
    for (const id of destroy) await result.each('destroy', id, ctx, refuse)
    return result.toJSON(account.id, state, state)
  }

  return [
    ['ParticipantIdentity/get', { capability: CALENDARS, handler: get }],
    ['ParticipantIdentity/changes', { capability: CALENDARS, handler: changes }],
    ['ParticipantIdentity/set', { capability: CALENDARS, handler: set }],
  ]
}
