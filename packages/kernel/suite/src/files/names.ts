import {
  FORBIDDEN_NAME_CHARS,
  MAX_DEPTH,
  MAX_NAME_BYTES,
  MAX_PATH_BYTES,
  SHARED_WITH_ME_NAME,
  TRASH_NAME,
} from './limits.ts'

/** Why a name or path is refused. Adapters map it to their wire error: JMAP `invalidProperties`, WebDAV `h:invalid-name`. */
export type NameProblem =
  /** `""`, `.` or `..`. */
  | 'empty-or-dot'
  | 'not-nfc'
  /** A lone surrogate, U+FFFE or U+FFFF. */
  | 'ill-formed'
  /** A C0 or C1 control, DEL, or an invisible or line-breaking character (U+FEFF, U+2028, U+2029). */
  | 'control-character'
  /** `/` or one of `FORBIDDEN_NAME_CHARS`. */
  | 'forbidden-character'
  /** Windows drops a trailing dot or space, so such a name cannot be used from there. */
  | 'trailing-dot-or-space'
  | 'too-long'
  /** A top-level name the store keeps for `Trash` or the virtual `Shared with me` folder. */
  | 'reserved'

export type PathProblem = 'too-deep' | 'path-too-long'

const encoder = new TextEncoder()

export const nameBytes = (name: string): number => encoder.encode(name).length

/** The stored form. WebDAV adapters call it on every decoded path segment (macOS sends NFD); JMAP rejects non-NFC. */
export const normalizeName = (name: string): string => name.normalize('NFC')

/**
 * The uniqueness key: full case folding as far as JS offers it. Upper-then-lower folds `ß`, `ſ` and final sigma like
 * Unicode case folding; the Turkish dotless/dotted i and a few title-case digraphs differ from `CaseFolding.txt`.
 */
export const foldName = (name: string): string => name.toUpperCase().toLowerCase().normalize('NFC')

function codePointProblem(code: number): 'control-character' | 'ill-formed' | null {
  if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return 'control-character'
  // invisible or line-breaking: a name that reads as another
  if (code === 0xfeff || code === 0x2028 || code === 0x2029) return 'control-character'
  if (code === 0xfffe || code === 0xffff) return 'ill-formed'
  return null
}

/**
 * Null when `name` may be stored. Rules of draft-ietf-jmap-filenode-22 §3.1.1 and §11.3, strictest first. `topLevel`
 * also refuses the reserved names; the engine seeds `Trash` without asking.
 */
export function validateName(name: string, opts: { readonly topLevel?: boolean } = {}): NameProblem | null {
  if (name === '' || name === '.' || name === '..') return 'empty-or-dot'
  if (!name.isWellFormed()) return 'ill-formed'
  if (name !== normalizeName(name)) return 'not-nfc'
  if (nameBytes(name) > MAX_NAME_BYTES) return 'too-long'
  for (const ch of name) {
    const code = ch.codePointAt(0) as number
    const bad = codePointProblem(code)
    if (bad) return bad
    if (ch === '/' || FORBIDDEN_NAME_CHARS.includes(ch)) return 'forbidden-character'
  }
  if (name.endsWith('.') || name.endsWith(' ')) return 'trailing-dot-or-space'
  if (opts.topLevel) {
    const key = foldName(name)
    if (key === foldName(TRASH_NAME) || key === foldName(SHARED_WITH_ME_NAME)) return 'reserved'
  }
  return null
}

/** The names from the root's child down to the node. A node has at most `MAX_DEPTH - 1` ancestors. */
export function validatePath(names: readonly string[]): PathProblem | null {
  if (names.length > MAX_DEPTH) return 'too-deep'
  let bytes = Math.max(0, names.length - 1)
  for (const name of names) bytes += nameBytes(name)
  return bytes > MAX_PATH_BYTES ? 'path-too-long' : null
}

/**
 * Operating-system and Office debris that clients create and delete on every save. WebDAV DELETE destroys such a name
 * instead of moving it to Trash; a JMAP destroy of one does the same.
 */
export function isTransientName(name: string): boolean {
  if (name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini') return true
  if (name.startsWith('._') || name.startsWith('~$')) return true
  if (name.startsWith('.~lock.') && name.endsWith('#')) return true
  return name.endsWith('.tmp') || name.endsWith('.swp')
}

/** macOS and Windows shell clutter, compared by `foldName`. `._*` (AppleDouble) is matched by prefix. */
const SCRATCH_NAMES: ReadonlySet<string> = new Set(
  [
    '.DS_Store',
    '.Spotlight-V100',
    '.Trashes',
    '.fseventsd',
    '.TemporaryItems',
    '.apdisk',
    '.metadata_never_index',
    'Thumbs.db',
    'desktop.ini',
  ].map(foldName),
)

/**
 * Finder and Windows shell clutter that WebDAV keeps out of the file tree (dav/files/scratch.ts). Office lock files
 * (`~$*`, `.~lock.*#`) are absent on purpose: they must exist as real files while a document is open.
 */
export const isScratchName = (name: string): boolean => name.startsWith('._') || SCRATCH_NAMES.has(foldName(name))

/**
 * The `n`th automatic name for a taken `name` (n >= 2): `<stem> (n).<ext>`, the extension being what follows the last
 * dot of a file name that has a stem. The stem is cut so the result still passes `validateName`. A caller tries n = 2, 3, ...
 * until the folded name is free.
 */
export function numberedName(name: string, n: number, opts: { readonly directory: boolean }): string {
  const dot = name.lastIndexOf('.')
  const extension = !opts.directory && dot > 0 ? name.slice(dot) : ''
  const suffix = ` (${n})${extension}`
  // an extension that leaves no room for one more character of stem is treated as part of the stem
  const room = MAX_NAME_BYTES - nameBytes(suffix)
  const [stem, tail] = room >= 4 ? [name.slice(0, name.length - extension.length), suffix] : [name, ` (${n})`]
  let cut = [...stem]
  while (cut.length > 1 && nameBytes(cut.join('')) + nameBytes(tail) > MAX_NAME_BYTES) cut = cut.slice(0, -1)
  return `${cut.join('')}${tail}`
}
