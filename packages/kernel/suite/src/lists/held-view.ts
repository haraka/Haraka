import {
  type BlobId,
  decodeText,
  decodeWords,
  htmlToText,
  indexBuilder,
  type JmapBodyPart,
  type MessageIndex,
  type MimePart,
} from '@haraka/message-index'
import { decodeTransfer, jmapParts, mimePart, truncateUtf8 } from '../jmap/mail/body.ts'
import { MAX_PART_BYTES } from './archive.ts'
import type { HeldMessage, HeldPost } from './store.ts'

export interface HeldAttachment {
  readonly name: string | null
  readonly type: string
  /** Decoded size in bytes. */
  readonly size: number
}

/** A held post as the admin UI reads it; `text` is null when the stored message could not be read. */
export interface HeldView extends HeldPost {
  readonly from: string
  readonly to: string
  /** The Date header as written. */
  readonly date: string
  /** The text/plain part (an HTML-only post as text), cut at `MAX_PART_BYTES`. */
  readonly text: string | null
  readonly truncated: boolean
  readonly attachments: readonly HeldAttachment[]
}

/** A list row: the Subject as its readers see it. */
export function heldSummary(h: HeldPost): HeldPost {
  const { id, list, sender, senderName, subject, size, receivedAt } = h
  return { id, list, sender, senderName, subject: decodeWords(subject), size, receivedAt }
}

const UNREADABLE = { from: '', to: '', date: '', text: null, truncated: false, attachments: [] } as const

function bodyOf(post: HeldMessage): Pick<HeldView, 'from' | 'to' | 'date' | 'text' | 'truncated' | 'attachments'> {
  const { bytes } = post
  // a stored message that decodes to nothing (a damaged row) has nothing to show
  if (bytes.byteLength === 0) return UNREADABLE
  const builder = indexBuilder()
  builder.push(bytes)
  const index = builder.end({ blob: '' as BlobId, internalDate: post.receivedAt })
  const header = (name: string) => {
    const h = index.text.headers.find((f) => f.name.toLowerCase() === name)
    return h ? h.value.replace(/[ \t]+/g, ' ').trim() : ''
  }
  const parts = jmapParts(index.jmap.bodyStructure)
  const listed = (ids: readonly string[]) => ids.flatMap((id) => parts.get(id) ?? [])
  const texts = listed(index.jmap.textBody)
  // the text part first; an HTML post is read as text, never shown as its HTML
  const text =
    texts.find((p) => p.type === 'text/plain') ??
    [...texts, ...listed(index.jmap.htmlBody)].find((p) => p.type === 'text/html')
  return {
    from: header('from'),
    to: header('to'),
    date: header('date'),
    ...textOf(bytes, index, text),
    attachments: listed(index.jmap.attachments).map((p) => ({ name: p.name, type: p.type, size: p.size })),
  }
}

/** Leading and trailing line feeds. Index scans, no regex: the ReDoS gate rejects `/^\n+|\n+$/`. */
function trimNewlines(text: string): string {
  let start = 0
  while (start < text.length && text.charCodeAt(start) === 10) start++
  let end = text.length
  while (end > start && text.charCodeAt(end - 1) === 10) end--
  return text.slice(start, end)
}
function textOf(
  bytes: Uint8Array,
  index: MessageIndex,
  part: JmapBodyPart | undefined,
): Pick<HeldView, 'text' | 'truncated'> {
  if (!part) return { text: '', truncated: false }
  const mime = mimePart(index.root, part.partId as string) as MimePart
  const encoded = bytes.subarray(mime.body.start, mime.body.end)
  // bounded memory for a huge part: no transfer encoding decodes to more bytes than it has
  const kept = encoded.subarray(0, MAX_PART_BYTES * 2)
  const decoded = decodeText(decodeTransfer(kept, mime.transferEncoding), part.charset ?? undefined)
  const cut = truncateUtf8(
    (part.type === 'text/html' ? htmlToText(decoded) : decoded).replace(/\r\n?/g, '\n'),
    MAX_PART_BYTES,
  )
  return { text: trimNewlines(cut.text), truncated: kept.byteLength < encoded.byteLength || cut.truncated }
}

/** The whole held post for the admin UI; a message that cannot be parsed reads as unavailable, the post can still be decided. */
export function heldView(post: HeldMessage): HeldView {
  let body: ReturnType<typeof bodyOf>
  try {
    body = bodyOf(post)
  } catch {
    body = UNREADABLE
  }
  return { ...heldSummary(post), ...body }
}
