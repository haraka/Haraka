import type { JSX } from 'preact'
import { addressKey } from 'haraka/idna/display'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { AuthClient } from '../../src/webmail/auth.ts'
import { inboxUnread as inboxUnreadEmails } from '../../src/webmail/badge.ts'
import { compose as composeText } from '../../src/webmail/compose.i18n.ts'
import { type Draft, draftFromEmail, emptyDraft, recipients, richDraft } from '../../src/webmail/compose.ts'
import type { RuntimeConfig } from '../../src/webmail/runtime-config.ts'
import { type Command, KeyMap } from '../../src/webmail/keys.ts'
import type { CalendarAlert } from '../../src/webmail/cal/types.ts'
import { formatRoute, parseRoute, type Route } from '../../src/webmail/routes.ts'
import { CalendarModel } from '../../src/webmail/state/calendar.ts'
import { ContactsModel } from '../../src/webmail/state/contacts.ts'
import { FilesModel } from '../../src/webmail/state/files.ts'
import { UploadQueue } from '../../src/webmail/state/uploads.ts'
import { RemoteImagesModel } from '../../src/webmail/state/images.ts'
import { LabelsModel } from '../../src/webmail/state/labels.ts'
import { useAccountLanguage, useLocale, useT } from './i18n.tsx'
import { MaskedModel } from '../../src/webmail/state/masked.ts'
import { BookingModel } from '../../src/webmail/state/booking.ts'
import { ComposeController } from '../../src/webmail/state/compose.ts'
import { type ComposeWindow, ComposeWindows, dockCapacity } from '../../src/webmail/state/compose-windows.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { PendingSends } from '../../src/webmail/state/pending-sends.ts'
import { ownerLabel, SharingModel } from '../../src/webmail/state/sharing.ts'
import { SmimeModel } from '../../src/webmail/state/smime.ts'
import { PUSH_PING } from '../../src/webmail/jmap/client.ts'
import type { Id } from '../../src/webmail/jmap/types.ts'
import { appearance, useAccountAppearance } from './appearance.ts'
import { appBadge } from './app-badge.ts'
import { tabBadge } from './browser-tab.ts'
import { cleanSignature, sanitise } from './html-clean.ts'
import { indexedDbStorage } from './smime-db.ts'
import { sealWithUnlock, UnlockHost } from './smime.tsx'
import { CalendarAlerts } from './calendar-alerts.tsx'
import { CalendarScreen } from './calendar.tsx'
import { ComposePane, type DockProps } from './compose.tsx'
import { ComposeDock } from './compose-dock.tsx'
import { ContactsScreen } from './contacts.tsx'
import { AskHost, HelpDialog, MoveDialog, ToastView } from './dialogs.tsx'
import { Palette } from './palette.tsx'
import { FilesScreen } from './files.tsx'
import { type AppContext, Ctx, useStore } from './hooks.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { byRole } from '../../src/webmail/state/mailboxes.ts'
import { openLabelPicker } from './labels.tsx'
import { MessageList } from './list.tsx'
import { type ReplyMode, replyTo, responseDraft } from './mail-menus.tsx'
import { MenuHost } from './menu.tsx'
import { PendingSendToasts } from './pending-sends.tsx'
import { refreshPush } from './notifications.tsx'
import { onReturn, pageVisible } from './page-return.ts'
import { Reader, Toolbar } from './reader.tsx'
import { ScheduledView } from './scheduled.tsx'
import { openSnooze, SnoozeHost } from './snooze.tsx'
import { Settings } from './settings.tsx'
import { UploadTray } from './upload-tray.tsx'
import { ShareHost } from './sharing.tsx'
import { Rail, sectionOf, TopBar } from './shell.tsx'
import { shell } from './shell.i18n.ts'
import { Sidebar } from './sidebar.tsx'
import { PHONE, SwipeNav } from './swipe-nav.ts'
import { inboxOnScreen, tabCount, viewingInbox } from './tab-badge.ts'
import { composeMode, composeWindow, firstDayOfWeek, setSidebarHidden, sidebarHidden } from './theme.ts'

/** The class of `.app` for each reading pane: `off` shows a conversation in place of the list. */
const PANE_CLASS = { off: ' mail-full', right: '', bottom: ' mail-bottom' } as const

/** Commands every screen understands; the rest belong to the screen's own key mode. */
const GLOBAL_COMMANDS: readonly Command[] = [
  'help',
  'palette',
  'search',
  'goInbox',
  'goDrafts',
  'goSent',
  'goArchive',
  'goTrash',
  'goCalendar',
  'goContacts',
  'goFiles',
]

const inField = (t: EventTarget | null): boolean =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))

export function App({
  model,
  auth,
  config,
  onSignOut,
}: {
  model: MailModel
  auth: AuthClient
  config: RuntimeConfig
  onSignOut: () => void
}): JSX.Element {
  const t = useT(shell)
  const locale = useLocale()
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash))
  const windows = useMemo(() => new ComposeWindows(), [])
  const { items: composes } = useStore(windows.store, (s) => s)
  const fullCompose = composes.find((w) => w.mode === 'full')
  const [dialog, setDialog] = useState<'help' | 'move' | 'palette' | null>(null)
  // a palette command runs once the palette is gone: the dialog would take back a focus it set
  const afterPalette = useRef<(() => unknown) | null>(null)
  useEffect(() => {
    if (dialog !== null || afterPalette.current === null) return
    const run = afterPalette.current
    afterPalette.current = null
    Promise.resolve(run()).catch(() => {})
  }, [dialog])
  const [navOpen, setNavOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(sidebarHidden)
  const pane = useStore(appearance, (a) => a.pane)
  // The drawer owns a history entry while it is open, so the system Back closes it instead of leaving the app.
  const drawerEntry = useRef(false)
  const openFolders = useCallback(() => {
    setNavOpen(true)
    if (drawerEntry.current) return
    drawerEntry.current = true
    history.pushState({ drawer: true }, '')
  }, [])
  const closeFolders = useCallback(() => {
    setNavOpen(false)
    if (!drawerEntry.current) return
    drawerEntry.current = false
    history.back()
  }, [])
  useEffect(() => {
    const onPop = (): void => {
      if (!drawerEntry.current) return
      drawerEntry.current = false
      setNavOpen(false)
    }
    addEventListener('popstate', onPop)
    return () => removeEventListener('popstate', onPop)
  }, [])
  const status = useStore(model.store, (s) => s.status)
  const screen = useRef({ drawer: navOpen, composing: fullCompose !== undefined })
  screen.current = { drawer: navOpen, composing: fullCompose !== undefined }
  const swipe = useMemo(
    () => new SwipeNav({ screen: () => screen.current, openFolders, closeFolders }),
    [openFolders, closeFolders],
  )
  useEffect(() => swipe.attach(), [swipe])
  const search = useRef<HTMLInputElement>(null)
  const keys = useMemo(() => new KeyMap(), [])
  const calendar = useMemo(
    () => new CalendarModel(model.client, { notify: (m, e) => model.notify(m, e), firstDay: firstDayOfWeek() }),
    [model],
  )
  const contacts = useMemo(() => new ContactsModel(model.client), [model])
  const files = useMemo(() => new FilesModel(model.client, { notify: (m, e, u) => model.notify(m, e, u) }), [model])
  const sharing = useMemo(() => new SharingModel(model.client), [model])
  const images = useMemo(() => new RemoteImagesModel(model.client, () => model.mailbox('sent')?.id ?? null), [model])
  const labels = useMemo(() => new LabelsModel(images, model), [images, model])
  useAccountLanguage(images)
  const appearanceFailed = useCallback((message: string) => model.notify(message, true), [model])
  useAccountAppearance(images, appearanceFailed)
  const masked = useMemo(() => new MaskedModel(model.client, () => model.loadIdentities()), [model])
  const booking = useMemo(() => new BookingModel(model.client), [model])
  const smime = useMemo(
    () =>
      config.smime
        ? new SmimeModel({
            client: model.client,
            // read when first used, after the session has loaded
            storage: indexedDbStorage(() => model.client.session.username),
            roots: async () => {
              const res = await fetch('./smime-roots.pem')
              if (!res.ok) throw new Error(shell.t('error.smimeRoots', { status: String(res.status) }))
              return new Uint8Array(await res.arrayBuffer())
            },
            // a server without JMAP Contacts answers with an error, which means no certificates from contacts
            contacts: model.client,
          })
        : null,
    [model, config],
  )
  // models of other accounts (RFC 9670 §1.4), made when first shown
  const scoped = useMemo(() => new Map<Id, Scoped>(), [model])
  const scopedFor = useCallback(
    (accountId: Id): Scoped => {
      let s = scoped.get(accountId)
      if (s === undefined) {
        const client = model.client.forAccount(accountId)
        const owner = sharing.account(accountId)
        s = {
          mail: new MailModel(client, { visible: pageVisible }),
          calendar: new CalendarModel(client, { notify: (m, e) => model.notify(m, e), firstDay: firstDayOfWeek() }),
          contacts: new ContactsModel(client),
          files: new FilesModel(client, {
            notify: (m, e, u) => model.notify(m, e, u),
            rootName: owner === undefined ? shell.t('files.shared') : ownerLabel(owner),
          }),
        }
        scoped.set(accountId, s)
      }
      return s
    },
    [model, scoped, sharing],
  )
  const uploads = useMemo(() => {
    const filesOf = (accountId: Id): FilesModel =>
      accountId === model.client.accountId ? files : scopedFor(accountId).files
    return new UploadQueue({
      clientFor: (accountId) =>
        accountId === model.client.accountId ? model.client : model.client.forAccount(accountId),
      commit: (accountId, entries) => filesOf(accountId).commitUploads(entries),
      nameLimits: (accountId) => filesOf(accountId).limits,
    })
  }, [model, files, scopedFor])
  useEffect(() => () => uploads.close(), [uploads])
  const screenKeys = useMemo<AppContext['screenKeys']>(() => ({ current: null }), [])
  const reopen = useRef<(c: ComposeController) => void>(() => {})
  const pending = useMemo(() => new PendingSends({ reopen: (c) => reopen.current(c) }), [])

  // A link followed from the open drawer closes it and replaces its history entry: Back must not return to a closed drawer.
  const navigate = useCallback(
    (hash: string) => {
      if (location.hash === hash) {
        setRoute(parseRoute(hash))
        closeFolders()
      } else if (drawerEntry.current) {
        drawerEntry.current = false
        setNavOpen(false)
        history.replaceState(null, '', hash)
        setRoute(parseRoute(hash))
      } else location.hash = hash
    },
    [closeFolders],
  )

  /** Where the element that had the focus is when a docked window opens; closing the window gives the focus back. */
  const openers = useRef(new Map<number, Element | null>())
  const openWindow = useCallback(
    (c: ComposeController, openedFrom: string | null) => {
      const opener = document.activeElement
      const res = windows.open(c, composeWindow(), openedFrom)
      if (res.kind === 'full') {
        model.notify(composeText.t('dock.too-many'))
        return
      }
      if (res.kind === 'existing') return
      openers.current.set(res.window.id, opener)
      // Only the mail screens render the full pane.
      if (res.window.mode === 'full' && parseRoute(location.hash).kind !== 'mail')
        navigate(formatRoute({ kind: 'mail', mailboxId: model.state.view.mailboxId, search: '', thread: null }))
    },
    [windows, model, navigate],
  )

  const openCompose = useCallback(
    (draft: Draft, savedId: string | null = null) => {
      // A new message follows the remembered mode; a saved draft keeps its own.
      const start =
        savedId === null && draft.html === undefined && composeMode() === 'rich'
          ? richDraft(
              draft,
              model.state.identities.find((i) => i.id === (draft.identityId ?? model.state.identities[0]?.id)),
              cleanSignature,
            )
          : draft
      const c = new ComposeController(model, start, {
        savedId,
        cleanHtml: cleanSignature,
        undoSendMs: config.undoSendMs,
        announceSent: false,
        ...(smime === null
          ? {}
          : {
              seal: (raw: Uint8Array, d: Draft, identity: { email: string }) =>
                sealWithUnlock(smime, raw, {
                  from: identity.email,
                  recipients: recipients(d),
                  sign: d.smime?.sign === true,
                  encrypt: d.smime?.encrypt === true,
                }),
            }),
      })
      openWindow(c, savedId)
    },
    [model, config, smime, openWindow],
  )

  // The window closes at once; the toast of the pending send carries the undo window and any failure.
  const sendCompose = useCallback(
    (c: ComposeController) => {
      if (c.problem() !== null) {
        c.send().catch(() => {})
        return
      }
      windows.remove(c)
      pending.start(c)
    },
    [pending, windows],
  )

  /** A close while an attachment uploads would drop it without a word. */
  const closeWindow = useCallback(
    (w: ComposeWindow) => {
      if (w.mode !== 'full' && w.c.state.uploads > 0) model.notify(composeText.t('problem.uploading'))
      else windows.close(w.id)
    },
    [windows, model],
  )

  const editDraft = useCallback(
    async (emailId: string) => {
      await model.openThread(emailId)
      await model.threadReady()
      const email = model.emails.get(emailId)
      if (email?.keywords.$draft !== true || email.bodyValues === undefined) return
      const from = addressKey(email.from?.[0]?.email ?? '')
      const identity = model.state.identities.find((i) => addressKey(i.email) === from) ?? model.state.identities[0]
      openCompose({ ...draftFromEmail(email), identityId: identity?.id ?? null }, email.id)
    },
    [model, openCompose],
  )

  const ctx: AppContext = useMemo(
    () => ({
      model,
      calendar,
      contacts,
      files,
      uploads,
      account: null,
      own: model,
      mailOf: (accountId: Id) => scopedFor(accountId).mail,
      filesOf: (accountId: Id) => scopedFor(accountId).files,
      sharing,
      images,
      labels,
      masked,
      booking,
      smime,
      screenKeys,
      auth,
      config,
      sanitise,
      compose: openCompose,
      editDraft,
      navigate,
      swipe,
    }),
    [
      model,
      scopedFor,
      calendar,
      contacts,
      files,
      uploads,
      sharing,
      images,
      labels,
      masked,
      booking,
      smime,
      screenKeys,
      auth,
      config,
      openCompose,
      editDraft,
      navigate,
      swipe,
    ],
  )

  useEffect(() => {
    const onHash = (): void => setRoute(parseRoute(location.hash))
    addEventListener('hashchange', onHash)
    return () => removeEventListener('hashchange', onHash)
  }, [])

  // An app the server does not offer is a link to nowhere; mail is where an unknown hash lands too.
  useEffect(() => {
    if (status !== 'ready') return
    const offered = { calendar: calendar.available, contacts: contacts.available, files: files.available }
    if (route.kind !== 'calendar' && route.kind !== 'contacts' && route.kind !== 'files') return
    if (offered[route.kind]) return
    history.replaceState(null, '', '#/')
    setRoute(parseRoute('#/'))
  }, [status, route, calendar, contacts, files])

  // Start, then follow pushes until sign-out.
  useEffect(() => {
    const ac = new AbortController()
    let stopPush = (): void => {}
    model.start().then(() => {
      // needs the session: its VAPID key says whether this server has push at all
      if (!ac.signal.aborted) stopPush = refreshPush(model.client)
      sharing.load().catch((err) => model.notify(shell.t('error.shared', { error: errorText(err) }), true))
      images.load().catch((err) => model.notify(shell.t('error.settings', { error: errorText(err) }), true))
      masked.load().catch((err) => model.notify(shell.t('error.masked', { error: errorText(err) }), true))
      smime?.load().catch((err) => model.notify(shell.t('error.smime', { error: errorText(err) }), true))
      model.client
        .push(
          (c) => {
            model.applyChange(c)
            calendar.applyChange(c).catch(() => {})
            contacts.applyChange(c).catch(() => {})
            files.applyChange(c).catch(() => {})
            sharing
              .applyChange(c)
              .then(() => {
                // withdrawn access sends no change of its own for the files it covered: the notice is what tells
                if (c.changed[model.client.ownAccountId]?.ShareNotification === undefined) return
                for (const s of scoped.values()) s.files.resync().catch(() => {})
              })
              .catch(() => {})
            images.applyChange(c).catch(() => {})
            masked.applyChange(c).catch(() => {})
            booking.applyChange(c).catch(() => {})
            for (const s of scoped.values()) {
              // a shared account's mail is only followed once it has been opened (it may have no mail at all)
              if (started.has(s.mail)) s.mail.applyChange(c)
              s.calendar.applyChange(c).catch(() => {})
              s.contacts.applyChange(c).catch(() => {})
              s.files.applyChange(c).catch(() => {})
            }
          },
          ac.signal,
          {
            onOpen: () => {
              model.resync().catch(() => {})
              calendar.resync().catch(() => {})
              contacts.resync().catch(() => {})
              files.resync().catch(() => {})
              uploads.resume()
              sharing.load().catch(() => {})
              images.load().catch(() => {})
              masked.load().catch(() => {})
              for (const s of scoped.values()) {
                if (started.has(s.mail)) s.mail.resync().catch(() => {})
                s.calendar.resync().catch(() => {})
                s.contacts.resync().catch(() => {})
                s.files.resync().catch(() => {})
              }
            },
            onEvent: (event, data) => {
              if (event === 'calendarAlert') calendar.alert(data as CalendarAlert).catch(() => {})
            },
          },
        )
        .catch(() => {})
    })
    // back from the back-forward cache the connection is gone; back from a tab switch it may be, if a ping is overdue
    const stop = onReturn((fromCache) => model.client.wakePush(fromCache ? 0 : (PUSH_PING + 5) * 1000))
    return () => {
      ac.abort()
      stop()
      stopPush()
    }
  }, [model, calendar, contacts, files, uploads, sharing, images, masked, booking, smime, scoped])

  // Subscribing to a shared account brings it into the session, and with a send right its addresses.
  useEffect(() => {
    let listed = ''
    return sharing.store.subscribe(() => {
      const now = sharing.state.accounts
        .filter((a) => a.inSession)
        .map((a) => a.accountId)
        .join()
      if (now === listed) return
      listed = now
      model.loadIdentities().catch(() => {})
    })
  }, [sharing, model])

  // The route drives the view.
  useEffect(() => {
    if (status !== 'ready' || route.kind !== 'mail' || route.account !== undefined) return
    const s = model.state
    const mailboxId = route.search ? s.view.mailboxId : (route.mailboxId ?? model.mailbox('inbox')?.id ?? null)
    const run = async (): Promise<void> => {
      if (mailboxId !== s.view.mailboxId || route.search !== s.view.search)
        await model.setView({ mailboxId, search: route.search })
      if (route.thread === null) model.closeThread()
      else if (model.state.open === null || model.emails.get(route.thread)?.threadId !== model.state.open.threadId)
        await model.openThread(route.thread)
    }
    run().catch(() => {})
  }, [route, status, model])

  const view = useStore(model.store, (s) => s.view)
  const [visibility, setVisibility] = useState(() => document.visibilityState)
  useEffect(() => {
    const onVisibility = (): void => setVisibility(document.visibilityState)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])
  // The tab shows the Inbox's unread conversations while the Inbox is not on screen: another folder is open, or the
  // tab is hidden. `#/` opens on the Inbox, so none until the first view is set.
  const inboxUnread = useStore(model.store, (s) => byRole(s.mailboxes, 'inbox')?.unreadThreads ?? 0)
  const inboxId = useStore(model.store, (s) => byRole(s.mailboxes, 'inbox')?.id ?? null)
  const badge =
    status === 'ready' ? tabCount(inboxUnread, inboxOnScreen(viewingInbox(route, view, inboxId), visibility)) : null
  useEffect(() => {
    tabBadge.count(badge)
  }, [badge])
  // the title is text, so it follows the language too
  useEffect(() => {
    tabBadge.refresh()
  }, [locale])
  // Sign-out (unmount) clears it; as the cleanup of the effect above, it would restore the site icon before each new
  // count: a flicker.
  useEffect(() => () => tabBadge.count(null), [])
  // The app icon shows the Inbox's unread emails, whichever folder is open. A return to the page writes it again after
  // the folders are fresh: a push may have set another number while it was away.
  const inboxEmails = useStore(model.store, (s) => inboxUnreadEmails(s.mailboxes))
  useEffect(() => {
    appBadge.unread(inboxEmails)
  }, [inboxEmails])
  useEffect(
    () =>
      onReturn(() => {
        const open = [model, ...[...scoped.values()].map((s) => s.mail)].map((mail) => mail.markOpenRead())
        Promise.all(open)
          .then(() => model.loadMailboxes())
          .then(
            () => appBadge.again(),
            () => {},
          )
      }),
    [model, scoped],
  )
  // The model moves the open conversation by itself (j/k, after an archive); keep the address in step without a new
  // history entry, so a reload shows the same thread. This runs in the store change itself: an effect runs after
  // paint, and one that ran after a navigation (u) would write the old conversation back over it.
  useEffect(() => {
    let last = ''
    const sync = (): void => {
      const s = model.state
      const openRep = s.open === null ? null : s.cursor
      const key = JSON.stringify([s.status, openRep, s.view])
      if (key === last) return
      last = key
      const here = parseRoute(location.hash)
      if (s.status !== 'ready' || here.kind !== 'mail' || here.account !== undefined) return
      const hash = formatRoute({ kind: 'mail', mailboxId: s.view.mailboxId, search: s.view.search, thread: openRep })
      if (location.hash !== hash && (location.hash !== '' || openRep !== null)) history.replaceState(null, '', hash)
    }
    sync()
    return model.store.subscribe(sync)
  }, [model])

  const backToList = useCallback(() => {
    navigate(formatRoute({ kind: 'mail', mailboxId: view.mailboxId, search: view.search, thread: null }))
  }, [navigate, view])

  reopen.current = (c) => openWindow(c, null)

  const reply = useCallback(
    async (mode: ReplyMode) => {
      const s = model.state
      if (s.open === null) {
        if (s.cursor !== null) await replyTo(ctx, s.cursor, mode)
        return
      }
      const open = await model.threadReady()
      const last = (open?.emailIds ?? [])
        .map((id) => model.emails.get(id))
        .filter((e) => e !== undefined && !e.keywords.$draft)
        .at(-1)
      if (last === undefined || last.bodyValues === undefined) return
      openCompose(responseDraft(ctx, last, mode))
    },
    [model, openCompose, ctx],
  )

  // A layout effect, so the shortcuts work from the first paint.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (dialog !== null) {
        if (
          e.key === 'Escape' ||
          (dialog === 'palette' &&
            keys.command({
              key: e.key,
              ctrlKey: e.ctrlKey,
              metaKey: e.metaKey,
              altKey: e.altKey,
              shiftKey: e.shiftKey,
            }) === 'palette')
        ) {
          e.preventDefault()
          setDialog(null)
        }
        return
      }
      if (navOpen && e.key === 'Escape') {
        closeFolders()
        return
      }
      // a modal dialog (the Share dialog is one of its own) owns the keyboard: nothing behind it may act
      if (document.querySelector('dialog[open]') !== null) return
      // Enter and Space on a focused button or link press it
      if ((e.key === 'Enter' || e.key === ' ') && e.target instanceof Element && e.target.closest('button, a[href]'))
        return
      const mode =
        route.kind === 'calendar' || route.kind === 'contacts' || route.kind === 'files' ? route.kind : 'mail'
      const command = keys.command(
        {
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          inField: inField(e.target),
        },
        mode,
      )
      if (command === null) return
      // the rich editor's own Ctrl+K is its link shortcut
      if (command === 'palette' && e.target instanceof HTMLElement && e.target.isContentEditable) return
      // Esc and Ctrl+Enter act on the window the keyboard is in; the full pane owns them wherever they are pressed
      const inWindow = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-window]') : null
      const active = windows.window(Number(inWindow?.dataset.window)) ?? windows.full
      if (active !== undefined && (command === 'back' || command === 'send')) {
        e.preventDefault()
        if (command === 'back') closeWindow(active)
        else sendCompose(active.c)
        return
      }
      // in another account the mail commands would act on the user's own selection; Shift+C names the account's folder
      if (
        route.account !== undefined &&
        mode === 'mail' &&
        !GLOBAL_COMMANDS.includes(command) &&
        command !== 'markAllRead'
      )
        return
      if (mode !== 'mail') {
        if (screenKeys.current?.(command)) {
          e.preventDefault()
          return
        }
        if (!GLOBAL_COMMANDS.includes(command)) return
      }
      if (active !== undefined && !['undo', 'palette'].includes(command)) return
      const s = model.state
      const goto = (role: string): void => {
        const m = model.mailbox(role)
        if (m) navigate(`#/mailbox/${m.id}`)
      }
      const run: Record<string, () => unknown> = {
        next: () => model.moveCursor(1),
        prev: () => model.moveCursor(-1),
        open: () => {
          if (s.cursor !== null && s.open === null)
            navigate(
              formatRoute({ kind: 'mail', mailboxId: s.view.mailboxId, search: s.view.search, thread: s.cursor }),
            )
        },
        back: () => {
          if (s.open !== null) backToList()
          else if (s.selected.size) model.clearSelection()
          else if (document.activeElement === search.current) search.current?.blur()
        },
        reply: () => reply('reply'),
        replyAll: () => reply('all'),
        forward: () => reply('forward'),
        archive: () => model.archive(),
        delete: () => model.remove(),
        flag: () => model.toggleFlag(),
        markRead: () => model.setKeyword(model.targets(), '$seen', true),
        markUnread: () => model.setKeyword(model.targets(), '$seen', false),
        markAllRead: () => {
          const mail = route.account === undefined ? model : scopedFor(route.account).mail
          const { view, mailboxes } = mail.state
          const folder = mailboxes.find((m) => m.id === view.mailboxId)
          if (view.search === '' && folder !== undefined && folder.myRights?.maySetSeen !== false)
            return mail.markAllRead(folder.id)
        },
        spam: () => model.markSpam(),
        snooze: () => openSnooze(model),
        search: () => search.current?.focus(),
        compose: () => openCompose(emptyDraft(s.identities[0])),
        help: () => setDialog('help'),
        palette: () => setDialog('palette'),
        select: () => s.cursor !== null && model.select('toggle', s.cursor),
        selectAll: () => model.selectAll(),
        extendDown: () => model.extendSelection(1),
        extendUp: () => model.extendSelection(-1),
        move: () => model.targets().length && setDialog('move'),
        label: () => openLabelPicker(ctx),
        // an undo toast on screen is the newest action; with none, a send still in its window comes before an old one
        undo: async () => {
          if (model.state.toast?.undo === undefined && (await pending.undoLatest())) return
          return model.undo()
        },
        goInbox: () => goto('inbox'),
        goDrafts: () => goto('drafts'),
        goSent: () => goto('sent'),
        goArchive: () => goto('archive'),
        goTrash: () => goto('trash'),
        goCalendar: () => calendar.available && navigate('#/calendar'),
        goContacts: () => contacts.available && navigate('#/contacts'),
        goFiles: () => files.available && navigate('#/files'),
      }
      e.preventDefault()
      Promise.resolve(run[command]?.()).catch(() => {})
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [
    dialog,
    navOpen,
    closeFolders,
    windows,
    closeWindow,
    keys,
    model,
    navigate,
    reply,
    openCompose,
    sendCompose,
    pending,
    backToList,
    route,
    screenKeys,
    calendar,
    files,
    scopedFor,
    ctx,
  ])

  useEffect(() => {
    const narrow = matchMedia(PHONE)
    const fit = (): void => windows.setViewport({ narrow: narrow.matches, capacity: dockCapacity(innerWidth) })
    fit()
    narrow.addEventListener('change', fit)
    addEventListener('resize', fit)
    return () => {
      narrow.removeEventListener('change', fit)
      removeEventListener('resize', fit)
    }
  }, [windows])

  // A closed docked window leaves the focus on nothing: it goes to the window used last, else back to where it was.
  const placed = useRef(new Map<number, ComposeWindow['mode']>())
  useEffect(() => {
    const gone = [...placed.current].filter(([id, mode]) => mode !== 'full' && windows.window(id) === undefined)
    placed.current = new Map(composes.map((w) => [w.id, w.mode]))
    if (gone.length === 0) return
    const openerOf = openers.current.get(gone[0]?.[0] as number)
    for (const [id] of gone) openers.current.delete(id)
    const held = document.activeElement
    if (held !== null && held !== document.body) return
    const next = windows.focused
    if (next !== undefined) return windows.focus(next.id)
    const back = openerOf instanceof HTMLElement && openerOf !== document.body && openerOf.isConnected ? openerOf : null
    ;(back ?? document.querySelector<HTMLElement>('.list'))?.focus()
  }, [composes, windows])

  // Drafts are saved on a timer; a page that is going away has no time left for it.
  useEffect(() => {
    const save = (): void => windows.saveAll()
    const hidden = (): void => {
      if (document.visibilityState === 'hidden') save()
    }
    const warn = (e: BeforeUnloadEvent): void => {
      if (windows.uploading) e.preventDefault()
    }
    document.addEventListener('visibilitychange', hidden)
    addEventListener('pagehide', save)
    addEventListener('beforeunload', warn)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      removeEventListener('pagehide', save)
      removeEventListener('beforeunload', warn)
    }
  }, [windows])

  const paneFor = (w: ComposeWindow, dock?: DockProps): JSX.Element => (
    <ComposePane
      key={w.id}
      c={w.c}
      id={w.id}
      {...(dock === undefined ? {} : { dock })}
      onClose={() => closeWindow(w)}
      onSend={() => sendCompose(w.c)}
      onFollow={() => windows.follow(w.id)}
    />
  )
  const section = sectionOf(route)
  const shownContacts = route.account === undefined ? contacts : scopedFor(route.account).contacts
  const contactsSearch = useStore(shownContacts.store, (s) => s.search)
  const screenMail = route.account === undefined ? model : scopedFor(route.account).mail
  const reading = useStore(screenMail.store, (s) => s.open !== null)
  const inMail = section === 'mail' && route.kind === 'mail'

  return (
    <Ctx.Provider value={ctx}>
      <div
        class={`app${(route.kind === 'contacts' ? route.card !== null : route.kind === 'files' ? route.node !== null : reading || fullCompose !== undefined) ? ' has-open' : ''}${navOpen ? ' nav-open' : ''}${collapsed ? ' side-hidden' : ''}${inMail ? PANE_CLASS[pane] : ''}`}
        data-status={status}
      >
        <Rail
          section={section}
          onPick={closeFolders}
          collapsed={collapsed}
          onCollapse={() => {
            setSidebarHidden(!collapsed)
            setCollapsed(!collapsed)
          }}
        />
        <TopBar
          route={route}
          section={section}
          search={search}
          onHelp={() => setDialog('help')}
          onPalette={() => setDialog('palette')}
          onSignOut={onSignOut}
          onNav={() => (navOpen ? closeFolders() : openFolders())}
          contactsStore={{
            search: contactsSearch,
            show: (q) => {
              shownContacts.show({ search: q }).catch((err) => model.notify(errorText(err), true))
            },
          }}
        />
        <Sidebar route={route} section={section} onPick={closeFolders} />
        <button type="button" class="scrim" aria-label={t('scrim.close')} onClick={closeFolders} />
        {route.account !== undefined && route.kind !== 'settings' && route.kind !== 'scheduled' ? (
          <SharedScreen
            route={route}
            scoped={scopedFor(route.account)}
            outer={ctx}
            compose={fullCompose === undefined ? null : paneFor(fullCompose)}
          />
        ) : route.kind === 'settings' ? (
          <Settings tab={route.tab} />
        ) : route.kind === 'scheduled' ? (
          <ScheduledView />
        ) : route.kind === 'calendar' ? (
          <CalendarScreen view={route.view} date={route.date} />
        ) : route.kind === 'contacts' ? (
          <ContactsScreen card={route.card} />
        ) : route.kind === 'files' ? (
          <FilesScreen route={route} />
        ) : (
          <>
            <div class="list-col">
              <Toolbar onMove={() => model.targets().length && setDialog('move')} />
              <MessageList />
            </div>
            <div class="reader-col">
              {fullCompose !== undefined ? (
                paneFor(fullCompose)
              ) : (
                <Reader onBack={backToList} onMove={() => model.targets().length && setDialog('move')} />
              )}
            </div>
          </>
        )}
        {dialog === 'help' ? <HelpDialog onClose={() => setDialog(null)} /> : null}
        {dialog === 'palette' ? (
          <Palette
            env={{ app: ctx, search, showHelp: () => setDialog('help'), signOut: onSignOut }}
            onClose={() => setDialog(null)}
            onRun={(run) => {
              afterPalette.current = run
              setDialog(null)
            }}
          />
        ) : null}
        {dialog === 'move' ? <MoveDialog onClose={() => setDialog(null)} /> : null}
        <CalendarAlerts />
        <ShareHost />
        <MenuHost />
        <AskHost />
        <SnoozeHost />
        <UploadTray />
        <ToastView />
        <PendingSendToasts pending={pending} />
        <ComposeDock windows={windows} pending={pending} pane={paneFor} />
        {smime !== null ? <UnlockHost smime={smime} /> : null}
      </div>
    </Ctx.Provider>
  )
}

const started = new WeakSet<MailModel>()

interface Scoped {
  readonly mail: MailModel
  readonly calendar: CalendarModel
  readonly contacts: ContactsModel
  readonly files: FilesModel
}

/**
 * Mail, calendar or contacts of another account: the same screens over that account's models, in a context whose
 * links stay in the account. Compose stays the user's own (replies go out from the user's account).
 */
function SharedScreen({
  route,
  scoped,
  outer,
  compose,
}: {
  route: Route
  scoped: Scoped
  outer: AppContext
  compose: JSX.Element | null
}): JSX.Element {
  const account = route.account as Id
  const [moving, setMoving] = useState(false)
  const status = useStore(scoped.mail.store, (s) => s.status)
  const ctx = useMemo<AppContext>(
    () => ({
      ...outer,
      model: scoped.mail,
      calendar: scoped.calendar,
      contacts: scoped.contacts,
      files: scoped.files,
      account,
      navigate: (hash: string) => {
        const r = parseRoute(hash)
        const inAccount = r.kind === 'mail' || r.kind === 'calendar' || r.kind === 'contacts' || r.kind === 'files'
        outer.navigate(inAccount && r.account === undefined ? formatRoute({ ...r, account }) : hash)
      },
    }),
    [outer, scoped, account],
  )
  useEffect(() => {
    if (route.kind !== 'mail' || started.has(scoped.mail)) return
    started.add(scoped.mail)
    scoped.mail.start().catch((err) => outer.own.notify(errorText(err), true))
  }, [scoped, route.kind])
  useEffect(() => {
    if (route.kind !== 'mail' || status !== 'ready') return
    const m = scoped.mail
    const run = async (): Promise<void> => {
      const mailboxId = route.mailboxId ?? m.mailbox('inbox')?.id ?? m.state.mailboxes[0]?.id ?? null
      if (mailboxId !== m.state.view.mailboxId || route.search !== m.state.view.search)
        await m.setView({ mailboxId, search: route.search })
      if (route.thread === null) m.closeThread()
      else if (m.state.open === null || m.emails.get(route.thread)?.threadId !== m.state.open.threadId)
        await m.openThread(route.thread)
    }
    run().catch(() => {})
  }, [route, status, scoped])
  const back = (): void => {
    const v = scoped.mail.state.view
    ctx.navigate(formatRoute({ kind: 'mail', mailboxId: v.mailboxId, search: v.search, thread: null }))
  }
  return (
    <Ctx.Provider value={ctx}>
      {route.kind === 'calendar' ? (
        <CalendarScreen view={route.view} date={route.date} />
      ) : route.kind === 'contacts' ? (
        <ContactsScreen card={route.card} />
      ) : route.kind === 'files' ? (
        <FilesScreen route={route} />
      ) : (
        <>
          <div class="list-col" data-account={account}>
            <Toolbar onMove={() => scoped.mail.targets().length && setMoving(true)} />
            <MessageList />
          </div>
          <div class="reader-col">
            {compose !== null ? (
              <Ctx.Provider value={outer}>{compose}</Ctx.Provider>
            ) : (
              <Reader onBack={back} onMove={() => scoped.mail.targets().length && setMoving(true)} />
            )}
          </div>
          {moving ? <MoveDialog onClose={() => setMoving(false)} /> : null}
        </>
      )}
      {/* the app's ToastView shows the user's own model; this one the account's */}
      <ToastView />
    </Ctx.Provider>
  )
}
