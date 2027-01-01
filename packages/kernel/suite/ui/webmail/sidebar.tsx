import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { folderLabel, folderPath, foldForSearch } from '../../src/webmail/folders.ts'
import { isDescendant } from '../../src/webmail/state/mailboxes.ts'
import { emptyDraft } from '../../src/webmail/compose.ts'
import { formatSize } from '../../src/webmail/format.ts'
import { maxDelayedSend } from '../../src/webmail/state/mail.ts'
import { newEventFor } from './calendar.tsx'
import { CalendarList, MiniMonth } from './calendar-sidebar.tsx'
import { AddressBookList } from './contacts.tsx'
import { FilesSidebar } from './files-sidebar.tsx'
import { askConfirm, askText } from './dialogs.tsx'
import { Icon, roleIcon } from './icons.tsx'
import { LabelsSidebar } from './labels.tsx'
import { StorageMeter } from './storage-meter.tsx'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { folderMenu } from './mail-menus.tsx'
import { contextMenu } from './menu.tsx'
import { openShare, ShareButton, SharedAddressBooks, SharedCalendars, SharedFolders } from './sharing.tsx'
import type { Route } from '../../src/webmail/routes.ts'
import { shell } from './shell.i18n.ts'
import type { Section } from './shell.tsx'
import { openSnooze } from './snooze.tsx'

export const DRAG_TYPE = 'application/x-webmail-emails'
const FOLDER_DRAG = 'application/x-webmail-folder'

export function Sidebar({
  route,
  section,
  onPick,
}: {
  route: Route
  section: Section
  onPick: () => void
}): JSX.Element {
  const t = useT(shell)
  if (section === 'calendar')
    return (
      <nav class="sidebar" aria-label={t('sidebar.calendars')}>
        {route.account === undefined ? <NewEventButton /> : null}
        <MiniMonth route={route} />
        {route.account === undefined ? <CalendarList /> : <OwnLink section={section} />}
        <SharedCalendars route={route} />
      </nav>
    )
  if (section === 'contacts')
    return (
      <nav class="sidebar" aria-label={t('sidebar.addressBooks')}>
        {route.account === undefined ? <AddressBookList /> : <OwnLink section={section} />}
        <SharedAddressBooks route={route} />
      </nav>
    )
  if (section === 'files') return <FilesSidebar route={route} onPick={onPick} />
  return <MailSidebar route={route} onPick={onPick} />
}

/** The user's own calendars; in another account's, New event is in the Options menu when the owner allows it. */
function NewEventButton(): JSX.Element | null {
  const ctx = useApp()
  const t = useT(shell)
  const writable = useStore(ctx.calendar.store, (s) => s.calendars.some((c) => c.myRights?.mayWriteAll !== false))
  if (!writable) return null
  return (
    <button
      type="button"
      class="primary compose-btn"
      title={t('newEvent.title', { key: 'c' })}
      onClick={() => newEventFor(ctx, {})}
    >
      <Icon name="plus" /> {t('newEvent.label')}
    </button>
  )
}

/** Back to the user's own calendars or contacts from another account's. */
function OwnLink({ section }: { section: 'calendar' | 'contacts' }): JSX.Element {
  const { navigate } = useApp()
  const t = useT(shell)
  return (
    <button type="button" class="link new-folder" onClick={() => navigate(`#/${section}`)}>
      <Icon name={section} /> {section === 'calendar' ? t('own.calendars') : t('own.contacts')}
    </button>
  )
}

function MailSidebar({ route, onPick }: { route: Route; onPick: () => void }): JSX.Element {
  const ctx = useApp()
  const { model, compose, navigate } = ctx
  const t = useT(shell)
  const tree = useStore(model.store, (s) => s.tree)
  const mailboxes = useStore(model.store, (s) => s.mailboxes)
  const shownHere = useStore(model.store, (s) => (s.view.search === '' ? s.view.mailboxId : null))
  const current = route.account === undefined ? shownHere : null
  const identities = useStore(model.store, (s) => s.identities)
  const quota = useStore(model.store, (s) => s.quota)
  const [over, setOver] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [find, setFind] = useState('')
  const wanted = foldForSearch(find.trim())
  const shownTree = wanted ? tree.filter((n) => foldForSearch(folderPath(n.mailbox, mailboxes)).includes(wanted)) : tree
  const drop =
    (id: string) =>
    (e: DragEvent): void => {
      e.preventDefault()
      setOver(null)
      const emails = e.dataTransfer?.getData(DRAG_TYPE)
      const folder = e.dataTransfer?.getData(FOLDER_DRAG)
      // mail goes into the Snoozed folder only with a time to come back
      if (emails && mailboxes.find((m) => m.id === id)?.role === 'snoozed')
        openSnooze(model, JSON.parse(emails) as string[])
      else if (emails) model.move(JSON.parse(emails) as string[], id).catch(() => {})
      else if (folder && folder !== id && !isDescendant(mailboxes, id, folder))
        model.updateMailbox(folder, { parentId: id }).catch(() => {})
    }

  const newFolder = async (parentId: string | null = null): Promise<void> => {
    const name = await askText({
      title: t('folder.create.title'),
      label: t('folder.name'),
      confirm: t('folder.create.confirm'),
    })
    if (name) await model.createMailbox(name, parentId)
  }

  return (
    <nav class="sidebar" aria-label={t('nav.folders')}>
      <button type="button" class="primary compose-btn" onClick={() => compose(emptyDraft(identities[0]))}>
        <Icon name="compose" /> {t('compose.label')}
      </button>
      {tree.length > 8 ? (
        <input
          type="search"
          class="folder-find"
          aria-label={t('folder.find')}
          placeholder={t('folder.find')}
          value={find}
          onInput={(e) => setFind(e.currentTarget.value)}
        />
      ) : null}
      <ul class="folders">
        {shownTree.map(({ mailbox: m, depth }) => (
          <li
            key={m.id}
            class={`folder${current === m.id ? ' current' : ''}${over === m.id ? ' drop' : ''}`}
            style={{ paddingLeft: `${0.25 + depth * 1}rem` }}
            data-role={m.role ?? undefined}
            data-mailbox={m.name}
            draggable={m.role === null && editing !== m.id}
            onDragStart={(e) => e.dataTransfer?.setData(FOLDER_DRAG, m.id)}
            onDragOver={(e) => {
              const types = e.dataTransfer?.types ?? []
              if (types.includes(DRAG_TYPE) || types.includes(FOLDER_DRAG)) {
                e.preventDefault()
                setOver(m.id)
              }
            }}
            onDragLeave={() => setOver((o) => (o === m.id ? null : o))}
            onDrop={drop(m.id)}
            onContextMenu={contextMenu(m.name, () =>
              editing === m.id
                ? null
                : folderMenu(ctx, m, {
                    onRename: () => setEditing(m.id),
                    onShare: m.myRights?.mayShare
                      ? () => openShare({ kind: 'mailbox', accountId: model.client.accountId, id: m.id, name: m.name })
                      : null,
                    onNewFolder: (parentId) => {
                      newFolder(parentId).catch(() => {})
                    },
                  }),
            )}
          >
            {editing === m.id ? (
              <input
                class="rename"
                aria-label={t('folder.name')}
                defaultValue={m.name}
                ref={(el) => el?.focus()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                  else if (e.key === 'Escape') {
                    e.currentTarget.value = m.name
                    e.currentTarget.blur()
                  }
                }}
                onBlur={(e) => {
                  const name = e.currentTarget.value.trim()
                  setEditing(null)
                  if (name && name !== m.name) model.updateMailbox(m.id, { name })
                }}
              />
            ) : (
              <button
                type="button"
                class="folder-link"
                aria-current={current === m.id ? 'page' : undefined}
                onClick={() => {
                  navigate(`#/mailbox/${m.id}`)
                  onPick()
                }}
                onDblClick={() => m.role === null && setEditing(m.id)}
              >
                <Icon name={roleIcon(m.role)} />
                <span class="name">{folderLabel(m)}</span>
                {m.unreadThreads > 0 && m.role !== 'sent' && m.role !== 'drafts' && m.role !== 'snoozed' ? (
                  <span class="count" title={t('unread.count', { count: m.unreadThreads })}>
                    {m.unreadThreads}
                  </span>
                ) : m.role === 'drafts' && m.totalEmails > 0 ? (
                  <span class="count muted">{m.totalEmails}</span>
                ) : null}
              </button>
            )}
            {m.myRights?.mayShare && editing !== m.id ? (
              <ShareButton target={{ kind: 'mailbox', accountId: model.client.accountId, id: m.id, name: m.name }} />
            ) : null}
            {m.role === null && editing !== m.id ? (
              <button
                type="button"
                class="icon-btn folder-delete"
                title={t('folder.delete.button', { name: m.name })}
                onClick={async () => {
                  const sure = await askConfirm({
                    title: t('folder.delete.title', { name: m.name }),
                    confirm: t('folder.delete.confirm'),
                    danger: true,
                  })
                  if (sure) model.destroyMailbox(m.id)
                }}
              >
                <Icon name="close" label={t('folder.delete.button', { name: m.name })} />
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      <LabelsSidebar route={route} onPick={onPick} />
      <SharedFolders route={route} />
      {maxDelayedSend(model) > 0 ? (
        <button
          type="button"
          class="link new-folder"
          onClick={() => {
            navigate('#/scheduled')
            onPick()
          }}
        >
          <Icon name="sent" /> {t('folder.scheduled')}
        </button>
      ) : null}
      <button type="button" class="link new-folder" onClick={() => newFolder()}>
        <Icon name="plus" /> {t('new.folder')}
      </button>
      {quota !== null ? (
        <StorageMeter
          used={quota.used}
          limit={quota.limit}
          label={t('quota.meter')}
          text={t('quota.used', { used: formatSize(quota.used), limit: formatSize(quota.limit) })}
        />
      ) : null}
    </nav>
  )
}
