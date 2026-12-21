import { rightsFor, safeText } from '../../src/webmail/files.ts'
import type { FileNode } from '../../src/webmail/jmap/types.ts'
import type { FilesModel } from '../../src/webmail/state/files.ts'
import type { MenuEntry } from './menu.tsx'

/** What a menu, a shortcut or a button can ask of the Files screen. */
export interface FileActions {
  open(node: FileNode): void
  download(node: FileNode): void
  rename(id: string): void
  move(ids: readonly string[]): void
  copy(ids: readonly string[]): void
  duplicate(ids: readonly string[]): void
  trash(ids: readonly string[]): void
  destroy(ids: readonly string[]): void
  restore(ids: readonly string[]): void
  share(node: FileNode): void
  details(id: string): void
  newFolder(): void
  upload(): void
  link(node: FileNode): string
  copyLink(node: FileNode): void
  newTab(node: FileNode): void
  /** The Directory a node is shared through: itself, or the folder on screen for a File. */
  shareTarget(node: FileNode): FileNode | null
}

/** The context menu of one or several rows; items the rights forbid are left out. */
export function rowMenu(files: FilesModel, a: FileActions, node: FileNode, ids: readonly string[]): MenuEntry[] {
  const s = files.state
  const many = ids.length > 1
  const rights = rightsFor(node, s.folder)
  const inTrash = s.place.kind === 'trash'
  const dir = node['@type'] === 'Directory'
  const shareTarget = a.shareTarget(node)
  const canDeleteAll = ids.every((id) => {
    const n = files.nodes.get(id)
    return n === undefined || rightsFor(n, s.folder).mayDelete
  })
  return [
    !many && dir && { label: 'Open', icon: 'folder', hint: 'o', run: () => a.open(node) },
    !many &&
      !dir &&
      rights.mayRead &&
      node.blobId != null && { label: 'Download', icon: 'download', hint: 'd', run: () => a.download(node) },
    !many && { label: 'Open in new tab', run: () => a.newTab(node) },
    !many && { label: 'Copy link', icon: 'link', run: () => a.copyLink(node) },
    '-',
    !inTrash && !many && rights.mayRename && { label: 'Rename', hint: 'r', run: () => a.rename(node.id) },
    !inTrash && rights.mayRename && { label: 'Move to…', icon: 'move', hint: 'm', run: () => a.move(ids) },
    !inTrash && rights.mayRead && { label: 'Copy to…', icon: 'copy', hint: 'Shift+C', run: () => a.copy(ids) },
    !inTrash && rights.mayRead && { label: many ? 'Make copies' : 'Make a copy', run: () => a.duplicate(ids) },
    !many &&
      shareTarget !== null &&
      shareTarget.myRights?.mayShare === true && {
        label: dir ? 'Share…' : 'Share folder…',
        icon: 'share',
        hint: 's',
        run: () => a.share(shareTarget),
      },
    !many && { label: 'Details', icon: 'info', hint: 'i', run: () => a.details(node.id) },
    '-',
    inTrash && canDeleteAll && { label: 'Restore', icon: 'restore', hint: 'Shift+R', run: () => a.restore(ids) },
    canDeleteAll && {
      label: inTrash ? 'Delete forever' : 'Delete',
      icon: 'trash',
      hint: inTrash ? undefined : '#',
      danger: inTrash,
      run: () => (inTrash ? a.destroy(ids) : a.trash(ids)),
    },
  ]
}

/** The menu of the empty part of the list. */
export function backgroundMenu(a: FileActions, opts: { canAdd: boolean; selectAll(): void }): MenuEntry[] {
  return [
    opts.canAdd && { label: 'Upload files…', icon: 'upload', hint: 'Shift+U', run: () => a.upload() },
    opts.canAdd && { label: 'New folder', icon: 'newfolder', hint: 'c', run: () => a.newFolder() },
    '-',
    { label: 'Select all', hint: '* a', run: opts.selectAll },
  ]
}

export const nameOf = (node: FileNode | undefined): string => (node === undefined ? '' : safeText(node.name))
