import { createContext } from 'preact'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { saveFile } from '../shared/save-file.ts'
import type { AuthClient } from '../../src/webmail/auth.ts'
import type { RuntimeConfig } from '../../src/webmail/runtime-config.ts'
import type { Draft } from '../../src/webmail/compose.ts'
import type { Sanitiser } from '../../src/webmail/sanitise.ts'
import type { Command } from '../../src/webmail/keys.ts'
import type { CalendarModel } from '../../src/webmail/state/calendar.ts'
import type { ContactsModel } from '../../src/webmail/state/contacts.ts'
import type { FilesModel } from '../../src/webmail/state/files.ts'
import type { UploadQueue } from '../../src/webmail/state/uploads.ts'
import type { RemoteImagesModel } from '../../src/webmail/state/images.ts'
import type { LabelsModel } from '../../src/webmail/state/labels.ts'
import type { MailModel } from '../../src/webmail/state/mail.ts'
import type { MaskedModel } from '../../src/webmail/state/masked.ts'
import type { BookingModel } from '../../src/webmail/state/booking.ts'
import type { SharingModel } from '../../src/webmail/state/sharing.ts'
import type { SmimeModel } from '../../src/webmail/state/smime.ts'
import type { Id } from '../../src/webmail/jmap/types.ts'
import type { Store } from '../../src/webmail/state/store.ts'
import type { SwipeNav } from './swipe-nav.ts'

/** Re-renders when the selected slice changes (by `Object.is`). */
export function useStore<S extends object, T>(store: Store<S>, select: (s: S) => T): T {
  const [, force] = useState(0)
  const selectRef = useRef(select)
  selectRef.current = select
  const value = select(store.get())
  const valueRef = useRef(value)
  valueRef.current = value
  // A layout effect: a passive one subscribes only after the first paint, and a keystroke before it (its input
  // event changes the store) would re-render a child from the stale value and erase what was typed.
  useLayoutEffect(() => {
    const refresh = (): void => {
      if (!Object.is(selectRef.current(store.get()), valueRef.current)) force((n) => n + 1)
    }
    refresh()
    return store.subscribe(refresh)
  }, [store])
  return value
}

/** A phone's width: the screens stack, and a conversation takes the whole screen. */
export const PHONE = '(max-width: 700px)'

/** Whether the media query matches, live. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const list = matchMedia(query)
    const update = (): void => setMatches(list.matches)
    update()
    list.addEventListener('change', update)
    return () => list.removeEventListener('change', update)
  }, [query])
  return matches
}

export interface AppContext {
  /** The models of the account on screen: the user's own, or a shared one (`account`). */
  readonly model: MailModel
  readonly calendar: CalendarModel
  readonly contacts: ContactsModel
  /** The files of the account on screen. */
  readonly files: FilesModel
  /** Uploads of every account; they go on when the user leaves Files. */
  readonly uploads: UploadQueue
  /** The account on screen when it is not the user's own. */
  readonly account: Id | null
  /** The user's own mail model: identities, compose, notices. */
  readonly own: MailModel
  /** The mail model of a shared account, the one its screen shows. */
  mailOf(accountId: Id): MailModel
  /** The files of a shared account, the ones its screen shows. */
  filesOf(accountId: Id): FilesModel
  readonly sharing: SharingModel
  /** The user's webmail settings and remote-image lookups, whichever account is on screen. */
  readonly images: RemoteImagesModel
  /** The user's labels: their definitions and applying them to the messages of the own account. */
  readonly labels: LabelsModel
  /** The user's masked addresses. */
  readonly masked: MaskedModel
  /** The user's booking pages, loaded when their settings open. */
  readonly booking: BookingModel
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
  /** Swipes between the screens of a phone. */
  readonly swipe: SwipeNav
}

export const Ctx = createContext<AppContext | null>(null)

export function useApp(): AppContext {
  const ctx = useContext(Ctx)
  if (ctx === null) throw new Error('no app context')
  return ctx
}

/** The files of the account the route is in: the sidebar and top bar sit outside the screen's context. */
export function useShownFiles(account: Id | undefined): FilesModel {
  const { files, filesOf } = useApp()
  return account === undefined ? files : filesOf(account)
}

/** While an open message, contact or file covers its list, a right swipe calls `back` (null: none is open). */
export function useSwipeBack(back: (() => void) | null): void {
  const { swipe } = useApp()
  const latest = useRef(back)
  latest.current = back
  const open = back !== null
  // a layout effect: the screen is on screen the moment the handler is there
  useLayoutEffect(() => {
    if (!open) return
    swipe.back = () => latest.current?.()
    return () => {
      swipe.back = null
    }
  }, [swipe, open])
}

/** Downloads a blob through the JMAP client (credentials and CSRF stay in the client) and saves it. */
export async function saveBlob(model: MailModel, blobId: string, name: string, type: string): Promise<void> {
  saveFile(await model.client.download(blobId, name, type), name)
}
