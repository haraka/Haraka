import { EMPTY_ENVELOPE, envelope } from './envelope.ts'
import type { BodyExtension, BodyStructure } from './imap-shapes.ts'
import { type ParsedValue, paramValue, stripComments } from './params.ts'
import { dispositionOf, fieldValue, languages } from './part.ts'
import type { Node } from './parser.ts'

type Params = readonly (readonly [string, string])[]

const EMPTY_TEXT: BodyStructure = {
  kind: 'single',
  type: 'text',
  subtype: 'plain',
  params: [['charset', 'us-ascii']],
  id: null,
  description: null,
  encoding: '7bit',
  size: 0,
  lines: 0,
  message: null,
  ext: { md5: null, disposition: null, language: null, location: null },
}

function extension(node: Node): BodyExtension {
  const disposition = dispositionOf(node.mimeFields)
  return {
    md5: fieldValue(node.mimeFields, 'content-md5'),
    disposition: disposition && { type: disposition.type, params: disposition.params },
    language: languages(node.mimeFields),
    location: fieldValue(node.mimeFields, 'content-location'),
  }
}

/**
 * BODYSTRUCTURE (RFC 9051 §7.5.2) with type, subtype and parameter names in their written case. Text parts without a
 * charset get `charset us-ascii` (RFC 2045 §5.2); a multipart without any part gets one empty text/plain part, since
 * the grammar needs one.
 */
export function bodyStructure(node: Node): BodyStructure {
  const ct = node.contentType
  if (node.kind === 'multipart') {
    const { subtype, params } = ct as ParsedValue
    return {
      kind: 'multipart',
      parts: node.children.map(bodyStructure),
      subtype: subtype as string,
      ext: { ...extension(node), params },
    }
  }
  let type: string
  let subtype: string
  let params: Params
  if (!ct) {
    ;[type, subtype] = node.mediaType === 'message/rfc822' ? ['message', 'rfc822'] : ['text', 'plain']
    params = []
  } else if (ct.subtype === null && ct.type.toLowerCase() === 'multipart') {
    // Dovecot's reading of a subtype-less multipart; other subtype-less types keep an empty subtype
    ;[type, subtype, params] = ['application', 'octet-stream', []]
  } else if (ct.subtype === '') {
    ;[type, subtype, params] = ['', '', []]
  } else {
    type = ct.type
    subtype = ct.subtype ?? ''
    params = type ? ct.params : []
  }
  if (type.toLowerCase() === 'text' && paramValue(params, 'charset') === undefined)
    params = [...params, ['charset', 'us-ascii']]
  const mediaType = `${type}/${subtype}`.toLowerCase()
  const isMessage = mediaType === 'message/rfc822' || mediaType === 'message/global'
  // Dovecot writes the message types lower-cased and keeps every other type as written
  if (isMessage) [type, subtype] = mediaType.split('/') as [string, string]
  const inner = node.message
  return {
    kind: 'single',
    type,
    subtype,
    params,
    id: fieldValue(node.mimeFields, 'content-id'),
    description: fieldValue(node.mimeFields, 'content-description'),
    encoding: stripComments(fieldValue(node.mimeFields, 'content-transfer-encoding') ?? '').trim() || '7bit',
    size: node.body.end - node.body.start,
    lines: type.toLowerCase() === 'text' || isMessage ? node.lines : null,
    message: isMessage
      ? inner
        ? { envelope: envelope(inner.fields), body: bodyStructure(inner) }
        : { envelope: EMPTY_ENVELOPE, body: EMPTY_TEXT }
      : null,
    ext: extension(node),
  }
}
