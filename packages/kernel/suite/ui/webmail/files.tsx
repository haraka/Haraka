import type { JSX } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import { canAddHere, kindOf, quotaLevel, rightsFor, safeText, splitName, truncate } from '../../src/webmail/files.ts'
import { filesText } from '../../src/webmail/files.i18n.ts'
import { formatSize, fullDate, listDate } from '../../src/webmail/format.ts'
import type { Command } from '../../src/webmail/keys.ts'
import type { FileNode } from '../../src/webmail/jmap/types.ts'
import { formatRoute, type Route } from '../../src/webmail/routes.ts'
import { levelOfJmap } from '../../src/webmail/sharing.ts'
import { type FilesSort, type Place, PAGE } from '../../src/webmail/state/files.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { fitting } from '../../src/webmail/state/uploads.ts'
import { saveFile } from '../shared/save-file.ts'
import { dropdown } from './shell.tsx'
import { ConfirmDialogs, ConflictDialog } from './files-dialogs.tsx'
import { type FileActions, backgroundMenu, rowMenu } from './files-menus.tsx'
import { FILES_DRAG, openFilesDialog, setPicker } from './files-ui.ts'
import { useApp, useStore, useSwipeBack } from './hooks.ts'
import { Icon } from './icons.tsx'
import { Trans, useLocale, useT } from './i18n.tsx'
import { onLongPress } from './long-press.ts'
import { contextMenu, copyText, linkTo, openInNewTab, openMenu } from './menu.tsx'
import { openShare } from './sharing.tsx'
import { filesPane, setFilesPane } from './theme.ts'

export type FilesRoute = Extract<Route, { kind: 'files' }>

const OVERSCAN = 8
const PHONE = '(max-width: 700px)'
/** A download in `basic` sign-in mode is buffered whole in memory: larger files need the cookie sign-in or WebDAV. */
const BASIC_DOWNLOAD_MAX = 100 * 1024 * 1024

const placeOf = (r: FilesRoute): Place =>
  r.place === 'trash' ? { kind: 'trash' } : r.place === 'shared' ? { kind: 'shared' } : { kind: 'folder', id: r.folder }

const samePlace = (a: Place, b: Place): boolean =>
  a.kind === b.kind && (a.kind !== 'folder' || a.id === (b as typeof a).id)

const rowHeight = (): number => (matchMedia(PHONE).matches ? 64 : 52)

const SORT_LABELS = [
  ['name', 'field.name', 'name'],
  ['modified', 'field.modified', 'modified'],
  ['size', 'field.size', 'size'],
  ['kind', 'field.kind', 'mediaType'],
  ['created', 'field.created', 'created'],
] as const satisfies readonly (readonly [FilesSort, string, string])[]

const HEADER_COLUMNS = ['name', 'size', 'modified'].flatMap((sort) => SORT_LABELS.filter(([s]) => s === sort))

/** The name with its extension kept whole: the stem shortens with an ellipsis, the extension never. */
function Name({ node }: { node: FileNode }): JSX.Element {
  const dir = node['@type'] === 'Directory'
  const { stem, ext } = dir ? { stem: node.name, ext: '' } : splitName(node.name)
  return (
    <span class="files-name">
      <span class="stem">{safeText(stem)}</span>
      {ext ? <span class="ext">{safeText(ext)}</span> : null}
    </span>
  )
}

/** Where `node` is shown in words: its kind, size and date (the second line of a narrow row, and its accessible name). */
function describe(node: FileNode): { kind: string; size: string; modified: string } {
  const dir = node['@type'] === 'Directory'
  return {
    kind: kindOf(node.name, node.mediaType, dir).label,
    size: dir || node.size == null ? '—' : formatSize(node.size),
    modified: node.modified ? listDate(node.modified) : '—',
  }
}

function RenameField({ node }: { node: FileNode }): JSX.Element {
  const { files } = useApp()
  const t = useT(filesText)
  const [value, setValue] = useState(node.name)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  // A layout effect: after a paint, typing that starts at once would be cut across by the selection made here.
  useLayoutEffect(() => {
    const el = input.current
    if (el === null) return
    el.focus()
    el.setSelectionRange(0, node['@type'] === 'Directory' ? el.value.length : splitName(node.name).stem.length)
  }, [node])
  const finish = (): void => {
    done.current = true
    files.setRenaming(null)
  }
  const commit = async (): Promise<void> => {
    if (value === node.name) return finish()
    const r = await files.rename(node.id, value)
    if (r.ok) finish()
    else setError(r.reason)
  }
  return (
    <span class="files-rename">
      <input
        ref={input}
        aria-label={t('field.name')}
        aria-describedby={error ? `rename-error-${node.id}` : undefined}
        value={value}
        onClick={(e) => e.stopPropagation()}
        onDblClick={(e) => e.stopPropagation()}
        onInput={(e) => {
          setValue(e.currentTarget.value)
          setError('')
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void commit()
          } else if (e.key === 'Escape') {
            e.stopPropagation()
            finish()
          }
        }}
        onBlur={() => {
          if (!done.current && !error) void commit()
          else if (!done.current) finish()
        }}
      />
      {error ? (
        <span class="error" role="alert" id={`rename-error-${node.id}`}>
          {error}
        </span>
      ) : null}
    </span>
  )
}

function NewFolderRow({ height }: { height: number }): JSX.Element {
  const { files } = useApp()
  const t = useT(filesText)
  const [value, setValue] = useState(t('folder.untitled'))
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  const create = async (): Promise<void> => {
    const r = await files.createFolder(value)
    if (r.ok) files.setRenaming(null)
    else setError(r.reason)
  }
  return (
    <div class="row files-row new-folder-row" style={{ transform: 'translateY(0px)', height }} role="presentation">
      <span class="files-icon">
        <Icon name="folder" />
      </span>
      <span class="files-rename">
        <input
          ref={input}
          aria-label={t('folder.name')}
          value={value}
          onInput={(e) => {
            setValue(e.currentTarget.value)
            setError('')
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void create()
            } else if (e.key === 'Escape') {
              e.stopPropagation()
              files.setRenaming(null)
            }
          }}
          onBlur={() => {
            if (!error) files.setRenaming(null)
          }}
        />
        {error ? (
          <span class="error" role="alert">
            {error}
          </span>
        ) : null}
      </span>
    </div>
  )
}

/** Pulls dropped or picked files out of a drop, leaving out folders (they cannot be read from a drop in every browser). */
function droppedFiles(dt: DataTransfer): { files: File[]; folders: number } {
  const out: File[] = []
  let folders = 0
  for (const item of Array.from(dt.items)) {
    if (item.kind !== 'file') continue
    const f = item.getAsFile()
    if (f === null) continue
    if (item.webkitGetAsEntry?.()?.isDirectory) folders++
    else out.push(f)
  }
  return { files: out, folders }
}

export function FilesScreen({ route }: { route: FilesRoute }): JSX.Element {
  const { files, uploads, navigate, screenKeys, config, account } = useApp()
  const t = useT(filesText)
  const locale = useLocale()
  const status = useStore(files.store, (s) => s.status)
  const error = useStore(files.store, (s) => s.error)
  const place = useStore(files.store, (s) => s.place)
  const path = useStore(files.store, (s) => s.path)
  const folder = useStore(files.store, (s) => s.folder)
  const total = useStore(files.store, (s) => s.list.total)
  const loaded = useStore(files.store, (s) => s.list.loaded)
  const key = useStore(files.store, (s) => s.list.key)
  useStore(files.store, (s) => s.version)
  useStore(files.store, (s) => s.list.ids)
  const cursor = useStore(files.store, (s) => s.cursor)
  const selected = useStore(files.store, (s) => s.selected)
  const renaming = useStore(files.store, (s) => s.renaming)
  const options = useStore(files.store, (s) => s.options)
  const online = useStore(files.store, (s) => s.online)
  const quota = useStore(files.store, (s) => s.quota)
  const canUndo = useStore(files.store, (s) => s.canUndo)
  const conflict = useStore(files.store, (s) => s.conflict)
  const [pane, setPane] = useState(filesPane)
  const [range, setRange] = useState({ start: 0, end: 30 })
  const [height, setHeight] = useState(52)
  const [veil, setVeil] = useState<string | null>(null)
  const [overRow, setOverRow] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const frame = useRef(0)
  const dragDepth = useRef(0)
  const touchSelecting = useRef(false)
  if (selected.size === 0) touchSelecting.current = false

  const inTrash = place.kind === 'trash'
  const limits = files.limits
  const canAdd = canAddHere(place, folder, limits)
  const detailsId = route.node ?? (pane ? (cursor ?? (selected.size === 1 ? ([...selected][0] ?? null) : null)) : null)

  // The route is the place: show it, once the model has started.
  useEffect(() => {
    const want = placeOf(route)
    const s = files.state
    if (s.status === 'idle') files.start(want, route.node).catch((err) => files.notify(errorText(err), true))
    else if (files.languageChanged || !samePlace(s.place, want))
      files.show(want, route.node).catch((err) => files.notify(errorText(err), true))
    else if (s.details !== route.node) files.openDetails(route.node).catch(() => {})
  }, [files, route.place, route.folder, route.node, locale])

  // a folder that has opened takes the keyboard, so j, k and Enter work at once (unless a field has it)
  const ready = status === 'ready'
  useEffect(() => {
    if (ready && !(document.activeElement instanceof HTMLInputElement)) list.current?.focus({ preventScroll: true })
  }, [ready, route.place, route.folder])

  useEffect(() => {
    const on = (): void => files.setOnline(true)
    const off = (): void => files.setOnline(false)
    files.setOnline(navigator.onLine)
    addEventListener('online', on)
    addEventListener('offline', off)
    return () => {
      removeEventListener('online', on)
      removeEventListener('offline', off)
    }
  }, [files])

  const go = useCallback(
    (patch: Partial<Pick<FilesRoute, 'place' | 'folder' | 'node'>>): void =>
      navigate(formatRoute({ kind: 'files', place: 'folder', folder: null, node: null, ...patch })),
    [navigate],
  )
  useSwipeBack(route.node === null ? null : () => go({ place: route.place, folder: route.folder }))

  const addFiles = useCallback(
    (picked: readonly File[], parentId: string | null): void => {
      if (picked.length === 0) return
      const target = { accountId: files.client.accountId, parentId }
      const q = files.state.quota
      if (q !== null) {
        const free = Math.max(0, q.limit - q.used)
        const { fits, left } = fitting(picked, free)
        if (left.length > 0) {
          openFilesDialog({ kind: 'quota', fits, left, free, onFit: () => uploads.add(fits, target) })
          return
        }
      }
      uploads.add(picked, target)
    },
    [files, uploads],
  )

  const actions = useMemo<FileActions>(() => {
    const route = (node: FileNode): string =>
      formatRoute({
        kind: 'files',
        place: 'folder',
        folder: node['@type'] === 'Directory' ? node.id : files.folderId,
        node: node['@type'] === 'Directory' ? null : node.id,
        ...(account === null ? {} : { account }),
      })
    const download = (node: FileNode): void => {
      const url = files.downloadUrl(node)
      if (url === null) return
      if (config.auth === 'basic') {
        if ((node.size ?? 0) > BASIC_DOWNLOAD_MAX) {
          files.notify(t('toast.bigDownload'), true)
          return
        }
        files.client
          .download(node.blobId as string, node.name, 'application/octet-stream')
          .then((blob) => saveFile(blob, node.name))
          .catch((err) => files.notify(errorText(err), true))
        return
      }
      const a = document.createElement('a')
      a.href = url
      a.download = node.name
      a.rel = 'noopener'
      document.body.append(a)
      a.click()
      a.remove()
    }
    const names = (ids: readonly string[]): string[] => ids.map((id) => files.nodes.get(id)?.name ?? '')
    return {
      open: (node) => (node['@type'] === 'Directory' ? go({ folder: node.id }) : download(node)),
      download,
      rename: (id) => files.setRenaming(id),
      move: (ids) => openFilesDialog({ kind: 'move', ids }),
      copy: (ids) => openFilesDialog({ kind: 'copy', ids }),
      duplicate: (ids) => void files.duplicate(ids),
      trash: (ids) => {
        files
          .trash(ids)
          .then((done) => {
            if (!done) openFilesDialog({ kind: 'destroy', ids, names: names(ids), sharee: account !== null })
          })
          .catch((err) => files.notify(errorText(err), true))
      },
      destroy: (ids) => openFilesDialog({ kind: 'destroy', ids, names: names(ids), sharee: false }),
      restore: (ids) => void files.restore(ids),
      share: (node) => openShare({ kind: 'files', accountId: files.client.accountId, id: node.id, name: node.name }),
      details: (id) => {
        setPane(true)
        setFilesPane(true)
        files.setCursor(id)
        files.openDetails(id).catch(() => {})
      },
      newFolder: () => {
        if (list.current !== null) list.current.scrollTop = 0
        files.setRenaming('new-folder')
      },
      upload: () => input.current?.click(),
      link: route,
      copyLink: (node) => void copyText(linkTo(route(node)), files.notify.bind(files), 'Link'),
      newTab: (node) => openInNewTab(route(node)),
      shareTarget: (node) => {
        if (place.kind === 'trash') return null
        if (node['@type'] === 'Directory') return node
        const open = path.at(-1)
        const dir = open?.id == null ? undefined : files.nodes.get(open.id)
        return dir ?? null
      },
    }
  }, [files, go, config.auth, account, path, place.kind, t])

  useEffect(() => {
    setPicker(() => input.current?.click())
    return () => setPicker(null)
  }, [])

  const measure = useCallback(() => {
    const el = list.current
    if (el === null) return
    const h = rowHeight()
    setHeight(h)
    const start = Math.max(0, Math.floor(el.scrollTop / h) - OVERSCAN)
    const end = Math.ceil((el.scrollTop + el.clientHeight) / h) + OVERSCAN
    setRange((r) => (r.start === start && r.end === end ? r : { start, end }))
  }, [])
  useLayoutEffect(() => {
    if (list.current !== null) list.current.scrollTop = 0
    measure()
  }, [key, measure])
  useEffect(() => {
    const el = list.current
    if (el === null) return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [measure, status])
  useEffect(() => {
    files.ensureRange(range.start, range.end + PAGE / 2).catch(() => {})
  }, [range, total, files])
  useEffect(() => {
    const el = list.current
    if (el === null || cursor === null) return
    const i = files.indexOf(cursor)
    if (i === -1) return
    const top = i * height
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + height > el.scrollTop + el.clientHeight) el.scrollTop = top + height - el.clientHeight
  }, [cursor, files, height])
  useEffect(() => {
    const el = list.current
    if (el === null) return
    return onLongPress(el, (at) => {
      const id = at.closest<HTMLElement>('.files-row[data-id]')?.dataset.id
      if (id === undefined) return
      files.select(touchSelecting.current ? 'range' : 'add', id)
      touchSelecting.current = true
    })
  }, [files, status])

  const targetNodes = (): FileNode[] => files.targets().flatMap((id) => files.nodes.get(id) ?? [])

  useLayoutEffect(() => {
    screenKeys.current = (command: Command): boolean => {
      const ids = files.targets()
      const nodes = targetNodes()
      const first = nodes[0]
      const rights = first === undefined ? null : rightsFor(first, folder)
      const state = files.state
      if (state.renaming !== null || state.conflict !== null) return false
      switch (command) {
        case 'next':
          void files.moveCursor(1)
          return true
        case 'prev':
          void files.moveCursor(-1)
          return true
        case 'extendDown':
          void files.extendSelection(1)
          return true
        case 'extendUp':
          void files.extendSelection(-1)
          return true
        case 'select':
          if (state.cursor !== null) files.select('toggle', state.cursor)
          return true
        case 'selectAll':
          files.selectAll()
          return true
        case 'open':
          if (first !== undefined) actions.open(first)
          return true
        case 'up': {
          const parent = path.at(-2)
          if (parent !== undefined) go({ folder: parent.id })
          else if (inTrash) go({})
          return true
        }
        case 'back':
          if (state.selected.size > 0) files.clearSelection()
          else if (route.node !== null) go({ place: route.place, folder: route.folder })
          else if (pane) {
            setPane(false)
            setFilesPane(false)
          } else return false
          return true
        case 'details':
          setPane((p) => {
            setFilesPane(!p)
            return !p
          })
          return true
        case 'download':
          if (first !== undefined && first['@type'] === 'File' && rights?.mayRead) actions.download(first)
          return true
        case 'rename':
          if (ids.length === 1 && rights?.mayRename && !inTrash) files.setRenaming(ids[0] as string)
          return true
        case 'move':
          if (ids.length > 0 && rights?.mayRename && !inTrash) actions.move(ids)
          return true
        case 'copy':
          if (ids.length > 0 && rights?.mayRead && !inTrash) actions.copy(ids)
          return true
        case 'newFolder':
          if (canAdd) actions.newFolder()
          return true
        case 'upload':
          if (canAdd) actions.upload()
          return true
        case 'share': {
          const target = first === undefined ? null : actions.shareTarget(first)
          if (target?.myRights?.mayShare) actions.share(target)
          return true
        }
        case 'delete':
          if (ids.length > 0 && rights?.mayDelete) (inTrash ? actions.destroy : actions.trash)(ids)
          return true
        case 'restore':
          if (inTrash && ids.length > 0) actions.restore(ids)
          return true
        case 'undo':
          void files.undo()
          return true
        case 'goTrash':
          go({ place: 'trash' })
          return true
        default:
          return false
      }
    }
    return () => {
      screenKeys.current = null
    }
  }, [screenKeys, files, actions, folder, canAdd, inTrash, path, go, pane, route.node, route.place, route.folder])

  const click = (node: FileNode, e: MouseEvent): void => {
    const id = node.id
    if (e.shiftKey) files.select('range', id)
    else if (e.metaKey || e.ctrlKey || touchSelecting.current) files.select('toggle', id)
    else if (matchMedia(PHONE).matches) {
      files.select('click', id)
      if (node['@type'] === 'Directory') go({ folder: id })
      else go({ place: route.place, folder: route.folder, node: id })
    } else files.select('click', id)
  }

  const onDropOn = (e: DragEvent, parentId: string | null, name: string): void => {
    e.preventDefault()
    e.stopPropagation()
    setOverRow(null)
    setVeil(null)
    dragDepth.current = 0
    const dt = e.dataTransfer
    if (dt === null) return
    const own = dt.getData(FILES_DRAG)
    if (own) {
      const ids = (JSON.parse(own) as string[]).filter((id) => id !== parentId)
      if (e.altKey) files.copy(ids, parentId, name).catch(() => {})
      else files.move(ids, parentId, name).catch(() => {})
      return
    }
    const { files: dropped, folders } = droppedFiles(dt)
    if (folders > 0) files.notify(t('toast.folderDrop'), true)
    addFiles(dropped, parentId)
  }

  const external = (e: DragEvent): boolean => e.dataTransfer?.types.includes('Files') === true
  const internal = (e: DragEvent): boolean => e.dataTransfer?.types.includes(FILES_DRAG) === true

  if (place.kind === 'shared')
    return (
      <>
        <div class="list-col files-list" data-status={status === 'ready' ? 'ready' : 'loading'}>
          <SharedOverview />
        </div>
        <div class="reader-col files-details" />
      </>
    )

  const rows: JSX.Element[] = []
  const offset = renaming === 'new-folder' ? 1 : 0
  const end = Math.min(range.end, total)
  for (let i = range.start; i < end; i++) {
    const node = files.row(i)
    const style = { transform: `translateY(${(i + offset) * height}px)`, height }
    if (node === undefined) {
      rows.push(<div key={`p${i}`} class="row files-row placeholder" style={style} aria-hidden="true" />)
      continue
    }
    const id = node.id
    const dir = node['@type'] === 'Directory'
    const rights = rightsFor(node, folder)
    const readable = !dir || node.myRights?.mayRead !== false
    const isSel = selected.has(id)
    const kind = kindOf(node.name, node.mediaType, dir)
    const d = describe(node)
    const droppable = dir && rights.mayAddChildren && !inTrash
    const shared = dir && node.shareWith != null && Object.keys(node.shareWith).length > 0
    const labelKey = readable
      ? shared
        ? ('row.label.shared' as const)
        : ('row.label' as const)
      : shared
        ? ('row.label.limited.shared' as const)
        : ('row.label.limited' as const)
    const label = t(labelKey, { name: safeText(node.name), kind: kind.label, size: d.size, modified: d.modified })
    rows.push(
      <div
        key={id}
        id={`files-row-${id}`}
        role="option"
        aria-selected={isSel}
        aria-label={label}
        title={readable ? undefined : t('row.limitedHint')}
        data-id={id}
        data-kind={dir ? 'folder' : 'file'}
        class={`row files-row${isSel ? ' selected' : ''}${cursor === id ? ' cursor' : ''}${overRow === id ? ' drop' : ''}${readable ? '' : ' path-only'}`}
        style={style}
        tabIndex={-1}
        draggable={!inTrash && rights.mayRename && renaming !== id}
        data-menu-default={cursor === id ? '' : undefined}
        onContextMenu={contextMenu(t('app.name'), () => {
          if (!selected.has(id)) files.select('click', id)
          const ids = files.targets()
          return rowMenu(files, actions, node, ids)
        })}
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault()
            files.select('toggle', id)
          }
        }}
        onClick={(e) => click(node, e)}
        onDblClick={() => !matchMedia(PHONE).matches && actions.open(node)}
        onDragStart={(e) => {
          const ids = isSel ? [...selected] : [id]
          e.dataTransfer?.setData(FILES_DRAG, JSON.stringify(ids))
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove'
        }}
        onDragOver={(e) => {
          if (droppable && (internal(e) || external(e))) {
            e.preventDefault()
            e.stopPropagation()
            setOverRow(id)
          }
        }}
        onDragLeave={() => setOverRow((o) => (o === id ? null : o))}
        onDrop={(e) => droppable && onDropOn(e, id, node.name)}
      >
        <button
          type="button"
          class="files-pick"
          tabIndex={-1}
          aria-label={isSel ? t('row.deselect') : t('row.select')}
          onClick={(e) => {
            e.stopPropagation()
            files.select(e.shiftKey ? 'range' : 'toggle', id)
          }}
        >
          {isSel ? '✓' : <Icon name={readable ? kind.icon : 'lock'} />}
        </button>
        {renaming === id ? (
          <RenameField node={node} />
        ) : (
          <span class="files-main">
            <Name node={node} />
            <span class="files-sub">{readable ? (dir ? d.modified : `${d.size} · ${d.modified}`) : ''}</span>
          </span>
        )}
        <span class="files-shared">
          {shared ? (
            <>
              <Icon name="contacts" />
              <span class="vh">{t('row.shared')}</span>
            </>
          ) : null}
        </span>
        <span class="files-size">{readable ? d.size : '—'}</span>
        <time class="files-mod" dateTime={node.modified ?? undefined}>
          {readable ? d.modified : '—'}
        </time>
        <div class="row-actions files-actions">
          {!dir && rights.mayRead ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title={t('action.download')}
              aria-label={t('action.download')}
              onClick={(e) => {
                e.stopPropagation()
                actions.download(node)
              }}
            >
              <Icon name="download" />
            </button>
          ) : null}
          {dir && actions.shareTarget(node)?.myRights?.mayShare ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title={t('action.share')}
              aria-label={t('action.share')}
              onClick={(e) => {
                e.stopPropagation()
                actions.share(node)
              }}
            >
              <Icon name="share" />
            </button>
          ) : null}
          {rights.mayDelete ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title={inTrash ? t('action.deleteForever') : t('action.delete')}
              aria-label={inTrash ? t('action.deleteForever') : t('action.delete')}
              onClick={(e) => {
                e.stopPropagation()
                if (inTrash) actions.destroy([id])
                else actions.trash([id])
              }}
            >
              <Icon name="trash" />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          class="icon-btn files-more"
          aria-label={t('action.more')}
          aria-haspopup="menu"
          onClick={(e) => {
            e.stopPropagation()
            if (!selected.has(id)) files.select('click', id)
            const el = e.currentTarget
            const r = el.getBoundingClientRect()
            openMenu(
              rowMenu(files, actions, node, files.targets()),
              { x: r.left, y: r.bottom },
              { label: t('action.actions'), invoker: el, keyboard: e.detail === 0 },
            )
          }}
        >
          <Icon name="more" />
        </button>
      </div>,
    )
  }

  const selectedNodes = [...selected].flatMap((id) => files.nodes.get(id) ?? [])
  const oneFile = selectedNodes.length === 1 && selectedNodes[0]?.['@type'] === 'File' ? selectedNodes[0] : undefined
  const mayDeleteSel = selectedNodes.length > 0 && selectedNodes.every((n) => rightsFor(n, folder).mayDelete)
  const mayMoveSel = selectedNodes.length > 0 && selectedNodes.every((n) => rightsFor(n, folder).mayRename)
  const first = Math.min(total, Math.floor((list.current?.scrollTop ?? 0) / height) + 1)
  const last = Math.min(total, Math.ceil(((list.current?.scrollTop ?? 0) + (list.current?.clientHeight ?? 0)) / height))
  const level = quotaLevel(quota)
  const sortAllowed = (property: string): boolean => limits.fileNodeQuerySortOptions.includes(property)
  const detailsNode = detailsId === null ? undefined : files.nodes.get(detailsId)
  const showDetails = route.node !== null || pane
  const here = path.at(-1)
  const hereName = here === undefined ? '' : safeText(here.name)

  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: dropping files has the Upload button and Shift+U as its keyboard equivalents */}
      <div
        class={`list-col files-list${veil !== null ? ' dragging' : ''}`}
        data-status={status === 'ready' ? 'ready' : status}
        onDragEnter={(e) => {
          if (!canAdd || !external(e)) return
          dragDepth.current++
          setVeil(hereName)
        }}
        onDragOver={(e) => {
          if (canAdd && external(e)) e.preventDefault()
        }}
        onDragLeave={(e) => {
          if (!external(e)) return
          dragDepth.current = Math.max(0, dragDepth.current - 1)
          if (dragDepth.current === 0) setVeil(null)
        }}
        onDrop={(e) => canAdd && external(e) && onDropOn(e, files.folderId, hereName)}
      >
        <input
          ref={input}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles(Array.from(e.currentTarget.files ?? []), files.folderId)
            e.currentTarget.value = ''
          }}
        />
        <div class="toolbar files-toolbar">
          {selected.size > 0 ? (
            <div class="files-selbar" role="toolbar" aria-label={t('selection.label')}>
              <span class="sel-count" aria-live="polite">
                {t('selection.count', { count: selected.size })}
              </span>
              {oneFile !== undefined && rightsFor(oneFile, folder).mayRead ? (
                <button type="button" class="tool" onClick={() => actions.download(oneFile)}>
                  <Icon name="download" />
                  <span class="tool-label">{t('action.download')}</span>
                </button>
              ) : null}
              {inTrash ? (
                <button type="button" class="tool" onClick={() => actions.restore([...selected])}>
                  <Icon name="restore" />
                  <span class="tool-label">{t('action.restore')}</span>
                </button>
              ) : (
                <>
                  <button type="button" class="tool" disabled={!mayMoveSel} onClick={() => actions.move([...selected])}>
                    <Icon name="move" />
                    <span class="tool-label">{t('action.move')}</span>
                  </button>
                  <button type="button" class="tool" onClick={() => actions.copy([...selected])}>
                    <Icon name="copy" />
                    <span class="tool-label">{t('action.copy')}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                class="tool"
                disabled={!mayDeleteSel}
                onClick={() => (inTrash ? actions.destroy([...selected]) : actions.trash([...selected]))}
              >
                <Icon name="trash" />
                <span class="tool-label">{inTrash ? t('action.deleteForever') : t('action.delete')}</span>
              </button>
              <button
                type="button"
                class="icon-btn push-right"
                aria-label={t('selection.clear')}
                onClick={() => files.clearSelection()}
              >
                <Icon name="close" />
              </button>
            </div>
          ) : (
            <>
              {path.length > 1 || inTrash ? (
                <button
                  type="button"
                  class="icon-btn files-up"
                  aria-label={t('nav.up')}
                  title={t('nav.up.title', { shortcut: 'u' })}
                  onClick={() => (path.length > 1 ? go({ folder: path.at(-2)?.id ?? null }) : go({}))}
                >
                  <Icon name="back" />
                </button>
              ) : null}
              <nav aria-label={t('nav.breadcrumb')} class="files-crumbs">
                <ol>
                  {path.map((c, i) => {
                    const lastCrumb = i === path.length - 1
                    return (
                      <li
                        class="files-crumb"
                        key={c.id ?? 'root'}
                        onDragOver={(e) => {
                          if (!lastCrumb && internal(e)) e.preventDefault()
                        }}
                        onDrop={(e) => !lastCrumb && onDropOn(e, c.id, c.name)}
                      >
                        {lastCrumb ? (
                          <span aria-current="page">{safeText(c.name)}</span>
                        ) : (
                          <button type="button" class="link" onClick={() => go({ folder: c.id })}>
                            {safeText(c.name)}
                          </button>
                        )}
                      </li>
                    )
                  })}
                </ol>
              </nav>
              <span class="push-right" />
              <button
                type="button"
                class="tool files-upload"
                disabled={!canAdd}
                title={canAdd ? t('upload.title', { shortcut: 'Shift+U' }) : t('folder.viewOnly')}
                onClick={() => actions.upload()}
              >
                <Icon name="upload" />
                <span class="tool-label">{t('action.upload')}</span>
              </button>
              <button
                type="button"
                class="tool files-newfolder"
                disabled={!canAdd}
                title={canAdd ? t('newFolder.title', { shortcut: 'c' }) : t('folder.viewOnly')}
                onClick={() => actions.newFolder()}
              >
                <Icon name="newfolder" />
                <span class="tool-label">{t('action.newFolder')}</span>
              </button>
            </>
          )}
          <button
            type="button"
            class="tool"
            aria-haspopup="menu"
            onClick={(e) =>
              dropdown(e, t('action.actions'), [
                {
                  label: t('sort.menu'),
                  items: [
                    ...SORT_LABELS.filter(([, , property]) => sortAllowed(property)).map(([sort, label]) => ({
                      label: t(label),
                      checked: options.sort === sort,
                      run: () => void files.setOptions({ sort }),
                    })),
                    '-' as const,
                    {
                      label: t('sort.descending'),
                      checked: !options.ascending,
                      run: () => void files.setOptions({ ascending: !options.ascending }),
                    },
                  ],
                },
                { label: t('action.undo'), icon: 'back', hint: 'z', disabled: !canUndo, run: () => void files.undo() },
                { label: t('action.selectAll'), hint: '* a', run: () => files.selectAll() },
                '-',
                { label: t('action.detailsPane'), icon: 'info', checked: pane, run: () => togglePane(setPane) },
                inTrash &&
                  total > 0 && {
                    label: t('action.emptyTrash'),
                    icon: 'trash',
                    danger: true,
                    run: () => openFilesDialog({ kind: 'empty', count: total }),
                  },
              ])
            }
          >
            <Icon name="more" />
            <span class="tool-label">{t('action.actions')}</span>
          </button>
          <button
            type="button"
            class="icon-btn files-info"
            aria-label={pane ? t('details.hide') : t('details.show')}
            title={t('details.title', { shortcut: 'i' })}
            onClick={() => togglePane(setPane)}
          >
            <Icon name="info" />
          </button>
        </div>
        {!online ? (
          <div class="files-banner warn" role="status">
            {t('banner.offline')}
          </div>
        ) : null}
        {level === 'full' ? (
          <div class="files-banner error" role="alert">
            {t(inTrash ? 'banner.full' : 'banner.full.trash')}
          </div>
        ) : level === 'near' ? (
          <div class="files-banner warn" role="status">
            <Trans
              ns={filesText}
              k="banner.near"
              slots={{
                empty: (
                  <button type="button" class="link files-banner-link" onClick={() => go({ place: 'trash' })}>
                    {t('banner.near.trash')}
                  </button>
                ),
              }}
            />
          </div>
        ) : null}
        <section class="list-pane files-pane" aria-label={t('app.name')}>
          <div class="files-head" role="toolbar" aria-label={t('sort.menu')}>
            <input
              type="checkbox"
              class="select-all"
              aria-label={t('action.selectAll')}
              checked={total > 0 && selected.size >= total}
              onChange={(e) => (e.currentTarget.checked ? files.selectAll() : files.clearSelection())}
            />
            {HEADER_COLUMNS.map(([sort, labelKey, property]) => {
              const active = options.sort === sort
              const label = t(labelKey)
              return (
                <button
                  key={sort}
                  type="button"
                  class={`files-col files-col-${sort}${active ? ' active' : ''}`}
                  disabled={!sortAllowed(property)}
                  aria-label={t(active ? (options.ascending ? 'sort.by.ascending' : 'sort.by.descending') : 'sort.by', {
                    column: label,
                  })}
                  onClick={() =>
                    void files.setOptions(active ? { ascending: !options.ascending } : { sort, ascending: true })
                  }
                >
                  {label}
                  {active ? <span aria-hidden="true">{options.ascending ? ' ▲' : ' ▼'}</span> : null}
                </button>
              )
            })}
          </div>
          <div
            class="list files-items"
            ref={list}
            role="listbox"
            aria-label={hereName || t('app.name')}
            aria-multiselectable="true"
            aria-activedescendant={cursor === null ? undefined : `files-row-${cursor}`}
            tabIndex={0}
            onScroll={() => {
              cancelAnimationFrame(frame.current)
              frame.current = requestAnimationFrame(measure)
            }}
            onContextMenu={contextMenu(t('app.name'), () =>
              backgroundMenu(actions, { canAdd, selectAll: () => files.selectAll() }),
            )}
          >
            <div class="spacer" style={{ height: `${(total + offset) * height}px` }}>
              {renaming === 'new-folder' ? <NewFolderRow height={height} /> : null}
              {status === 'ready' || status === 'loading' ? rows : null}
            </div>
            {status === 'loading' && !loaded ? <Skeleton /> : null}
            {status === 'error' ? (
              <div class="empty-wrap" role="alert">
                <div class="empty">
                  <Icon name="spam" />
                  <p class="empty-title">{t('list.error', { error: error ?? '' })}</p>
                </div>
                <button type="button" onClick={() => void files.show(place, route.node)}>
                  {t('action.tryAgain')}
                </button>
              </div>
            ) : null}
            {status === 'gone' ? (
              <div class="empty-wrap">
                <div class="empty">
                  <Icon name="folder" />
                  <p class="empty-title">{t('list.gone')}</p>
                </div>
                <button type="button" onClick={() => go({})}>
                  {t('list.gone.go', { place: path[0]?.name ? safeText(path[0].name) : files.rootName })}
                </button>
              </div>
            ) : null}
            {status === 'ready' && loaded && total === 0 && renaming !== 'new-folder' ? (
              <div class="empty-wrap">
                <div class="empty">
                  <Icon name={inTrash ? 'trash' : options.filter ? 'search' : 'folder'} />
                  <p class="empty-title">
                    {inTrash
                      ? t('list.empty.trash')
                      : options.filter
                        ? t('list.empty.filter', { filter: truncate(safeText(options.filter), 40) })
                        : t('list.empty')}
                  </p>
                  {canAdd && !options.filter ? <p class="empty-sub">{t('list.empty.drop')}</p> : null}
                </div>
                {canAdd && !options.filter ? (
                  <p class="empty-hints">
                    <span>
                      <kbd>Shift+U</kbd> {t('action.upload')}
                    </span>
                    <span class="empty-dot" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      <kbd>c</kbd> {t('action.newFolder')}
                    </span>
                    <span class="empty-dot" aria-hidden="true">
                      ·
                    </span>
                    <span>
                      <kbd>?</kbd> {t('list.hint.shortcuts')}
                    </span>
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
          {total > 0 && last > 0 ? <div class="count-pill">{t('list.count', { first, last, total })}</div> : null}
          {veil !== null ? (
            <div class="drop-veil" aria-hidden="true">
              {t('list.dropVeil', { folder: veil })}
            </div>
          ) : null}
        </section>
        <div class="vh" aria-live="polite">
          {status === 'ready' ? t('list.summary', { name: hereName, count: total }) : ''}
        </div>
      </div>
      <div class={`reader-col files-details${showDetails ? '' : ' hidden'}`}>
        {showDetails ? (
          <FileDetails
            node={detailsNode}
            actions={actions}
            onClose={() =>
              route.node === null ? togglePane(setPane) : go({ place: route.place, folder: route.folder })
            }
          />
        ) : null}
      </div>
      <ConfirmDialogs />
      {conflict !== null ? (
        <ConflictDialog prompt={conflict} onChoose={(choice, all) => files.resolveConflict(choice, all)} />
      ) : null}
    </>
  )
}

function togglePane(set: (f: (p: boolean) => boolean) => void): void {
  set((p) => {
    setFilesPane(!p)
    return !p
  })
}

function Skeleton(): JSX.Element {
  return (
    <div class="files-skeleton" aria-hidden="true">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i} class="row files-row placeholder" style={{ position: 'relative' }} />
      ))}
    </div>
  )
}

function FileDetails({
  node,
  actions,
  onClose,
}: {
  node: FileNode | undefined
  actions: FileActions
  onClose: () => void
}): JSX.Element {
  const { files, account } = useApp()
  const t = useT(filesText)
  const path = useStore(files.store, (s) => s.path)
  const selected = useStore(files.store, (s) => s.selected)
  if (selected.size > 1) {
    const nodes = [...selected].flatMap((id) => files.nodes.get(id) ?? [])
    const bytes = nodes.reduce((n, x) => n + (x.size ?? 0), 0)
    return (
      <div class="files-detail">
        <h2>{t('details.items', { count: selected.size })}</h2>
        <p class="muted">{t('details.loadedSize', { size: formatSize(bytes) })}</p>
      </div>
    )
  }
  if (node === undefined)
    return (
      <div class="empty-reader">
        <Icon name="info" />
        <p>{t('details.empty')}</p>
      </div>
    )
  const dir = node['@type'] === 'Directory'
  const kind = kindOf(node.name, node.mediaType, dir)
  const rights = rightsFor(node, files.state.folder)
  const level = account !== null && dir && node.myRights ? levelOfJmap('files', { ...node.myRights }).label : null
  const names = Object.keys(node.shareWith ?? {})
  return (
    <div class="files-detail">
      <div class="files-detail-head">
        <h2>{safeText(node.name)}</h2>
        <button type="button" class="icon-btn" aria-label={t('details.close')} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <p class="files-detail-kind">
        <Icon name={kind.icon} /> {kind.label}
      </p>
      <dl>
        {dir ? null : (
          <>
            <dt>{t('field.size')}</dt>
            <dd>{node.size == null ? '—' : t('details.bytes', { size: formatSize(node.size), count: node.size })}</dd>
          </>
        )}
        <dt>{t('field.where')}</dt>
        <dd>
          {path.map((c, i) => (
            <span key={c.id ?? 'root'}>
              {i > 0 ? ' › ' : ''}
              {safeText(c.name)}
            </span>
          ))}
        </dd>
        <dt>{t('field.created')}</dt>
        <dd>{node.created ? fullDate(node.created) : '—'}</dd>
        <dt>{t('field.modified')}</dt>
        <dd>{node.modified ? fullDate(node.modified) : '—'}</dd>
        {level !== null ? (
          <>
            <dt>{t('field.access')}</dt>
            <dd>{level}</dd>
          </>
        ) : null}
        {dir && node.myRights?.mayShare ? (
          <>
            <dt>{t('field.sharedWith')}</dt>
            <dd>
              {names.length === 0 ? t('details.sharedOnlyYou') : t('details.sharedPeople', { count: names.length })}
            </dd>
          </>
        ) : null}
      </dl>
      <div class="files-detail-actions">
        {!dir && rights.mayRead && node.blobId != null ? (
          <button type="button" class="primary files-download" onClick={() => actions.download(node)}>
            <Icon name="download" /> {t('action.download')}
          </button>
        ) : null}
        {rights.mayRename && files.state.place.kind !== 'trash' ? (
          <button type="button" onClick={() => actions.rename(node.id)}>
            {t('action.rename')}
          </button>
        ) : null}
        {rights.mayRename && files.state.place.kind !== 'trash' ? (
          <button type="button" onClick={() => actions.move([node.id])}>
            {t('action.moveTo')}
          </button>
        ) : null}
        {dir && actions.shareTarget(node)?.myRights?.mayShare ? (
          <button type="button" onClick={() => actions.share(node)}>
            {t('action.shareEllipsis')}
          </button>
        ) : null}
        {rights.mayDelete ? (
          <button
            type="button"
            class="danger"
            onClick={() => (files.state.place.kind === 'trash' ? actions.destroy([node.id]) : actions.trash([node.id]))}
          >
            {files.state.place.kind === 'trash' ? t('action.deleteForever') : t('action.delete')}
          </button>
        ) : null}
      </div>
    </div>
  )
}

/** "Shared with me": the folders others share, one group per owner. */
function SharedOverview(): JSX.Element {
  const { sharing, navigate, own } = useApp()
  const t = useT(filesText)
  const accounts = useStore(sharing.store, (s) => s.accounts)
    .map((a) => ({ ...a, files: a.files.filter((f) => f.isSubscribed !== false) }))
    .filter((a) => a.files.length > 0)
  return (
    <section class="files-shared-overview" aria-label={t('place.shared')}>
      <h2>{t('place.shared')}</h2>
      {accounts.length === 0 ? (
        <p class="muted">{t('overview.empty')}</p>
      ) : (
        accounts.map((a) => (
          <div key={a.accountId} class="shared-owner" data-account={a.name}>
            <h3>{a.owner?.name || a.name}</h3>
            <ul class="folders">
              {a.files.map((f) => {
                const hash = formatRoute({
                  kind: 'files',
                  place: 'folder',
                  folder: f.id,
                  node: null,
                  account: a.accountId,
                })
                return (
                  <li
                    key={f.id}
                    class="folder"
                    onContextMenu={contextMenu(f.name, () => [
                      { label: t('action.open'), icon: 'folder', run: () => navigate(hash) },
                      { label: t('action.openNewTab'), run: () => openInNewTab(hash) },
                      {
                        label: t('action.copyLink'),
                        icon: 'link',
                        run: () => copyText(linkTo(hash), own.notify.bind(own), 'Link'),
                      },
                      '-',
                      {
                        label: t('action.hide'),
                        run: () =>
                          sharing
                            .setSubscribed('files', a.accountId, f.id, false)
                            .catch((err) => own.notify(errorText(err), true)),
                      },
                    ])}
                  >
                    <button
                      type="button"
                      class="folder-link"
                      onClick={() =>
                        navigate(
                          formatRoute({
                            kind: 'files',
                            place: 'folder',
                            folder: f.id,
                            node: null,
                            account: a.accountId,
                          }),
                        )
                      }
                    >
                      <Icon name="folder" />
                      <span class="name">{safeText(f.name)}</span>
                      <span class="muted">{f.myRights ? levelOfJmap('files', { ...f.myRights }).label : ''}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        ))
      )}
    </section>
  )
}
