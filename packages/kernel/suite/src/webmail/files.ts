/** Files helpers with no DOM and no network: names, kinds, rights, error text, quota and list queries. */
import type { FileNode, FileNodeCapability, FileNodeRights, Quota, SetError } from './jmap/types.ts'

/** What the list asks of each node (`FileNode/get properties`). */
export const LIST_PROPERTIES = [
  'name',
  'parentId',
  'size',
  'mediaType',
  'created',
  'modified',
  'blobId',
  'role',
  'myRights',
  'isSubscribed',
  'shareWith',
] as const

export const NO_RIGHTS: FileNodeRights = {
  mayRead: false,
  mayAddChildren: false,
  mayRename: false,
  mayDelete: false,
  mayModifyContent: false,
  mayShare: false,
}

export const ALL_RIGHTS: FileNodeRights = {
  mayRead: true,
  mayAddChildren: true,
  mayRename: true,
  mayDelete: true,
  mayModifyContent: true,
  mayShare: true,
}

const encoder = new TextEncoder()

/** The name the user may send: trimmed and NFC (a Mac sends NFD), or why it cannot be used. */
export function validateName(
  raw: string,
  limits: Pick<FileNodeCapability, 'maxSizeFileNodeName' | 'forbiddenNameChars'>,
): { readonly ok: true; readonly name: string } | { readonly ok: false; readonly reason: string } {
  const name = raw.trim().normalize('NFC')
  const no = (reason: string) => ({ ok: false as const, reason })
  if (name === '') return no('A name cannot be empty.')
  if (name === '.' || name === '..') return no('“.” and “..” cannot be used as names.')
  if (!name.isWellFormed()) return no('The name has a character that cannot be stored.')
  for (const ch of name) {
    const code = ch.codePointAt(0) as number
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return no('A name cannot contain control characters.')
    if (ch === '/' || limits.forbiddenNameChars?.includes(ch)) return no(`A name cannot contain “${ch}”.`)
  }
  if (name.endsWith('.') || name.endsWith(' ')) return no('A name cannot end with a dot or a space.')
  if (encoder.encode(name).length > limits.maxSizeFileNodeName) return no('That name is too long.')
  return { ok: true, name }
}

/** `ext` keeps its dot; a leading dot does not start an extension. */
export function splitName(name: string): { readonly stem: string; readonly ext: string } {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: '' }
}

const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u

/**
 * A name for display: bidi overrides, zero-width and control characters become visible markers, so
 * `invoice‮fdp.exe` cannot pose as a PDF. Only the rename field and requests carry the raw name.
 */
export function safeText(name: string): string {
  let out = ''
  for (const ch of name) {
    out += HIDDEN.test(ch) ? `‹U+${(ch.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}›` : ch
  }
  return out
}

/** `text` cut to `max` characters with an ellipsis. */
export function truncate(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

export interface Kind {
  readonly label: string
  readonly icon: string
}

const BY_EXTENSION: Readonly<Record<string, Kind>> = {
  pdf: { label: 'PDF document', icon: 'file' },
  png: { label: 'Image', icon: 'image' },
  jpg: { label: 'Image', icon: 'image' },
  jpeg: { label: 'Image', icon: 'image' },
  gif: { label: 'Image', icon: 'image' },
  webp: { label: 'Image', icon: 'image' },
  svg: { label: 'Image', icon: 'image' },
  heic: { label: 'Image', icon: 'image' },
  zip: { label: 'Archive', icon: 'archive' },
  gz: { label: 'Archive', icon: 'archive' },
  tar: { label: 'Archive', icon: 'archive' },
  '7z': { label: 'Archive', icon: 'archive' },
  txt: { label: 'Text', icon: 'file' },
  md: { label: 'Text', icon: 'file' },
  csv: { label: 'Spreadsheet', icon: 'file' },
  xlsx: { label: 'Spreadsheet', icon: 'file' },
  ods: { label: 'Spreadsheet', icon: 'file' },
  docx: { label: 'Document', icon: 'file' },
  odt: { label: 'Document', icon: 'file' },
  pptx: { label: 'Presentation', icon: 'file' },
  mp3: { label: 'Audio', icon: 'file' },
  wav: { label: 'Audio', icon: 'file' },
  flac: { label: 'Audio', icon: 'file' },
  mp4: { label: 'Video', icon: 'file' },
  mov: { label: 'Video', icon: 'file' },
  mkv: { label: 'Video', icon: 'file' },
}

const BY_MEDIA_TYPE: readonly (readonly [prefix: string, kind: Kind])[] = [
  ['application/pdf', { label: 'PDF document', icon: 'file' }],
  ['image/', { label: 'Image', icon: 'image' }],
  ['text/', { label: 'Text', icon: 'file' }],
  ['audio/', { label: 'Audio', icon: 'file' }],
  ['video/', { label: 'Video', icon: 'file' }],
]

const FILE: Kind = { label: 'File', icon: 'file' }

/**
 * The words and icon for a node: by extension, then by media type. Display only: `mediaType` is what the uploader
 * claimed (draft-ietf-jmap-filenode §13.6) and never decides how bytes are shown.
 */
export function kindOf(name: string, mediaType: string | null | undefined, directory = false): Kind {
  if (directory) return { label: 'Folder', icon: 'folder' }
  const ext = splitName(name).ext.slice(1).toLowerCase()
  const byExt = BY_EXTENSION[ext]
  if (byExt !== undefined) return byExt
  const type = (mediaType ?? '').toLowerCase()
  return BY_MEDIA_TYPE.find(([prefix]) => type.startsWith(prefix))?.[1] ?? FILE
}

/**
 * What the user may do with `node`: a Directory has its own rights (none known: only opening); a File takes its
 * folder's (draft-ietf-jmap-filenode §6); a File with no folder rights is a top-level File of the user's own.
 */
export function rightsFor(node: FileNode, folder: FileNodeRights | null): FileNodeRights {
  if (node['@type'] === 'Directory') return node.myRights ?? NO_RIGHTS
  return folder ?? ALL_RIGHTS
}

/** New items may go into the folder on screen (`folder`; null at the top level, which `mayCreateTopLevelFileNode` governs). */
export function canAddHere(
  folder: FileNodeRights | null,
  limits: Pick<FileNodeCapability, 'mayCreateTopLevelFileNode'>,
): boolean {
  return folder === null ? limits.mayCreateTopLevelFileNode : folder.mayAddChildren
}

/** A refusal in plain words. Names go through `safeText`. */
export function fileErrorText(
  err: Pick<SetError, 'type' | 'description' | 'properties'>,
  ctx: { readonly name?: string },
): string {
  const n = ctx.name === undefined ? undefined : `“${safeText(ctx.name)}”`
  const it = n ?? 'This item'
  switch (err.type) {
    case 'alreadyExists':
      return n === undefined ? 'An item with that name already exists here.' : `A file named ${n} already exists here.`
    case 'forbidden':
      return `You are not allowed to do that with ${n ?? 'this item'}.`
    case 'overQuota':
      return `Not enough storage for ${n ?? 'this item'}. Delete files or empty the Trash.`
    case 'tooLarge':
      return `${it} is too large for this server.`
    case 'invalidProperties':
      if (err.properties?.includes('name')) return `${it} cannot be used as a name. ${err.description ?? ''}`.trim()
      if (err.properties?.includes('parentId')) return `${it} cannot go there.`
      return err.description ?? err.type
    case 'nodeHasChildren':
      return `${it} is not empty.`
    case 'blobNotFound':
      return `The upload of ${n ?? 'the file'} expired. Upload it again.`
    case 'notFound':
    case 'willDestroy':
      return `${it} no longer exists.`
    case 'serverUnavailable':
      return 'The server is busy. Try again.'
    case 'network':
      return 'Cannot reach the server'
    default:
      return err.description ?? err.type
  }
}

/** Octets used and the limit of the quota that covers files; `shared` when mail counts against it too. */
export function fileQuota(list: readonly Quota[]): { used: number; limit: number; shared: boolean } | null {
  const octets = list.filter((q) => q.resourceType === 'octets' && q.types.includes('FileNode'))
  const q = octets.reduce<Quota | undefined>(
    (a, b) => (a === undefined || b.hardLimit - b.used < a.hardLimit - a.used ? b : a),
    undefined,
  )
  return q === undefined ? null : { used: q.used, limit: q.hardLimit, shared: q.types.includes('Email') }
}

export type Place = { readonly kind: 'folder'; readonly id: string | null } | { readonly kind: 'trash' }

/** The `FileNode/query` filter of a screen: My files (top level without the Trash), a folder, or the Trash; `nameMatch` narrows it. */
/** A `FileNode/query` filter (draft-ietf-jmap-filenode §3.6.1). */
export type FileFilter = Readonly<Record<string, unknown>>

export function folderFilter(place: Place, trashId: string | null, name: string): FileFilter | null {
  let base: FileFilter | null
  if (place.kind === 'trash') base = trashId === null ? null : { parentId: trashId }
  else if (place.id === null)
    base = { operator: 'AND', conditions: [{ isTopLevel: true }, { operator: 'NOT', conditions: [{ role: 'trash' }] }] }
  else base = { parentId: place.id }
  const q = name.trim()
  if (base === null || q === '') return base
  return { operator: 'AND', conditions: [base, { nameMatch: `*${q}*` }] }
}

export type FilesSort = 'name' | 'modified' | 'size' | 'kind' | 'created'

const UNICODE = 'i;unicode-casemap'

/** Folders first (draft-ietf-jmap-filenode §3.6.2: Directories, then Files), then the chosen property, then by name. */
export function sortComparators(
  sort: FilesSort,
  ascending: boolean,
  unicodeCollation: boolean,
): { property: string; isAscending?: boolean; collation?: string }[] {
  const byName = (isAscending: boolean) => ({
    property: 'name',
    isAscending,
    ...(unicodeCollation ? { collation: UNICODE } : {}),
  })
  const first = { property: 'nodeType' }
  if (sort === 'name') return [first, byName(ascending)]
  const property = sort === 'kind' ? 'mediaType' : sort
  return [first, { property, isAscending: ascending }, byName(true)]
}

/**
 * The folders to list under "Shared with me": the ones the user may read whose parent the user may not (or that have
 * none). `folders` are all the Directories the user can discover in another person's account.
 */
export function shareRoots(folders: readonly FileNode[]): FileNode[] {
  const byId = new Map(folders.map((f) => [f.id, f]))
  return folders
    .filter((f) => f.role !== 'trash' && f.myRights?.mayRead === true)
    .filter((f) => f.parentId === null || byId.get(f.parentId)?.myRights?.mayRead !== true)
    .toSorted((a, b) => a.name.localeCompare(b.name))
}

/** How full the storage is: a warning from 90%, an error when nothing is left. */
export function quotaLevel(quota: { readonly used: number; readonly limit: number } | null): 'ok' | 'near' | 'full' {
  if (quota === null || quota.limit <= 0) return 'ok'
  if (quota.used >= quota.limit) return 'full'
  return quota.used >= quota.limit * 0.9 ? 'near' : 'ok'
}
