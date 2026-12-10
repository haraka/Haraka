import { encode } from 'uqr'

export interface QrPath {
  /** Modules per side, quiet zone included. */
  readonly size: number
  /** SVG path data, one unit per module: draw it in a `0 0 size size` viewBox. */
  readonly d: string
}

/**
 * A QR code (ISO/IEC 18004, encoded locally by uqr; nothing leaves the browser) as one SVG path. Error correction M,
 * a quiet zone of 4 modules (the standard's minimum). Dark runs on a row are merged into one rectangle.
 */
export function qrPath(text: string): QrPath {
  const qr = encode(text, { ecc: 'M', border: 4 })
  const parts: string[] = []
  for (const [y, row] of qr.data.entries()) {
    let x = 0
    while (x < row.length) {
      if (!row[x]) {
        x++
        continue
      }
      const start = x
      while (row[x]) x++
      parts.push(`M${start} ${y}h${x - start}v1h${start - x}z`)
    }
  }
  return { size: qr.size, d: parts.join('') }
}
