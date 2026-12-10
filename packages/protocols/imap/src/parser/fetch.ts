import type { FetchItem, FetchModifiers, PartialRange, Section } from '../ast.ts'
import type { Ctx } from './context.ts'
import { Fail, type Reader } from './reader.ts'
import { partialRange } from './search.ts'

const SIMPLE = new Set([
  'UID',
  'FLAGS',
  'INTERNALDATE',
  'RFC822.SIZE',
  'ENVELOPE',
  'BODYSTRUCTURE',
  'BODY',
  'MODSEQ',
  'EMAILID',
  'THREADID',
  'SAVEDATE',
  'RFC822',
  'RFC822.HEADER',
  'RFC822.TEXT',
])

export const BASE_FETCH_ITEMS: readonly FetchItem['item'][] = [
  'UID',
  'FLAGS',
  'INTERNALDATE',
  'RFC822.SIZE',
  'ENVELOPE',
  'BODYSTRUCTURE',
  'BODY',
  'BODY[]',
  'RFC822',
  'RFC822.HEADER',
  'RFC822.TEXT',
  'BINARY[]',
  'BINARY.SIZE',
]

const MACROS: Record<string, readonly FetchItem[]> = {
  FAST: [{ item: 'FLAGS' }, { item: 'INTERNALDATE' }, { item: 'RFC822.SIZE' }],
  ALL: [{ item: 'FLAGS' }, { item: 'INTERNALDATE' }, { item: 'RFC822.SIZE' }, { item: 'ENVELOPE' }],
  FULL: [{ item: 'FLAGS' }, { item: 'INTERNALDATE' }, { item: 'RFC822.SIZE' }, { item: 'ENVELOPE' }, { item: 'BODY' }],
}

/** "ALL" / "FULL" / "FAST" / fetch-att / "(" fetch-att *(SP fetch-att) ")"; macros are expanded. */
export function fetchItems(r: Reader, ctx: Ctx): FetchItem[] {
  if (r.peek() === 0x28) return r.list(() => fetchAtt(r, ctx))
  const p = r.pos
  const name = r.name()
  const macro = MACROS[name]
  if (macro && r.peek() !== 0x5b) return [...macro]
  r.pos = p
  return [fetchAtt(r, ctx)]
}

function allowed(ctx: Ctx, item: FetchItem['item']): void {
  if (!ctx.fetchItems.has(item)) throw new Fail(`Unknown FETCH attribute ${item}`)
}

function fetchAtt(r: Reader, ctx: Ctx): FetchItem {
  const name = r.name()
  if (r.peek() === 0x5b) {
    if (name === 'BODY' || name === 'BODY.PEEK') {
      const section = bodySection(r)
      return withPartial({ item: 'BODY[]', section, peek: name === 'BODY.PEEK' }, r)
    }
    if (name === 'BINARY' || name === 'BINARY.PEEK' || name === 'BINARY.SIZE') {
      const section = binarySection(r)
      if (name === 'BINARY.SIZE') return { item: 'BINARY.SIZE', section }
      return withPartial({ item: 'BINARY[]', section, peek: name === 'BINARY.PEEK' }, r)
    }
    throw new Fail(`Unknown FETCH attribute ${name}`)
  }
  if (name === 'PREVIEW') {
    allowed(ctx, 'PREVIEW')
    const p = r.pos
    if (r.maybeSp() && r.peek() === 0x28) {
      const mods = r.list(() => r.word())
      if (mods.some((m) => m !== 'LAZY')) throw new Fail('Unknown PREVIEW modifier')
      return { item: 'PREVIEW', lazy: true }
    }
    r.pos = p
    return { item: 'PREVIEW', lazy: false }
  }
  if (!SIMPLE.has(name)) throw new Fail(`Unknown FETCH attribute ${name}`)
  allowed(ctx, name as FetchItem['item'])
  return { item: name } as FetchItem
}

function withPartial<T extends { item: 'BODY[]' | 'BINARY[]' }>(item: T, r: Reader): T & { partial?: PartialRange } {
  if (!r.maybe('<')) return item
  const offset = r.number64()
  r.char('.')
  const length = r.number64(true)
  r.char('>')
  return { ...item, partial: { offset, length } }
}

function parts(r: Reader): number[] {
  const part = [r.number(true)]
  while (r.peek() === 0x2e && r.peek(1) >= 0x30 && r.peek(1) <= 0x39) {
    r.pos++
    part.push(r.number(true))
  }
  return part
}

/** section = "[" [section-spec] "]" */
export function bodySection(r: Reader): Section {
  r.char('[')
  if (r.maybe(']')) return { part: [] }
  const c = r.peek()
  const part = c >= 0x30 && c <= 0x39 ? parts(r) : []
  if (part.length && !r.maybe('.')) {
    r.char(']')
    return { part }
  }
  const text = r.name()
  let section: Section
  if (text === 'HEADER' || text === 'TEXT' || (text === 'MIME' && part.length)) {
    section = { part, text }
  } else if (text === 'HEADER.FIELDS' || text === 'HEADER.FIELDS.NOT') {
    r.sp()
    section = { part, text, fields: r.list(() => r.astring()) }
  } else {
    throw new Fail('Invalid section')
  }
  r.char(']')
  return section
}

/** section-binary = "[" [section-part] "]" (RFC 3516) */
function binarySection(r: Reader): Section {
  r.char('[')
  if (r.maybe(']')) return { part: [] }
  const part = parts(r)
  r.char(']')
  return { part }
}

/** fetch-modifiers (RFC 4466): CHANGEDSINCE (RFC 7162 §3.1.4), VANISHED (§3.2.6). */
export function fetchModifiers(r: Reader, ctx: Ctx): FetchModifiers {
  const p = r.pos
  if (!r.maybeSp()) return {}
  if (r.peek() !== 0x28) {
    r.pos = p
    return {}
  }
  let changedSince: bigint | undefined
  let vanished = false
  let partial: [number, number] | undefined
  r.list(() => {
    const name = r.word()
    if (name === 'CHANGEDSINCE' && ctx.capabilities.has('CONDSTORE') && changedSince === undefined) {
      r.sp()
      changedSince = r.modseq()
    } else if (name === 'VANISHED' && ctx.capabilities.has('QRESYNC') && !vanished) {
      vanished = true
    } else if (name === 'PARTIAL' && ctx.capabilities.has('PARTIAL') && !partial) {
      r.sp()
      partial = partialRange(r)
    } else {
      throw new Fail(`Invalid FETCH modifier ${name}`)
    }
  })
  if (vanished && (!ctx.uid || changedSince === undefined)) throw new Fail('VANISHED needs UID FETCH with CHANGEDSINCE')
  return {
    ...(changedSince === undefined ? {} : { changedSince }),
    ...(vanished ? { vanished } : {}),
    ...(partial ? { partial } : {}),
  }
}
