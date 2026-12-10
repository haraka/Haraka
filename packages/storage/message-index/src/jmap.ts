import { decodeWords } from './encoded-word.ts'
import { rawValue } from './header.ts'
import type { JmapBodyPart } from './imap-shapes.ts'
import { paramValue, stripComments } from './params.ts'
import { dispositionOf, fieldValue, languages } from './part.ts'
import type { Node } from './parser.ts'

/** Filename from Content-Disposition, else Content-Type `name` (RFC 8621 §4.1.4), RFC 2231 and 2047 decoded. */
export function partName(node: Node): string | null {
  const name =
    paramValue(dispositionOf(node.mimeFields)?.params ?? [], 'filename') ??
    paramValue(node.contentType?.params ?? [], 'name')
  return name === undefined ? null : decodeWords(name)
}

/**
 * RFC 8621 §4.1.4 EmailBodyPart. `partId` is the IMAP section (`1` for a single-part message); `blobId` is
 * `<message blob>:<partId>`, which the store resolves through the index. `size` is the decoded size from `decoded`.
 */
export function jmapPart(node: Node, blob: string, decoded: ReadonlyMap<Node, number>): JmapBodyPart {
  const multipart = node.kind === 'multipart'
  const partId = multipart ? null : node.section || '1'
  const charset = paramValue(node.contentType?.params ?? [], 'charset')
  const cid = fieldValue(node.mimeFields, 'content-id')
  return {
    partId,
    blobId: partId === null ? null : `${blob}:${partId}`,
    size: decoded.get(node) ?? node.body.end - node.body.start,
    headers: node.fields.map((f) => ({ name: f.name, value: rawValue(f) })),
    name: partName(node),
    type: node.mediaType,
    charset: charset ?? (node.mediaType.startsWith('text/') ? 'us-ascii' : null),
    disposition: dispositionOf(node.mimeFields)?.type.toLowerCase() ?? null,
    cid:
      cid === null
        ? null
        : stripComments(cid)
            .trim()
            .replace(/^<(.*)>$/, '$1'),
    language: languages(node.mimeFields),
    location: fieldValue(node.mimeFields, 'content-location'),
    subParts: multipart ? node.children.map((c) => jmapPart(c, blob, decoded)) : null,
  }
}

export interface JmapLists {
  readonly textBody: JmapBodyPart[]
  readonly htmlBody: JmapBodyPart[]
  readonly attachments: JmapBodyPart[]
}

const isInlineMediaType = (type: string) =>
  type.startsWith('image/') || type.startsWith('audio/') || type.startsWith('video/')

/** The RFC 8621 §4.1.4 suggested algorithm, as published. */
function parseStructure(
  parts: readonly JmapBodyPart[],
  multipartType: string,
  inAlternative: boolean,
  htmlBody: JmapBodyPart[] | null,
  textBody: JmapBodyPart[] | null,
  attachments: JmapBodyPart[],
): void {
  const textLength = textBody ? textBody.length : -1
  const htmlLength = htmlBody ? htmlBody.length : -1
  for (const [i, part] of parts.entries()) {
    const isMultipart = part.type.startsWith('multipart/')
    const isInline =
      part.disposition !== 'attachment' &&
      (part.type === 'text/plain' || part.type === 'text/html' || isInlineMediaType(part.type)) &&
      (i === 0 || (multipartType !== 'related' && (isInlineMediaType(part.type) || !part.name)))
    if (isMultipart) {
      const sub = part.type.split('/')[1] as string
      parseStructure(
        part.subParts as JmapBodyPart[],
        sub,
        inAlternative || sub === 'alternative',
        htmlBody,
        textBody,
        attachments,
      )
    } else if (isInline) {
      if (multipartType === 'alternative') {
        if (part.type === 'text/plain') textBody?.push(part)
        else if (part.type === 'text/html') htmlBody?.push(part)
        else attachments.push(part)
        continue
      }
      if (inAlternative) {
        if (part.type === 'text/plain') htmlBody = null
        if (part.type === 'text/html') textBody = null
      }
      textBody?.push(part)
      htmlBody?.push(part)
      if ((!textBody || !htmlBody) && isInlineMediaType(part.type)) attachments.push(part)
    } else attachments.push(part)
  }
  if (multipartType === 'alternative' && textBody && htmlBody) {
    if (textLength === textBody.length && htmlLength !== htmlBody.length)
      for (let i = htmlLength; i < htmlBody.length; i++) textBody.push(htmlBody[i] as JmapBodyPart)
    if (htmlLength === htmlBody.length && textLength !== textBody.length)
      for (let i = textLength; i < textBody.length; i++) htmlBody.push(textBody[i] as JmapBodyPart)
  }
}

export function jmapLists(root: JmapBodyPart): JmapLists {
  const lists: JmapLists = { textBody: [], htmlBody: [], attachments: [] }
  parseStructure([root], 'mixed', false, lists.htmlBody, lists.textBody, lists.attachments)
  return lists
}
