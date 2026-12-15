import type { CollectionKind } from '#groupware'
import type { Actor, SharingService } from '#store'
import type { DavRequest, Mount } from './resource.ts'

/** Reserved in the user's own homes: a collection of that name would hide a mount. */
export const MOUNT_PREFIX = 'shared-'

/** The URL segment of a mount: `shared-<owner login>-<collection name>` (docs/reference/sharing.md §5.3). */
export const mountName = (owner: string, collection: string): string => `${MOUNT_PREFIX}${owner}-${collection}`

/**
 * The collections of `kind` shared with the user and subscribed by it, as mounts in its own home: Apple clients and
 * DAVx⁵ only read the user's own home. A share the user cannot open any more is left out.
 */
export async function mountsOf(
  req: DavRequest,
  sharing: SharingService,
  actor: () => Promise<Actor>,
  kind: CollectionKind,
): Promise<readonly Mount[]> {
  const out: Mount[] = []
  for (const a of await sharing.accounts(await actor(), req.signal)) {
    if (a.namespace === 'personal' || !a.kinds.includes(kind)) continue
    const view = await req.store(a.account).catch(() => null)
    for (const c of view ? await view.collections(kind, req.signal) : [])
      if (c.isSubscribed && c.role !== 'inbox')
        out.push({ name: mountName(a.owner.name, c.name), account: a.account, owner: a.owner.name, collection: c })
  }
  return out
}
