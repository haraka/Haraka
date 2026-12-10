import type { Args } from '../args.ts'
import { JmapAccount } from '../account.ts'
import type { MethodContext, MethodSpec } from '../dispatch.ts'
import { invalidProperties, SetError } from '../errors.ts'
import { objectChanges, visible } from '../objects.ts'
import { CAP } from '../protocol.ts'
import { type AccountResolver, applyPatch, checkState, getArgs, pick, SetResult, setArgs } from '../standard.ts'

export const VACATION_PROPERTIES = ['id', 'isEnabled', 'fromDate', 'toDate', 'subject', 'textBody', 'htmlBody']

/**
 * RFC 8621 §8. The object lives in account metadata at `/private/vendor/haraka/jmap/vacationresponse/singleton`;
 * the delivery step (Sieve vacation, s-sieve) reads it from there to send the replies.
 */
export const VACATION_DEFAULT = {
  id: 'singleton',
  isEnabled: false,
  fromDate: null,
  toDate: null,
  subject: null,
  textBody: null,
  htmlBody: null,
}

function validate(o: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const bad: string[] = []
  if (typeof o.isEnabled !== 'boolean') bad.push('isEnabled')
  for (const p of ['fromDate', 'toDate'])
    if (o[p] !== null && (typeof o[p] !== 'string' || Number.isNaN(Date.parse(o[p] as string)))) bad.push(p)
  for (const p of ['subject', 'textBody', 'htmlBody']) if (o[p] !== null && typeof o[p] !== 'string') bad.push(p)
  for (const p of Object.keys(o)) if (!VACATION_PROPERTIES.includes(p)) bad.push(p)
  if (bad.length) throw invalidProperties(bad)
  const { id: _id, ...rest } = o
  return rest
}

export function vacationMethods(resolve: AccountResolver): [string, MethodSpec][] {
  async function get(args: Args, ctx: MethodContext) {
    const { account, ids, properties } = await getArgs(args, ctx, resolve, {
      allowAll: true,
      properties: VACATION_PROPERTIES,
    })
    const all = await account.objects('VacationResponse', ctx.signal)
    const stored = all.get('singleton')
    const current = stored && !stored.destroyed ? { ...VACATION_DEFAULT, ...visible(stored) } : VACATION_DEFAULT
    const wantsIt = ids === null || ids.includes('singleton')
    return {
      accountId: account.id,
      state: JmapAccount.state(all),
      list: wantsIt ? [pick(current, properties)] : [],
      notFound: (ids ?? []).filter((id) => id !== 'singleton'),
    }
  }

  async function set(args: Args, ctx: MethodContext) {
    const { account, ifInState, create, update, destroy } = await setArgs(args, ctx, resolve)
    const oldState = JmapAccount.state(await account.objects('VacationResponse', ctx.signal))
    checkState(ifInState, oldState)
    const result = new SetResult()
    for (const cid of Object.keys(create)) result.notCreated[cid] = new SetError('singleton').toJSON()
    for (const id of destroy) result.notDestroyed[id] = new SetError('singleton').toJSON()
    await account.updateObjects(
      'VacationResponse',
      async (live) => {
        const out = new Map<string, Record<string, unknown> | null>()
        for (const [id, patch] of Object.entries(update))
          await result.each('update', id, ctx, async () => {
            if (id !== 'singleton') throw new SetError('notFound')
            const stored = live.get('singleton')
            const current = stored ? { ...VACATION_DEFAULT, ...visible(stored) } : VACATION_DEFAULT
            out.set('singleton', validate(applyPatch(current, patch)))
            result.updated[id] = null
          })
        return out
      },
      ctx.signal,
    )
    const newState = JmapAccount.state(await account.objects('VacationResponse', ctx.signal))
    return result.toJSON(account.id, oldState, newState)
  }

  return [
    ['VacationResponse/get', { capability: CAP.vacation, handler: get }],
    ['VacationResponse/set', { capability: CAP.vacation, handler: set }],
    [
      'VacationResponse/changes',
      {
        capability: CAP.vacation,
        // the singleton always exists, so its first write is an update
        handler: async (args, ctx) => {
          const r = await objectChanges('VacationResponse', resolve)(args, ctx)
          return { ...r, created: [], updated: [...r.created, ...r.updated] }
        },
      },
    ],
  ]
}
