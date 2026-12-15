/** The Markdown subset of docs/BENCHMARKS.md and docs/BENCHMARKS-BULK.md: headings, paragraphs, lists, pipe tables, code fences, images. */

export type Block =
  | { type: 'heading'; level: number; text: string }
  | { type: 'p'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'table'; head: string[]; rows: string[][] }
  | { type: 'code'; text: string }
  | { type: 'image'; alt: string; src: string }

const HEADING = /^(#{1,6}) (.*)$/
const IMAGE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/
const STARTS_BLOCK = /^(#{1,6} |```|\||- |!\[)/

function cells(line: string): string[] {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim())
}

export function parseBlocks(md: string): Block[] {
  const lines = md.split('\n')
  const blocks: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    const heading = HEADING.exec(line)
    const image = IMAGE.exec(line)
    if (line.trim() === '') {
      i++
    } else if (line.startsWith('```')) {
      const end = lines.indexOf('```', i + 1)
      if (end < 0) throw new Error(`unterminated code fence at line ${i + 1}`)
      blocks.push({ type: 'code', text: lines.slice(i + 1, end).join('\n') })
      i = end + 1
    } else if (heading) {
      blocks.push({ type: 'heading', level: (heading[1] as string).length, text: heading[2] as string })
      i++
    } else if (image) {
      blocks.push({ type: 'image', alt: image[1] as string, src: image[2] as string })
      i++
    } else if (line.startsWith('|')) {
      const rows: string[][] = []
      for (; lines[i]?.startsWith('|'); i++) rows.push(cells(lines[i] as string))
      // rows[1] is the `| --- |` delimiter row
      blocks.push({ type: 'table', head: rows[0] as string[], rows: rows.slice(2) })
    } else if (line.startsWith('- ')) {
      const items: string[] = []
      for (; lines[i]?.startsWith('- ') || lines[i]?.startsWith('  '); i++) {
        const l = lines[i] as string
        if (l.startsWith('- ')) items.push(l.slice(2))
        else items[items.length - 1] += ` ${l.trim()}`
      }
      blocks.push({ type: 'list', items })
    } else {
      const text = [line]
      for (i++; i < lines.length && (lines[i] as string).trim() !== '' && !STARTS_BLOCK.test(lines[i] as string); i++) {
        text.push(lines[i] as string)
      }
      blocks.push({ type: 'p', text: text.join(' ') })
    }
  }
  return blocks
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

const INLINE = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g

/** Inline Markdown to HTML; `href` maps each link target. */
export function inline(md: string, href: (target: string) => string = (t) => t): string {
  let out = ''
  let last = 0
  for (const m of md.matchAll(INLINE)) {
    out += escapeHtml(md.slice(last, m.index))
    const [, code, bold, text, target] = m
    if (code !== undefined) out += `<code>${escapeHtml(code)}</code>`
    else if (bold !== undefined) out += `<strong>${inline(bold, href)}</strong>`
    else out += `<a href="${escapeHtml(href(target as string))}">${inline(text as string, href)}</a>`
    last = m.index + m[0].length
  }
  return out + escapeHtml(md.slice(last))
}

/** Inline Markdown as plain text, for SVG labels. */
export function plain(md: string): string {
  return md.replace(/`|\*\*/g, '').replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
}

export function slug(text: string): string {
  return plain(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}
