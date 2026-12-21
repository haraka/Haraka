import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { quotaLevel } from '../../src/webmail/files.ts'
import { formatSize } from '../../src/webmail/format.ts'
import type { Route } from '../../src/webmail/routes.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { FILES_DRAG, openFilesDialog, pickFiles } from './files-ui.ts'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { dropdown } from './shell.tsx'
import { SharedFiles } from './sharing.tsx'

/** The places of the Files app, the folders others share, and the storage meter. */
export function FilesSidebar({ route, onPick }: { route: Route; onPick: () => void }): JSX.Element {
  const { files, navigate, account } = useApp()
  const quota = useStore(files.store, (s) => s.quota)
  const folder = useStore(files.store, (s) => s.folder)
  const place = useStore(files.store, (s) => s.place)
  const trashId = useStore(files.store, (s) => s.trashId)
  const [over, setOver] = useState<string | null>(null)
  const inRoute = route.kind === 'files' ? route : null
  const own = account === null
  const canAdd =
    place.kind === 'folder' &&
    (place.id === null ? files.limits.mayCreateTopLevelFileNode : folder?.mayAddChildren === true)
  const at = (hash: string) => () => {
    navigate(hash)
    onPick()
  }
  const dropOn = (target: 'root' | 'trash') => (e: DragEvent) => {
    e.preventDefault()
    setOver(null)
    const ids = e.dataTransfer?.getData(FILES_DRAG)
    if (ids === undefined || ids === '') return
    const list = JSON.parse(ids) as string[]
    const done =
      target === 'trash'
        ? files.trash(list).then((ok) => {
            if (!ok) openFilesDialog({ kind: 'destroy', ids: list, names: [], sharee: false })
          })
        : files.move(list, null, 'My files')
    done.catch((err) => files.notify(errorText(err), true))
  }
  const hover = (id: string) => (e: DragEvent) => {
    if (own && e.dataTransfer?.types.includes(FILES_DRAG)) {
      e.preventDefault()
      setOver(id)
    }
  }
  const item = (
    id: string,
    label: string,
    icon: string,
    current: boolean,
    hash: string,
    drop?: (e: DragEvent) => void,
  ) => (
    <li
      class={`folder${current ? ' current' : ''}${over === id ? ' drop' : ''}`}
      data-place={id}
      onDragOver={drop ? hover(id) : undefined}
      onDragLeave={() => setOver((o) => (o === id ? null : o))}
      onDrop={drop}
    >
      <button type="button" class="folder-link" aria-current={current ? 'page' : undefined} onClick={at(hash)}>
        <Icon name={icon} />
        <span class="name">{label}</span>
      </button>
    </li>
  )
  return (
    <nav class="sidebar files-sidebar" aria-label="Files">
      <button
        type="button"
        class="primary compose-btn"
        aria-haspopup="menu"
        disabled={!own || !canAdd}
        title={!own || !canAdd ? 'You can only view this folder' : undefined}
        onClick={(e) =>
          dropdown(e, 'New', [
            { label: 'Upload files', icon: 'upload', hint: 'Shift+U', run: () => pickFiles() },
            { label: 'New folder', icon: 'newfolder', hint: 'c', run: () => files.setRenaming('new-folder') },
          ])
        }
      >
        <Icon name="plus" /> New
      </button>
      <ul class="folders">
        {item(
          'mine',
          own ? 'My files' : 'My files',
          'files',
          own && inRoute?.place === 'folder',
          '#/files',
          own ? dropOn('root') : undefined,
        )}
        {item('shared', 'Shared with me', 'contacts', own && inRoute?.place === 'shared', '#/files/shared')}
        {own && trashId !== null
          ? item('trash', 'Trash', 'trash', inRoute?.place === 'trash', '#/files/trash', dropOn('trash'))
          : null}
      </ul>
      <SharedFiles route={route} />
      {quota !== null ? (
        <div
          class={`quota${quotaLevel(quota) === 'ok' ? '' : ' warn'}`}
          title={`${formatSize(quota.used)} of ${formatSize(quota.limit)}`}
        >
          <meter
            min={0}
            max={quota.limit}
            value={quota.used}
            high={quota.limit * 0.9}
            aria-label={quota.shared ? 'Storage used by mail and files' : 'File storage used'}
          />
          <span class="muted">
            {formatSize(quota.used)} of {formatSize(quota.limit)} used{quota.shared ? ' (mail and files)' : ''}
          </span>
        </div>
      ) : null}
    </nav>
  )
}
