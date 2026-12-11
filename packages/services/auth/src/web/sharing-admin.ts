import type { AccountId, Grantee, PrincipalId } from 'haraka/core'
import type { AccountShare, SendRight, SharingService } from 'haraka-suite/store'
import { HttpError, json, noContent, readBody } from './http.ts'
import type { DirectoryRoute } from './admin.ts'

/** StoreError codes as admin API problems: an account the caller may not manage is 404, as a missing one. */
const STATUS: Readonly<Record<string, [number, string]>> = {
  STORE_NO_MAILBOX: [404, 'not-found'],
  STORE_NO_PERMISSION: [404, 'not-found'],
  STORE_CANNOT: [400, 'invalid-request'],
}

const KINDS = ['mailbox', 'calendar', 'addressbook'] as const
const SENDS: readonly (SendRight | null)[] = ['as', 'on-behalf', null]

function shareBody(body: Record<string, unknown>): Pick<AccountShare, 'rights' | 'send'> {
  const raw = (body.rights ?? {}) as Record<string, unknown>
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new HttpError(400, 'invalid-request', 'rights must be an object')
  const rights: Record<string, string> = {}
  for (const [kind, value] of Object.entries(raw)) {
    if (!(KINDS as readonly string[]).includes(kind) || typeof value !== 'string')
      throw new HttpError(
        400,
        'invalid-request',
        `rights.${kind} must be a rights string of mailbox, calendar or addressbook`,
      )
    rights[kind] = value
  }
  const send = (body.send ?? null) as SendRight | null
  if (!SENDS.includes(send)) throw new HttpError(400, 'invalid-request', 'send must be "as", "on-behalf" or null')
  return { rights, send }
}

/**
 * Account shares and sharing settings for owners and admins (docs/reference/sharing.md §7):
 * `GET accounts/:account/shares`, `PUT`/`DELETE accounts/:account/shares/:grantee`,
 * `GET`/`PUT accounts/:account/sharing-settings`. The grantee is a principal id, a login, an address, `$group` or
 * `anyone`. Owners manage their own account, tenant admins their tenant's, operators all; nobody gains data access.
 */
export function sharingRoutes(find: () => SharingService | undefined): DirectoryRoute[] {
  const service = () => {
    const sharing = find()
    if (!sharing) throw new HttpError(503, 'temporarily-unavailable', 'sharing needs the store service')
    return sharing
  }
  const call = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      const mapped = STATUS[(err as { code?: string }).code ?? '']
      if (mapped) throw new HttpError(mapped[0], mapped[1], (err as Error).message)
      throw err
    }
  }
  const grantee = async (sharing: SharingService, actor: Awaited<ReturnType<SharingService['actor']>>, text: string) =>
    (await sharing.granteeName(text as Grantee)) !== null
      ? (text as Grantee)
      : ((await sharing.resolveGrantee(actor, text)) ?? (text as PrincipalId))
  const route = (
    method: DirectoryRoute['method'],
    path: string,
    run: (ctx: Parameters<DirectoryRoute['run']>[0], sharing: SharingService) => Promise<Response>,
  ): DirectoryRoute => ({ method, path, scope: 'user', run: (ctx) => run(ctx, service()) })
  const actorOf = (ctx: Parameters<DirectoryRoute['run']>[0], sharing: SharingService) =>
    call(() => sharing.actor(ctx.caller.principal.id, ctx.signal))
  const account = (ctx: Parameters<DirectoryRoute['run']>[0]) => ctx.params.account as AccountId
  return [
    route('GET', 'accounts/:account/shares', async (ctx, sharing) => {
      const actor = await actorOf(ctx, sharing)
      const { shares, settings } = await call(() => sharing.accountShares(actor, account(ctx), ctx.signal))
      const items = []
      for (const s of shares) items.push({ ...s, name: await sharing.granteeName(s.grantee, ctx.signal) })
      return json({ items, settings })
    }),
    route('PUT', 'accounts/:account/shares/:grantee', async (ctx, sharing) => {
      const actor = await actorOf(ctx, sharing)
      const share = {
        grantee: await grantee(sharing, actor, ctx.params.grantee as string),
        ...shareBody(await readBody(ctx.request)),
      }
      await call(() => sharing.setAccountShare(actor, account(ctx), share, ctx.signal))
      const saved = (await call(() => sharing.accountShares(actor, account(ctx), ctx.signal))).shares
      return json(saved.find((s) => s.grantee === share.grantee) ?? { ...share, rights: {} })
    }),
    route('DELETE', 'accounts/:account/shares/:grantee', async (ctx, sharing) => {
      const actor = await actorOf(ctx, sharing)
      const who = await grantee(sharing, actor, ctx.params.grantee as string)
      await call(() => sharing.setAccountShare(actor, account(ctx), { grantee: who, remove: true }, ctx.signal))
      return noContent()
    }),
    route('GET', 'accounts/:account/sharing-settings', async (ctx, sharing) => {
      const actor = await actorOf(ctx, sharing)
      return json((await call(() => sharing.accountShares(actor, account(ctx), ctx.signal))).settings)
    }),
    route('PUT', 'accounts/:account/sharing-settings', async (ctx, sharing) => {
      const actor = await actorOf(ctx, sharing)
      const seen = (await readBody(ctx.request)).seen
      if (seen !== 'per-user' && seen !== 'shared')
        throw new HttpError(400, 'invalid-request', 'seen must be "per-user" or "shared"')
      await call(() => sharing.setAccountSettings(actor, account(ctx), { seen }, ctx.signal))
      return json({ seen })
    }),
  ]
}
