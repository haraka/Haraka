import { createContext } from 'preact'
import { useContext, useEffect, useRef, useState } from 'preact/hooks'
import type { AuthClient } from '../../src/webmail/auth.ts'
import type { RuntimeConfig } from '../../src/webmail/runtime-config.ts'
import type { Draft } from '../../src/webmail/compose.ts'
import type { Sanitiser } from '../../src/webmail/sanitise.ts'
import type { Command } from '../../src/webmail/keys.ts'
import type { CalendarModel } from '../../src/webmail/state/calendar.ts'
import type { ContactsModel } from '../../src/webmail/state/contacts.ts'
import type { MailModel } from '../../src/webmail/state/mail.ts'
import type { SharingModel } from '../../src/webmail/state/sharing.ts'
import type { SmimeModel } from '../../src/webmail/state/smime.ts'
import type { Id } from '../../src/webmail/jmap/types.ts'
import type { Store } from '../../src/webmail/state/store.ts'

/** Re-renders when the selected slice changes (by `Object.is`). */
export function useStore<S extends object, T>(store: Store<S>, select: (s: S) => T): T {
  const [, force] = useState(0)
  const selectRef = useRef(select)
  selectRef.current = select
  const value = select(store.get())
  const valueRef = useRef(value)
  valueRef.current = value
  useEffect(
    () =>
      store.subscribe(() => {
        if (!Object.is(selectRef.current(store.get()), valueRef.current)) force((n) => n + 1)
      }),
    [store],
  )
  return value
}

export interface AppContext {
  /** The models of the account on screen: the user's own, or a shared one (`account`). */
  readonly model: MailModel
  readonly calendar: CalendarModel
  readonly contacts: ContactsModel
  /** The account on screen when it is not the user's own. */
  readonly account: Id | null
  /** The user's own mail model: identities, compose, notices. */
  readonly own: MailModel
  readonly sharing: SharingModel
  /** S/MIME, when `webmail.ini [smime] enabled`. */
  readonly smime: SmimeModel | null
  /** The current screen's handler for its own commands (calendar, contacts); true when it handled one. */
  readonly screenKeys: { current: ((command: Command) => boolean) | null }
  readonly auth: AuthClient
  readonly config: RuntimeConfig
  readonly sanitise: Sanitiser
  compose(draft: Draft, savedId?: string | null): void
  /** Opens a saved draft in compose (Fastmail opens drafts for editing, not reading). */
  editDraft(emailId: string): Promise<void>
  navigate(hash: string): void
  /** The reading pane beside the list (else a conversation opens in place of the list). */
  readonly pane: boolean
  setPane(on: boolean): void
}

export const Ctx = createContext<AppContext | null>(null)

export function useApp(): AppContext {
  const ctx = useContext(Ctx)
  if (ctx === null) throw new Error('no app context')
  return ctx
}

/** Downloads a blob through the JMAP client (credentials and CSRF stay in the client) and saves it. */
export async function saveBlob(model: MailModel, blobId: string, name: string, type: string): Promise<void> {
  const blob = await model.client.download(blobId, name, type)
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.rel = 'noopener'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
