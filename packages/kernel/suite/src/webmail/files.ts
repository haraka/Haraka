/** Files helpers with no DOM and no network: names, kinds, rights, error text, quota and list queries. */
import { collator, currentLocale } from 'haraka/i18n'
import { filesText } from './files.i18n.ts'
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
  if (name === '') return no(filesText.t('name.empty'))
  if (name === '.' || name === '..') return no(filesText.t('name.dots'))
  if (!name.isWellFormed()) return no(filesText.t('name.unstorable'))
  for (const ch of name) {
    const code = ch.codePointAt(0) as number
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return no(filesText.t('name.control'))
    if (ch === '/' || limits.forbiddenNameChars?.includes(ch))
      return no(filesText.t('name.forbiddenChar', { char: ch }))
  }
  if (name.endsWith('.') || name.endsWith(' ')) return no(filesText.t('name.trailing'))
  if (encoder.encode(name).length > limits.maxSizeFileNodeName) return no(filesText.t('name.tooLong'))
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

type KindKey =
  | 'kind.pdf'
  | 'kind.image'
  | 'kind.archive'
  | 'kind.text'
  | 'kind.spreadsheet'
  | 'kind.document'
  | 'kind.presentation'
  | 'kind.audio'
  | 'kind.video'
  | 'kind.file'
  | 'kind.folder'

export interface Kind {
  readonly label: string
  readonly icon: string
}

interface KindSpec {
  readonly key: KindKey
  readonly icon: string
}

const PDF: KindSpec = { key: 'kind.pdf', icon: 'file' }
const IMAGE: KindSpec = { key: 'kind.image', icon: 'image' }
const ARCHIVE: KindSpec = { key: 'kind.archive', icon: 'archive' }
const TEXT: KindSpec = { key: 'kind.text', icon: 'file' }
const SPREADSHEET: KindSpec = { key: 'kind.spreadsheet', icon: 'file' }
const DOCUMENT: KindSpec = { key: 'kind.document', icon: 'file' }
const PRESENTATION: KindSpec = { key: 'kind.presentation', icon: 'file' }
const AUDIO: KindSpec = { key: 'kind.audio', icon: 'file' }
const VIDEO: KindSpec = { key: 'kind.video', icon: 'file' }
const FILE: KindSpec = { key: 'kind.file', icon: 'file' }

const BY_EXTENSION: Readonly<Record<string, KindSpec>> = {
  pdf: PDF,
  png: IMAGE,
  jpg: IMAGE,
  jpeg: IMAGE,
  gif: IMAGE,
  webp: IMAGE,
  svg: IMAGE,
  heic: IMAGE,
  zip: ARCHIVE,
  gz: ARCHIVE,
  tar: ARCHIVE,
  '7z': ARCHIVE,
  txt: TEXT,
  md: TEXT,
  csv: SPREADSHEET,
  xlsx: SPREADSHEET,
  ods: SPREADSHEET,
  docx: DOCUMENT,
  odt: DOCUMENT,
  pptx: PRESENTATION,
  mp3: AUDIO,
  wav: AUDIO,
  flac: AUDIO,
  mp4: VIDEO,
  mov: VIDEO,
  mkv: VIDEO,
}

const BY_MEDIA_TYPE: readonly (readonly [prefix: string, kind: KindSpec])[] = [
  ['application/pdf', PDF],
  ['image/', IMAGE],
  ['text/', TEXT],
  ['audio/', AUDIO],
  ['video/', VIDEO],
]

/**
 * The words and icon for a node: by extension, then by media type. Display only: `mediaType` is what the uploader
 * claimed (draft-ietf-jmap-filenode §13.6) and never decides how bytes are shown.
 */
export function kindOf(name: string, mediaType: string | null | undefined, directory = false): Kind {
  if (directory) return { label: filesText.t('kind.folder'), icon: 'folder' }
  const ext = splitName(name).ext.slice(1).toLowerCase()
  const type = (mediaType ?? '').toLowerCase()
  const spec = BY_EXTENSION[ext] ?? BY_MEDIA_TYPE.find(([prefix]) => type.startsWith(prefix))?.[1] ?? FILE
  return { label: filesText.t(spec.key), icon: spec.icon }
}

/**
 * What the user may do with `node`: a Directory has its own rights (none known: only opening); a File takes its
 * folder's (draft-ietf-jmap-filenode §6); a File with no folder rights is a top-level File of the user's own.
 */
export function rightsFor(node: FileNode, folder: FileNodeRights | null): FileNodeRights {
  if (node['@type'] === 'Directory') return node.myRights ?? NO_RIGHTS
  return folder ?? ALL_RIGHTS
}

/**
 * New items may go into the place on screen: its rights (`folder`, still null while a folder loads) or, at the top
 * level, `mayCreateTopLevelFileNode`. The Trash and "Shared with me" take none.
 */
export function canAddHere(
  place: { readonly kind: 'folder'; readonly id: string | null } | { readonly kind: 'trash' | 'shared' },
  folder: FileNodeRights | null,
  limits: Pick<FileNodeCapability, 'mayCreateTopLevelFileNode'>,
): boolean {
  if (place.kind !== 'folder') return false
  return place.id === null ? limits.mayCreateTopLevelFileNode : folder?.mayAddChildren === true
}

/** A refusal in plain words. Names go through `safeText`. */
export function fileErrorText(
  err: Pick<SetError, 'type' | 'description' | 'properties'>,
  ctx: { readonly name?: string },
): string {
  const name = ctx.name === undefined ? undefined : safeText(ctx.name)
  const t = filesText.t
  const other = () => filesText.t('error.other', { detail: err.description ?? err.type })
  switch (err.type) {
    case 'alreadyExists':
      return name === undefined ? t('error.alreadyExists.unnamed') : t('error.alreadyExists.named', { name })
    case 'forbidden':
      return name === undefined ? t('error.forbidden.unnamed') : t('error.forbidden.named', { name })
    case 'overQuota':
      return name === undefined ? t('error.overQuota.unnamed') : t('error.overQuota.named', { name })
    case 'tooLarge':
      return name === undefined ? t('error.tooLarge.unnamed') : t('error.tooLarge.named', { name })
    case 'invalidProperties': {
      if (err.properties?.includes('name')) {
        const message = name === undefined ? t('error.badName.unnamed') : t('error.badName.named', { name })
        return err.description ? t('error.detail', { message, detail: err.description }) : message
      }
      if (err.properties?.includes('parentId'))
        return name === undefined ? t('error.badParent.unnamed') : t('error.badParent.named', { name })
      return other()
    }
    case 'nodeHasChildren':
      return name === undefined ? t('error.notEmpty.unnamed') : t('error.notEmpty.named', { name })
    case 'blobNotFound':
      return name === undefined ? t('error.uploadExpired.unnamed') : t('error.uploadExpired.named', { name })
    case 'notFound':
    case 'willDestroy':
      return name === undefined ? t('error.gone.unnamed') : t('error.gone.named', { name })
    case 'serverUnavailable':
      return t('error.busy')
    case 'network':
      return t('error.network')
    default:
      return other()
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
    .toSorted((a, b) => collator(currentLocale()).compare(a.name, b.name))
}

/** How full the storage is: a warning from 90%, an error when nothing is left. */
export function quotaLevel(quota: { readonly used: number; readonly limit: number } | null): 'ok' | 'near' | 'full' {
  if (quota === null || quota.limit <= 0) return 'ok'
  if (quota.used >= quota.limit) return 'full'
  return quota.used >= quota.limit * 0.9 ? 'near' : 'ok'
}
