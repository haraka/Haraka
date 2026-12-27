import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { quotaLevel } from '../../src/webmail/files.ts'
import { filesText } from '../../src/webmail/files.i18n.ts'
import { formatSize } from '../../src/webmail/format.ts'
import type { Route } from '../../src/webmail/routes.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { FILES_DRAG, openFilesDialog, pickFiles } from './files-ui.ts'
import { useApp, useShownFiles, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { dropdown } from './shell.tsx'
import { useT } from './i18n.tsx'
import { SharedFiles } from './sharing.tsx'

/** The places of the Files app, the folders others share, and the storage meter. */
export function FilesSidebar({ route, onPick }: { route: Route; onPick: () => void }): JSX.Element {
  const { files, navigate } = useApp()
  const shown = useShownFiles(route.account)
  const t = useT(filesText)
  const quota = useStore(files.store, (s) => s.quota)
  const folder = useStore(shown.store, (s) => s.folder)
  const place = useStore(shown.store, (s) => s.place)
  const trashId = useStore(files.store, (s) => s.trashId)
  const [over, setOver] = useState<string | null>(null)
  const inRoute = route.kind === 'files' ? route : null
  const own = route.account === undefined
  const canAdd =
    place.kind === 'folder' &&
    (place.id === null ? shown.limits.mayCreateTopLevelFileNode : folder?.mayAddChildren === true)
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
        : files.move(list, null, files.rootName)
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
    <nav class="sidebar files-sidebar" aria-label={t('app.name')}>
      <button
        type="button"
        class="primary compose-btn"
        aria-haspopup="menu"
        disabled={!canAdd}
        title={canAdd ? undefined : t('folder.viewOnly')}
        onClick={(e) =>
          dropdown(e, t('action.new'), [
            { label: t('action.uploadFiles'), icon: 'upload', hint: 'Shift+U', run: () => pickFiles() },
            { label: t('action.newFolder'), icon: 'newfolder', hint: 'c', run: () => shown.setRenaming('new-folder') },
          ])
        }
      >
        <Icon name="plus" /> {t('action.new')}
      </button>
      <ul class="folders">
        {item(
          'mine',
          t('place.mine'),
          'files',
          own && inRoute?.place === 'folder',
          '#/files',
          own ? dropOn('root') : undefined,
        )}
        {item('shared', t('place.shared'), 'contacts', own && inRoute?.place === 'shared', '#/files/shared')}
        {own && trashId !== null
          ? item('trash', t('place.trash'), 'trash', inRoute?.place === 'trash', '#/files/trash', dropOn('trash'))
          : null}
      </ul>
      <SharedFiles route={route} />
      {quota !== null ? (
        <div
          class={`quota${quotaLevel(quota) === 'ok' ? '' : ' warn'}`}
          title={t('quota.title', { used: formatSize(quota.used), limit: formatSize(quota.limit) })}
        >
          <meter
            min={0}
            max={quota.limit}
            value={quota.used}
            high={quota.limit * 0.9}
            aria-label={quota.shared ? t('quota.meter.shared') : t('quota.meter.files')}
          />
          <span class="muted">
            {t(quota.shared ? 'quota.used.shared' : 'quota.used', {
              used: formatSize(quota.used),
              limit: formatSize(quota.limit),
            })}
          </span>
        </div>
      ) : null}
    </nav>
  )
}
