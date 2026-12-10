import { bodyStructure } from './bodystructure.ts'
import { decodeWords } from './encoded-word.ts'
import { envelope } from './envelope.ts'
import { all, last } from './header.ts'
import type { Envelope } from './imap-shapes.ts'
import type { IndexBuilder, IndexedText, IndexMeta, MessageIndex } from './index-schema.ts'
import { MESSAGE_INDEX_VERSION } from './index-schema.ts'
import { jmapLists, jmapPart, partName } from './jmap.ts'
import { sortKeys, threadKeys } from './keys.ts'
import type { MimeLimits } from './mime.ts'
import { paramValue } from './params.ts'
import { type BodySink, DEFAULT_LIMITS, MimeParser, type Node } from './parser.ts'
import { languages, toMimePart } from './part.ts'
import { decodeText, htmlToText, preview } from './text.ts'
import { type TransferDecoder, transferDecoder } from './transfer.ts'

/** Decoded body bytes kept per text part and in total, for preview and the search text. */
export const TEXT_LIMITS = { perPart: 256 * 1024, total: 1024 * 1024 }

interface Leaf {
  decoder: TransferDecoder
  decoded: number
  text: Uint8Array[]
  kept: number
}

/** Collects decoded text of text/* leaves (bounded) and every leaf's decoded size. */
class TextSink implements BodySink {
  readonly leaves = new Map<Node, Leaf>()
  readonly sizes = new Map<Node, number>()
  kept = 0
  truncated = false

  #leaf(node: Node): Leaf {
    let leaf = this.leaves.get(node)
    if (!leaf) {
      leaf = { decoder: transferDecoder(node.encoding), decoded: 0, text: [], kept: 0 }
      this.leaves.set(node, leaf)
    }
    return leaf
  }

  #keep(node: Node, leaf: Leaf, bytes: Uint8Array): void {
    leaf.decoded += bytes.length
    if (!node.mediaType.startsWith('text/') || !bytes.length) return
    const room = Math.min(TEXT_LIMITS.perPart - leaf.kept, TEXT_LIMITS.total - this.kept)
    if (bytes.length > room) this.truncated = true
    const kept = bytes.subarray(0, Math.max(0, room))
    if (!kept.length) return
    leaf.text.push(kept.slice())
    leaf.kept += kept.length
    this.kept += kept.length
  }

  body(node: Node, bytes: Uint8Array): void {
    const leaf = this.#leaf(node)
    this.#keep(node, leaf, leaf.decoder.push(bytes))
  }

  end(node: Node): void {
    if (node.kind !== 'leaf') return
    const leaf = this.#leaf(node)
    this.#keep(node, leaf, leaf.decoder.end())
    if (leaf.decoder.bad) node.problems.add('bad-encoding')
    this.sizes.set(node, leaf.decoded)
  }

  text(node: Node): string {
    const leaf = this.leaves.get(node)
    const bytes = leaf ? Buffer.concat(leaf.text) : new Uint8Array(0)
    const text = decodeText(bytes, paramValue(node.contentType?.params ?? [], 'charset'))
    return node.mediaType === 'text/html' ? htmlToText(text) : text
  }
}

function walk(node: Node, visit: (n: Node) => void): void {
  visit(node)
  for (const c of node.children) walk(c, visit)
  if (node.message) walk(node.message, visit)
}

/** Text of the text/* parts inside embedded messages, which SEARCH BODY/TEXT also match (RFC 9051 §6.4.4). */
function embeddedText(root: Node, sink: TextSink): string[] {
  const out: string[] = []
  const visit = (n: Node, embedded: boolean) => {
    if (embedded && n.kind === 'leaf' && n.mediaType.startsWith('text/')) out.push(sink.text(n))
    for (const c of n.children) visit(c, embedded)
    if (n.message) visit(n.message, true)
  }
  visit(root, false)
  return out
}

class Builder implements IndexBuilder {
  readonly #sink = new TextSink()
  readonly #parser: MimeParser
  #size = 0

  constructor(limits: MimeLimits) {
    this.#parser = new MimeParser(limits, this.#sink)
  }

  push(chunk: Uint8Array): void {
    this.#size += chunk.length
    this.#parser.push(chunk)
  }

  end(meta: IndexMeta): MessageIndex {
    const root = this.#parser.end()
    const sink = this.#sink
    const env = envelope(root.fields)
    const jmapRoot = jmapPart(root, meta.blob, sink.sizes)
    const lists = jmapLists(jmapRoot)
    const nodes = new Map<string, Node>()
    const charsets = new Set<string>()
    const langs = new Set<string>()
    let damaged = false
    const visible = (n: Node) => {
      nodes.set(n.section || '1', n)
      for (const c of n.children) visible(c)
    }
    visible(root)
    walk(root, (n) => {
      const charset = paramValue(n.contentType?.params ?? [], 'charset')
      if (charset) charsets.add(charset.toLowerCase())
      for (const l of languages(n.fields) ?? []) langs.add(l)
      if (n.problems.size) damaged = true
    })
    const textOf = (partId: string | null) => sink.text(nodes.get(partId as string) as Node)
    const firstText = [...lists.textBody, ...lists.htmlBody].find((p) => p.type.startsWith('text/'))
    const decoded = (name: string) =>
      all(root.fields, name)
        .map((f) => decodeWords(f.value))
        .join(', ')
    // SEARCH FROM/TO/CC/BCC also match the parsed form (RFC 9051 §6.4.4: comments and folding removed)
    const addresses = (name: string, list: Envelope['from']) =>
      [
        decoded(name),
        ...(list ?? []).flatMap((a) =>
          a.host === null ? [] : [`${a.name === null ? '' : `${decodeWords(a.name)} `}<${a.mailbox}@${a.host}>`],
        ),
      ].join('\n')
    const bodyParts = [...new Set([...lists.textBody, ...lists.htmlBody])].filter((p) => p.type.startsWith('text/'))
    const text: IndexedText = {
      subject: decodeWords(env.subject ?? ''),
      from: addresses('from', env.from),
      to: addresses('to', env.to),
      cc: addresses('cc', env.cc),
      bcc: addresses('bcc', env.bcc),
      headers: root.fields.map((f) => ({ name: f.name, value: decodeWords(f.value) })),
      body: [...bodyParts.map((p) => textOf(p.partId)), ...embeddedText(root, sink)].join('\n'),
      attachmentNames: lists.attachments.flatMap((p) => {
        const name = partName(nodes.get(p.partId as string) as Node)
        return name === null ? [] : [name]
      }),
      languages: [...langs],
      truncated: sink.truncated,
    }
    return {
      version: MESSAGE_INDEX_VERSION,
      blob: meta.blob,
      size: this.#size,
      header: { start: root.header.start, end: root.header.end },
      root: toMimePart(root),
      envelope: env,
      bodyStructure: bodyStructure(root),
      jmap: {
        bodyStructure: jmapRoot,
        textBody: lists.textBody.map((p) => p.partId as string),
        htmlBody: lists.htmlBody.map((p) => p.partId as string),
        attachments: lists.attachments.map((p) => p.partId as string),
      },
      preview: firstText ? preview(textOf(firstText.partId)) : null,
      // RFC 8621 §4.1.4: an attachment that is not Content-Disposition: inline
      hasAttachment: lists.attachments.some((p) => p.disposition !== 'inline'),
      charsets: [...charsets],
      sort: sortKeys(env, this.#size, meta.internalDate),
      thread: threadKeys(env, last(root.fields, 'references')?.value ?? null, meta.internalDate),
      text,
      damaged,
    }
  }
}

export function indexBuilder(limits: Partial<MimeLimits> = {}): IndexBuilder {
  return new Builder({ ...DEFAULT_LIMITS, ...limits })
}
