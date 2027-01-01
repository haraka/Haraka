import { DescribedError, JmapError, type JmapClient } from '../jmap/client.ts'
import { CAPABILITY, type GetResponse, type Id, type Mailbox, type SetResponse } from '../jmap/types.ts'

/** RFC 9661 §2.1. */
export interface SieveScript {
  readonly id: Id
  readonly name: string | null
  readonly blobId: Id
  readonly isActive: boolean
}

/** The name the rule builder saves its script under. */
export const FILTERS_SCRIPT = 'webmail-filters'

const TYPE = 'application/sieve'

export function supportsFilters(client: JmapClient): boolean {
  return client.hasCapability(CAPABILITY.sieve)
}

export async function listScripts(client: JmapClient): Promise<SieveScript[]> {
  const res = await client.call<GetResponse<SieveScript>>('SieveScript/get', { ids: null })
  return [...res.list]
}

export async function scriptSource(client: JmapClient, script: SieveScript): Promise<string> {
  return (await client.download(script.blobId, `${script.name ?? script.id}.sieve`, TYPE)).text()
}

function failure(err: { type: string; description?: string }): JmapError {
  const Refusal = err.type === 'overQuota' ? DescribedError : JmapError
  return new Refusal(err.type, err.description ?? err.type)
}

/** Null when the server accepts the script, else its error text (with the line number, RFC 9661 §2.6). */
export async function validateScript(client: JmapClient, source: string): Promise<string | null> {
  const { blobId } = await client.upload(new Blob([source], { type: TYPE }))
  const res = await client.call<{ error: { type: string; description?: string } | null }>('SieveScript/validate', {
    blobId,
  })
  return res.error === null ? null : (res.error.description ?? res.error.type)
}

/**
 * Creates the script (no `id`) or replaces its content and name, and makes it the active one when asked. A refusal
 * (invalidSieve, alreadyExists, overQuota, tooLarge) is thrown as a JmapError with the server's description.
 */
export async function saveScript(
  client: JmapClient,
  script: { readonly id?: Id; readonly name: string; readonly source: string; readonly activate: boolean },
): Promise<Id> {
  const { blobId } = await client.upload(new Blob([script.source], { type: TYPE }))
  const value = { name: script.name, blobId }
  const res = await client.call<SetResponse<SieveScript>>('SieveScript/set', {
    ...(script.id === undefined ? { create: { s: value } } : { update: { [script.id]: value } }),
    ...(script.activate && { onSuccessActivateScript: script.id ?? '#s' }),
  })
  const err = script.id === undefined ? res.notCreated?.s : res.notUpdated?.[script.id]
  if (err) throw failure(err)
  return script.id ?? ((res.created as Record<Id, SieveScript>).s as SieveScript).id
}

/** Activates one script, or none with null (RFC 9661 §2.4). */
export async function activateScript(client: JmapClient, id: Id | null): Promise<void> {
  await client.call<SetResponse<SieveScript>>(
    'SieveScript/set',
    id === null ? { onSuccessDeactivateScript: true } : { onSuccessActivateScript: id },
  )
}

/** The active script cannot be destroyed (`sieveIsActive`); deactivate it first. */
export async function deleteScript(client: JmapClient, id: Id): Promise<void> {
  const res = await client.call<SetResponse<SieveScript>>('SieveScript/set', { destroy: [id] })
  const err = res.notDestroyed?.[id]
  if (err) throw failure(err)
}

const SNOOZED_NAME = 'Snoozed'

/** The folder paths a `fileinto` may not name: the snoozed folder, and the reserved name the server gives it. */
export const snoozedPaths = (mailboxes: readonly Mailbox[]): ReadonlySet<string> =>
  new Set([SNOOZED_NAME, ...mailboxes.filter((m) => m.role === 'snoozed').map((m) => mailboxPath(mailboxes, m.id))])

/** The folder path Sieve's fileinto names: the mailbox names from the top, joined with "/" (the store's separator). */
export function mailboxPath(mailboxes: readonly Mailbox[], id: Id): string {
  const byId = new Map(mailboxes.map((m) => [m.id, m]))
  const parts: string[] = []
  const seen = new Set<Id>()
  for (
    let m = byId.get(id);
    m !== undefined && !seen.has(m.id);
    m = m.parentId === null ? undefined : byId.get(m.parentId)
  ) {
    seen.add(m.id)
    parts.unshift(m.role === 'inbox' ? 'INBOX' : m.name)
  }
  return parts.join('/')
}
