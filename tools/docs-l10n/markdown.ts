import { createHash } from 'node:crypto'
import { plain } from './inline.ts'

// A line-oriented reading of the Markdown the docs use: front matter, headings, fenced code, paragraphs, list items,
// quotes, table rows and HTML lines. Every scan is an index loop, linear in the text; the one regex tests a single character.

export interface Heading {
  readonly kind: 'heading'
  readonly line: number
  readonly level: number
  /** The heading text without a trailing `{#id}`. */
  readonly text: string
  /** The explicit `{#id}` or the GitHub slug of the text; unique within the page. */
  readonly id: string
}

export interface Code {
  readonly kind: 'code'
  readonly line: number
  readonly lang: string
  readonly code: string
}

export interface Row {
  readonly kind: 'row'
  readonly line: number
  readonly cells: readonly string[]
  readonly separator: boolean
}

export interface Text {
  readonly kind: 'paragraph' | 'item' | 'quote' | 'html'
  readonly line: number
  /** The lines of the block joined by single spaces, without list or quote markers. */
  readonly text: string
}

export type Block = Heading | Code | Row | Text

export interface Doc {
  /** Front matter lines between the `---` fences, undefined without front matter. */
  readonly frontMatter: string | undefined
  readonly blocks: readonly Block[]
}

const isSpace = (c: string | undefined) => c === ' ' || c === '\t'

/** Collapses runs of plain white space to one space and trims; a no-break space is text and stays. */
export function collapse(text: string): string {
  let out = ''
  let gap = false
  for (const c of text) {
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') gap = out !== ''
    else {
      if (gap) out += ' '
      gap = false
      out += c
    }
  }
  return out
}

/** Collapses runs of white space (no-break spaces included) to one space and trims. */
export function squash(text: string): string {
  let out = ''
  let gap = false
  for (const c of text) {
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\u00a0' || c === '\u202f') gap = out !== ''
    else {
      if (gap) out += ' '
      gap = false
      out += c
    }
  }
  return out
}

const fenceOf = (line: string): { indent: number; mark: string; length: number; info: string } | undefined => {
  let indent = 0
  while (isSpace(line[indent])) indent++
  const mark = line[indent]
  if (mark !== '`' && mark !== '~') return undefined
  let length = 0
  while (line[indent + length] === mark) length++
  if (length < 3) return undefined
  const info = line.slice(indent + length).trim()
  if (mark === '`' && info.includes('`')) return undefined
  return { indent, mark, length, info }
}

const headingOf = (line: string): { level: number; text: string } | undefined => {
  let level = 0
  while (line[level] === '#') level++
  if (level < 1 || level > 6 || !isSpace(line[level])) return undefined
  let text = line.slice(level).trim()
  let end = text.length
  while (end > 0 && text[end - 1] === '#') end--
  if (end < text.length && (end === 0 || isSpace(text[end - 1]))) text = text.slice(0, end).trim()
  return { level, text }
}

const EXPLICIT_ID = ' {#'

/** `## Title {#id}` into its text and id. */
function splitId(text: string): { text: string; id: string | undefined } {
  const at = text.lastIndexOf(EXPLICIT_ID)
  if (at < 0 || !text.endsWith('}')) return { text, id: undefined }
  const id = text.slice(at + EXPLICIT_ID.length, -1)
  if (id === '' || id.includes(' ')) return { text, id: undefined }
  return { text: text.slice(0, at).trim(), id }
}

const markerLength = (line: string): number => {
  let i = 0
  while (isSpace(line[i])) i++
  const c = line[i]
  if ((c === '-' || c === '*' || c === '+') && isSpace(line[i + 1])) return i + 2
  let j = i
  while (line[j] !== undefined && (line[j] as string) >= '0' && (line[j] as string) <= '9') j++
  if (j > i && j - i < 10 && (line[j] === '.' || line[j] === ')') && isSpace(line[j + 1])) return j + 2
  return 0
}

const isRule = (line: string): boolean => {
  const t = line.trim()
  const c = t[0]
  if (t.length < 3 || (c !== '-' && c !== '*' && c !== '_')) return false
  for (const ch of t) if (ch !== c && ch !== ' ') return false
  return true
}

/** The cells of a table line; `\|` stays inside its cell. */
export function cellsOf(line: string): string[] {
  const t = line.trim()
  const cells: string[] = []
  let cell = ''
  for (let i = t.startsWith('|') ? 1 : 0; i < t.length; i++) {
    const c = t[i] as string
    if (c === '\\' && t[i + 1] === '|') {
      cell += '|'
      i++
    } else if (c === '|') {
      cells.push(cell.trim())
      cell = ''
    } else cell += c
  }
  if (cell.trim() !== '') cells.push(cell.trim())
  return cells
}

const isSeparatorCell = (cell: string): boolean => {
  if (!cell.includes('-')) return false
  for (const c of cell) if (c !== '-' && c !== ':') return false
  return true
}

/** GitHub's slug of a heading's plain text. */
export function slug(text: string): string {
  let out = ''
  for (const c of text.toLowerCase()) {
    if (c === ' ') out += '-'
    else if (c === '-' || c === '_' || /[\p{L}\p{N}\p{M}]/u.test(c)) out += c
  }
  return out
}

export function parse(source: string): Doc {
  const lines = source.replaceAll('\r\n', '\n').split('\n')
  let start = 0
  let frontMatter: string | undefined
  if (lines[0]?.trimEnd() === '---') {
    const end = lines.indexOf('---', 1)
    if (end > 0) {
      frontMatter = lines.slice(1, end).join('\n')
      start = end + 1
    }
  }
  const blocks: Block[] = []
  const seen = new Map<string, number>()
  let open: { kind: Text['kind']; line: number; parts: string[] } | undefined
  const flush = () => {
    if (open) blocks.push({ kind: open.kind, line: open.line, text: collapse(open.parts.join(' ')) })
    open = undefined
  }
  const unique = (id: string): string => {
    const n = seen.get(id) ?? 0
    seen.set(id, n + 1)
    return n === 0 ? id : `${id}-${n}`
  }
  for (let i = start; i < lines.length; i++) {
    const line = lines[i] as string
    const lineNo = i + 1
    const fence = fenceOf(line)
    if (fence) {
      flush()
      const body: string[] = []
      let j = i + 1
      for (; j < lines.length; j++) {
        const next = lines[j] as string
        const close = fenceOf(next)
        if (close && close.mark === fence.mark && close.length >= fence.length && close.info === '') break
        body.push(next.startsWith(' '.repeat(fence.indent)) ? next.slice(fence.indent) : next.trimStart())
      }
      blocks.push({ kind: 'code', line: lineNo, lang: fence.info.split(' ')[0] as string, code: body.join('\n') })
      i = j
      continue
    }
    if (line.trim() === '') {
      flush()
      continue
    }
    const heading = headingOf(line.trimStart())
    if (heading && line.length - line.trimStart().length < 4) {
      flush()
      const { text, id } = splitId(heading.text)
      blocks.push({ kind: 'heading', line: lineNo, level: heading.level, text, id: unique(id ?? slug(plain(text))) })
      continue
    }
    if (isRule(line)) {
      flush()
      continue
    }
    if (line.trimStart().startsWith('|')) {
      flush()
      const cells = cellsOf(line)
      blocks.push({ kind: 'row', line: lineNo, cells, separator: cells.length > 0 && cells.every(isSeparatorCell) })
      continue
    }
    const marker = markerLength(line)
    if (marker > 0) {
      flush()
      open = { kind: 'item', line: lineNo, parts: [line.slice(marker)] }
      continue
    }
    const trimmed = line.trimStart()
    if (trimmed.startsWith('>')) {
      const text = trimmed.slice(1).trim()
      if (open?.kind === 'quote') open.parts.push(text)
      else {
        flush()
        open = { kind: 'quote', line: lineNo, parts: [text] }
      }
      continue
    }
    if (open) open.parts.push(line.trim())
    else open = { kind: trimmed.startsWith('<') ? 'html' : 'paragraph', line: lineNo, parts: [line.trim()] }
  }
  flush()
  return { frontMatter, blocks }
}

export const headings = (doc: Doc): Heading[] => doc.blocks.filter((b): b is Heading => b.kind === 'heading')
export const codeBlocks = (doc: Doc): Code[] => doc.blocks.filter((b): b is Code => b.kind === 'code')

/** The tables of a page: runs of table rows. */
export function tables(doc: Doc): { line: number; columns: number; rows: number }[] {
  const out: { line: number; columns: number; rows: number }[] = []
  let run: Row[] = []
  const end = () => {
    const [head] = run
    if (head) out.push({ line: head.line, columns: head.cells.length, rows: run.filter((r) => !r.separator).length })
    run = []
  }
  for (const b of doc.blocks) {
    if (b.kind === 'row') run.push(b)
    else end()
  }
  end()
  return out
}

export const SECTIONLESS = '_preamble'

const textOfBlock = (b: Block): string => {
  switch (b.kind) {
    case 'heading':
      return `${'#'.repeat(b.level)} ${collapse(b.text)} {#${b.id}}`
    case 'code':
      return `\`\`\`${b.lang}\n${b.code}\n\`\`\``
    case 'row':
      return `| ${b.cells.map(collapse).join(' | ')}`
    default:
      return `${b.kind}: ${b.text}`
  }
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12)

export interface Hashes {
  readonly sourceHash: string
  /** Hash per section, in page order: a section runs from a `#` or `##` heading to the next one. */
  readonly sections: ReadonlyMap<string, string>
}

/** The hash of a page's translatable text: block text with line wrapping and indentation removed. */
export function hashes(doc: Doc): Hashes {
  const sections = new Map<string, string[]>()
  let current = SECTIONLESS
  for (const b of doc.blocks) {
    if (b.kind === 'heading' && b.level <= 2) current = b.id
    const list = sections.get(current) ?? []
    list.push(textOfBlock(b))
    sections.set(current, list)
  }
  return {
    sourceHash: sha(doc.blocks.map(textOfBlock).join('\n')),
    sections: new Map([...sections].map(([id, list]) => [id, sha(list.join('\n'))])),
  }
}

/** The blocks of each section, keyed as `hashes()` keys them. */
export function sectionsOf(doc: Doc): Map<string, Block[]> {
  const sections = new Map<string, Block[]>()
  let current = SECTIONLESS
  for (const b of doc.blocks) {
    if (b.kind === 'heading' && b.level <= 2) current = b.id
    const list = sections.get(current) ?? []
    list.push(b)
    sections.set(current, list)
  }
  return sections
}
