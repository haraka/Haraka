import type { DirectoryBackend, Principal } from '@haraka/auth'
import type { Cancellable, MailboxId, PrincipalId } from 'haraka/core'
import { DEFAULT_NAMESPACES, placeOf, type SharedNamespaces } from 'haraka-suite/imap/namespace'
import { type MailView, type SharingService, StoreError } from 'haraka-suite/store'

/** Sieve names other accounts' mailboxes as IMAP shows them (RFC 5228 §2.7.2), with IMAP's delimiter. */
const DELIMITER = '/'

/** Another account's mailbox a script may file into: the view is the script owner's and must be closed. */
export interface PostTarget {
  readonly view: MailView
  readonly mailbox: MailboxId
  readonly owner: Principal
}

/**
 * Sieve `fileinto "Other Users/<owner>/<folder>"` and `"Shared Folders/<account>/<folder>"`: the target when
 * the script owner holds `p` there (`MailView.postTarget`); `personal` for a name in the owner's own namespace; null
 * when the account or mailbox is unknown or the right is missing, which keeps the message (RFC 5228 §4.1).
 */
export interface SharedFolders {
  target(principal: PrincipalId, name: string, signal?: Cancellable): Promise<PostTarget | 'personal' | null>
}

export function sharedFolders(opts: {
  readonly sharing: SharingService
  readonly directory: DirectoryBackend
  readonly namespaces?: SharedNamespaces
}): SharedFolders {
  const ns = opts.namespaces ?? DEFAULT_NAMESPACES
  return {
    async target(principal, name, signal) {
      const place = placeOf(name, DELIMITER, ns)
      if (place.namespace === 'personal') return 'personal'
      if (place.owner === null || place.path === '') return null
      const owner = await opts.directory.lookup(place.owner, signal)
      if (owner?.account == null || (owner.kind === 'shared') !== (place.namespace === 'shared')) return null
      let view: MailView
      try {
        view = await opts.sharing.openMail(await opts.sharing.actor(principal, signal), owner.account, signal)
      } catch (err) {
        if (err instanceof StoreError && err.code === 'STORE_NO_MAILBOX') return null
        throw err
      }
      const path = /^inbox$/i.test(place.path) ? 'INBOX' : place.path
      const mailbox = await view.postTarget(path, signal)
      if (mailbox !== null) return { view, mailbox, owner }
      await view.close()
      return null
    },
  }
}
