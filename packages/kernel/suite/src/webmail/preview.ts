import type { EmailBodyPart } from './jmap/types.ts'

/** Attachments the reader shows inline. Raster images only (an SVG can carry script); PDF opens in the browser's viewer. */
const IMAGES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'])

const essence = (type: string): string => type.toLowerCase().split(';')[0]?.trim() ?? ''

/**
 * The type a downloaded blob may carry. A `blob:` URL has this app's origin, so a part typed text/html or SVG opened
 * in a tab (an inline image's "Open image in new tab") would be a page of the webmail: those become octet-stream.
 */
export function inertType(type: string): string {
  const t = essence(type)
  return IMAGES.has(t) || t === 'application/pdf' || t === 'text/plain' ? t : 'application/octet-stream'
}

export const PREVIEW_MAX_BYTES = 10 * 1024 * 1024

export function previewKind(type: string, size: number): 'image' | 'pdf' | null {
  const t = essence(type)
  if (size > PREVIEW_MAX_BYTES) return null
  if (IMAGES.has(t)) return 'image'
  if (t === 'application/pdf') return 'pdf'
  return null
}

/**
 * The parts behind the `cid:` URLs an HTML body names (`wanted`, without angle brackets), each once and none larger
 * than a preview: a Content-ID on an ordinary attachment is no reason to fetch it.
 */
export function inlineParts(parts: readonly EmailBodyPart[], wanted: readonly string[]): EmailBodyPart[] {
  const want = new Set(wanted)
  const seen = new Set<string>()
  const out: EmailBodyPart[] = []
  for (const p of parts) {
    if (!p.cid || p.blobId === null || seen.has(p.blobId) || p.size > PREVIEW_MAX_BYTES) continue
    if (!want.has(p.cid.replace(/^<|>$/g, ''))) continue
    seen.add(p.blobId)
    out.push(p)
  }
  return out
}
