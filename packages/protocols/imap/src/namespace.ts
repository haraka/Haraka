import type { NamespaceDesc } from './responses.ts'

/**
 * RFC 2342 namespaces for sharing (docs/reference/sharing.md §5.1): the actor's own mailboxes at the root, other users'
 * under `<other>/<owner login>/`, shared accounts' under `<shared>/<account name>/`. The prefixes come from
 * `imap.ini [namespace]`; a personal mailbox may not be created under either.
 */
export interface SharedNamespaces {
  readonly other: string
  readonly shared: string
}

export const DEFAULT_NAMESPACES: SharedNamespaces = { other: 'Other Users', shared: 'Shared Folders' }

/**
 * Where a mailbox name points. `owner` null is the namespace root itself; `path` '' is an owner's root. Both are
 * `\Noselect` placeholders in LIST.
 */
export type MailboxPlace =
  | { readonly namespace: 'personal'; readonly path: string }
  | { readonly namespace: 'other' | 'shared'; readonly owner: string | null; readonly path: string }

/** Prefixes are matched case-sensitively; only INBOX is case-insensitive (RFC 9051 §5.1). */
export function placeOf(name: string, delimiter: string, ns: SharedNamespaces): MailboxPlace {
  for (const namespace of ['other', 'shared'] as const) {
    const prefix = ns[namespace]
    if (name === prefix) return { namespace, owner: null, path: '' }
    if (!name.startsWith(prefix + delimiter)) continue
    const rest = name.slice(prefix.length + delimiter.length)
    const cut = rest.indexOf(delimiter)
    return cut < 0
      ? { namespace, owner: rest, path: '' }
      : { namespace, owner: rest.slice(0, cut), path: rest.slice(cut + delimiter.length) }
  }
  return { namespace: 'personal', path: name }
}

export function nameOf(place: MailboxPlace, delimiter: string, ns: SharedNamespaces): string {
  if (place.namespace === 'personal') return place.path
  const parts = [ns[place.namespace], place.owner, place.path].filter((p) => p !== null && p !== '')
  return parts.join(delimiter)
}

/** The NAMESPACE response (RFC 2342 §5). */
export function namespaceResponse(
  delimiter: string,
  ns: SharedNamespaces,
): {
  readonly personal: readonly NamespaceDesc[]
  readonly other: readonly NamespaceDesc[]
  readonly shared: readonly NamespaceDesc[]
} {
  return {
    personal: [{ prefix: '', delimiter }],
    other: [{ prefix: ns.other + delimiter, delimiter }],
    shared: [{ prefix: ns.shared + delimiter, delimiter }],
  }
}
